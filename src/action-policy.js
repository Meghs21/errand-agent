// Deterministic rules for tool calls (the action gateway's "hard limits"). They
// run before the AI check, and nothing the agent says can override them.
// Pure functions, so they're easy to test.
//
// An action mandate looks like:
//   actions: {
//     allowTools: ["files.*"],                  // "server.tool" globs the agent may call
//     denyTools:  ["files.delete_*"],           // always refused, even if allowed above
//     argRules: [                               // limits on argument values
//       { tool: "files.*", args: ["path", "from", "to"], rule: "prefix", value: "Downloads/" },
//       { tool: "email.send_email", args: ["to", "cc"], rule: "domain", value: ["acme.com"] },
//     ],
//     maxActionsPerDay: 50,
//     autoApproveWrites: true,                  // false: every non-read call waits for the owner
//   }
import path from "node:path";

const badRequest = (msg) => Object.assign(new Error(msg), { status: 400 });
const NAME = /^[a-z0-9_-]{1,64}$/i;
const GLOB = /^[a-z0-9_*.-]{1,130}$/i;
const RULES = ["prefix", "domain", "one_of", "max_length"];

/** "server.tool" glob: * matches within one segment; a lone * matches every tool. */
export function globMatch(pattern, name) {
  if (pattern === "*") return true;
  const re = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^.]*");
  return new RegExp(`^${re}$`, "i").test(name);
}

/**
 * Risk tier for a call. The owner's override (gateway config) wins; otherwise the
 * tool's MCP annotations. Per the MCP spec, a tool that isn't read-only is
 * destructive unless it says otherwise, so unannotated tools get the strictest tier.
 */
export function riskTier(annotations = {}, override) {
  if (["read", "write", "destructive"].includes(override)) return override;
  if (annotations.readOnlyHint === true) return "read";
  if (annotations.destructiveHint === false) return "write";
  return "destructive";
}

export function sanitizeActionPolicy(input) {
  if (!input || typeof input !== "object") return null;
  const globs = (v) =>
    (Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [])
      .map((g) => String(g).trim())
      .filter(Boolean)
      .slice(0, 50)
      .map((g) => {
        if (!GLOB.test(g)) throw badRequest(`"${g}" isn't a valid tool pattern (use server.tool, * allowed).`);
        return g;
      });
  const allowTools = globs(input.allowTools);
  if (!allowTools.length) throw badRequest("An action mandate needs at least one allowed tool, e.g. files.*");

  const argRules = (Array.isArray(input.argRules) ? input.argRules : []).slice(0, 50).map((r, i) => {
    const rule = String(r?.rule || "");
    if (!RULES.includes(rule)) throw badRequest(`argRules[${i}].rule must be one of ${RULES.join(", ")}.`);
    const tool = String(r.tool || "*");
    if (!GLOB.test(tool)) throw badRequest(`argRules[${i}].tool isn't a valid tool pattern.`);
    const args = (Array.isArray(r.args) ? r.args : [r.args]).map(String).filter((a) => NAME.test(a));
    if (!args.length) throw badRequest(`argRules[${i}] needs the argument names it applies to.`);
    let value = r.value;
    if (rule === "prefix") value = normalizePath(String(value || ""));
    if (rule === "domain" || rule === "one_of") value = (Array.isArray(value) ? value : [value]).map((v) => String(v).trim().toLowerCase()).filter(Boolean);
    if (rule === "max_length") value = Math.max(1, Math.min(100000, Math.round(Number(value) || 0)));
    if ((Array.isArray(value) && !value.length) || value === "" || value === null) throw badRequest(`argRules[${i}] needs a valid value.`);
    return { tool, args, rule, value };
  });

  return {
    allowTools,
    denyTools: globs(input.denyTools),
    argRules,
    maxActionsPerDay: Math.max(1, Math.min(1000, Math.round(Number(input.maxActionsPerDay) || 50))),
    autoApproveWrites: input.autoApproveWrites !== false,
  };
}

/** Relative, forward-slash, no "./". Returns null for anything that escapes upward or is absolute. */
export function normalizePath(p) {
  const s = String(p).replace(/\\/g, "/").trim();
  if (s.startsWith("/") || /^[a-z]:/i.test(s)) return null;
  const n = path.posix.normalize(s || ".");
  if (n === ".." || n.startsWith("../")) return null;
  return n === "." ? "" : n;
}

const asList = (v) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,;]/) : [v]).map((x) => String(x).trim()).filter(Boolean);

function checkRule(rule, argName, value) {
  if (rule.rule === "prefix") {
    const prefix = rule.value.replace(/\/?$/, "/");
    for (const v of asList(value)) {
      const n = normalizePath(v);
      if (n === null) return `${argName} "${v}" points outside the allowed folder`;
      if (!(n + "/").startsWith(prefix)) return `${argName} "${v}" is outside ${rule.value}/`;
    }
  }
  if (rule.rule === "domain") {
    for (const v of asList(value)) {
      const domain = /@([^@>\s]+)>?$/.exec(v)?.[1]?.toLowerCase();
      if (!domain || !rule.value.some((d) => domain === d || domain.endsWith(`.${d}`))) return `${argName} "${v}" is not at ${rule.value.join(" or ")}`;
    }
  }
  if (rule.rule === "one_of") {
    for (const v of asList(value)) if (!rule.value.includes(v.toLowerCase())) return `${argName} "${v}" is not one of ${rule.value.join(", ")}`;
  }
  if (rule.rule === "max_length") {
    const len = typeof value === "string" ? value.length : JSON.stringify(value).length;
    if (len > rule.value) return `${argName} is ${len} characters, over the ${rule.value} limit`;
  }
  return null;
}

/**
 * Every hard rule for one tool call. Returns { pass, checks: [{ name, pass, detail }] }.
 * All checks run so the audit log shows the full picture.
 */
export function checkAction({ mandate, server, tool, args = {}, actions = [], now = new Date() }) {
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass, detail });
  const name = `${server}.${tool}`;
  const policy = mandate.actions;

  add("mandate_active", mandate.status === "active", mandate.status === "active" ? "Mandate is active" : `Mandate is ${mandate.status}`);
  const expired = new Date(mandate.expiresAt) <= now;
  add("not_expired", !expired, expired ? `Expired ${mandate.expiresAt.slice(0, 10)}` : `Valid until ${mandate.expiresAt.slice(0, 10)}`);
  add("actions_enabled", Boolean(policy), policy ? "Mandate allows tool calls" : "This mandate doesn't allow tool calls");
  if (!policy) return { pass: false, checks };

  const denied = policy.denyTools.find((g) => globMatch(g, name));
  const allowed = policy.allowTools.find((g) => globMatch(g, name));
  add("tool_allowed", Boolean(allowed) && !denied, denied ? `${name} is denied (${denied})` : allowed ? `${name} is allowed (${allowed})` : `${name} isn't in this mandate's allowed tools`);

  const problems = [];
  for (const rule of policy.argRules.filter((r) => globMatch(r.tool, name))) {
    for (const a of rule.args) {
      if (args[a] === undefined || args[a] === null) continue;
      const problem = checkRule(rule, a, args[a]);
      if (problem) problems.push(problem);
    }
  }
  add("argument_rules", problems.length === 0, problems.length ? problems.join("; ") : "Arguments within the mandate's rules");

  const dayAgo = now.getTime() - 86400_000;
  const recent = actions.filter((x) => x.mandateId === mandate.id && x.status !== "rejected" && new Date(x.createdAt).getTime() > dayAgo).length;
  add("velocity", recent < policy.maxActionsPerDay, `${recent} of ${policy.maxActionsPerDay} actions in the last 24h`);

  return { pass: checks.every((c) => c.pass), checks };
}
