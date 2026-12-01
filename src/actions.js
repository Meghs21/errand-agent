// The action pipeline: what every tool call from the action gateway goes through.
//   1. hard rules (action-policy.js)        -> reject on any failure
//   2. risk tier from the tool's annotations:
//        read        -> allowed, no AI call
//        write       -> AI check: reject / hold / allow
//        destructive -> AI check: reject, otherwise always held for the owner
//   3. the gateway runs the call only when the action is allowed or approved,
//      then reports the result back here.
// AgentPass decides; the gateway only enforces. An owner's approval is bound to
// the exact arguments (argsHash), so an approved call can't be swapped for another.
import crypto from "node:crypto";
import { checkAction, riskTier } from "./action-policy.js";
import { verifyAction } from "./verifier.js";
import { findMandate } from "./mandates.js";
import { getState, save, newId } from "./store.js";

const APPROVAL_TTL_MS = 15 * 60_000;
const NAME = /^[a-z0-9_-]{1,64}$/i;
const badRequest = (msg) => Object.assign(new Error(msg), { status: 400 });

// Key order doesn't change the hash: {a,b} and {b,a} are the same call.
function stable(v) {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])]));
  return v;
}
export const argsHash = (server, tool, args) => crypto.createHash("sha256").update(JSON.stringify(stable({ server, tool, args }))).digest("hex");

export function sanitizeActionInput(input = {}) {
  const server = String(input.server || "");
  const tool = String(input.tool || "");
  if (!NAME.test(server) || !NAME.test(tool)) throw badRequest("server and tool must be 1-64 letters, digits, _ or -.");
  const args = input.arguments ?? {};
  if (typeof args !== "object" || Array.isArray(args)) throw badRequest("arguments must be an object.");
  if (JSON.stringify(args).length > 50_000) throw badRequest("arguments are too large.");
  const a = input.annotations && typeof input.annotations === "object" ? input.annotations : {};
  return {
    server,
    tool,
    args,
    description: String(input.description || "").slice(0, 1000),
    annotations: { readOnlyHint: a.readOnlyHint === true, destructiveHint: a.destructiveHint === false ? false : a.destructiveHint === true ? true : undefined },
    risk: riskTier(a, input.risk),
  };
}

export async function requestAction({ mandate, input }) {
  const state = getState();
  const call = sanitizeActionInput(input);
  const hash = argsHash(call.server, call.tool, call.args);
  const now = new Date();

  // The owner approved this exact call earlier and the agent is retrying it: let it run once.
  const approved = state.actions.find(
    (a) => a.mandateId === mandate.id && a.argsHash === hash && a.status === "approved" && now - new Date(a.decidedAt) < APPROVAL_TTL_MS,
  );
  if (approved) return approved;
  // Same call still waiting for the owner (the agent retried while held): don't queue a duplicate.
  const pending = state.actions.find((a) => a.mandateId === mandate.id && a.argsHash === hash && a.status === "held");
  if (pending) return pending;

  const action = {
    id: newId("act"),
    mandateId: mandate.id,
    agentName: mandate.agentName,
    server: call.server,
    tool: call.tool,
    name: `${call.server}.${call.tool}`,
    args: call.args,
    argsHash: hash,
    description: call.description,
    risk: call.risk,
    checks: [],
    verdict: null,
    status: "processing", // allowed | held | approved | rejected | declined | executed | failed
    reasons: [],
    result: null,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    decidedAt: null,
  };

  const hard = checkAction({ mandate, server: call.server, tool: call.tool, args: call.args, actions: state.actions, now });
  action.checks = hard.checks;
  state.actions.unshift(action);
  save();

  if (!hard.pass) return finish(action, { status: "rejected", reasons: hard.checks.filter((c) => !c.pass).map((c) => c.detail) });

  if (call.risk === "read") return finish(action, { status: "allowed", reasons: ["Read-only, and allowed by the mandate"] });

  action.verdict = await verifyAction({ mandate, server: call.server, tool: call.tool, description: call.description, args: call.args, risk: call.risk });
  if (action.verdict.decision === "reject") return finish(action, { status: "rejected", reasons: action.verdict.reasons });

  const reasons = [];
  if (call.risk === "destructive") reasons.push(`${action.name} can't be undone, so it always needs your OK`);
  if (call.risk === "write" && !mandate.actions.autoApproveWrites) reasons.push("This mandate asks you to approve every change");
  if (action.verdict.decision === "needs_review") reasons.push(...action.verdict.reasons);
  if (reasons.length) return finish(action, { status: "held", reasons });
  return finish(action, { status: "allowed", reasons: action.verdict.reasons });
}

function finish(action, patch) {
  Object.assign(action, patch, { updatedAt: new Date().toISOString() });
  if (["allowed", "rejected"].includes(action.status) && !action.decidedAt) action.decidedAt = action.updatedAt;
  save();
  return action;
}

function findAction(id) {
  const a = getState().actions.find((x) => x.id === id);
  if (!a) throw Object.assign(new Error("No such action."), { status: 404 });
  return a;
}

export function approveAction(id) {
  const a = findAction(id);
  if (a.status !== "held") throw Object.assign(new Error("This action isn't waiting for approval."), { status: 409 });
  const m = findMandate(a.mandateId);
  if (!m || m.status !== "active") {
    finish(a, { status: "declined", reasons: [...a.reasons, "Mandate was revoked before approval"] });
    throw Object.assign(new Error("The mandate was revoked, so the action was declined."), { status: 409 });
  }
  return finish(a, { status: "approved", approvedBy: "owner", decidedAt: new Date().toISOString() });
}

export function declineAction(id) {
  const a = findAction(id);
  if (!["held", "approved"].includes(a.status)) throw Object.assign(new Error("This action isn't waiting for approval."), { status: 409 });
  return finish(a, { status: "declined", declinedBy: "owner", decidedAt: new Date().toISOString() });
}

/** The gateway reports what happened after it ran an allowed or approved call. */
export function recordResult(mandate, id, { ok, summary }) {
  const a = getState().actions.find((x) => x.id === id && x.mandateId === mandate.id);
  if (!a) throw Object.assign(new Error("No such action for this mandate."), { status: 404 });
  if (!["allowed", "approved"].includes(a.status)) throw Object.assign(new Error(`Action is ${a.status}, not runnable.`), { status: 409 });
  return finish(a, { status: ok ? "executed" : "failed", result: String(summary ?? "").slice(0, 2000), executedAt: new Date().toISOString() });
}

/** Revoking a mandate declines everything still waiting under it. */
export function releaseActionHolds(mandateId) {
  for (const a of getState().actions.filter((x) => x.mandateId === mandateId && ["held", "approved"].includes(x.status))) {
    finish(a, { status: "declined", reasons: [...a.reasons, "Mandate revoked"] });
  }
}

/** The view of an action the gateway/agent gets back. */
export function agentActionView(a) {
  const approvalExpired = a.status === "approved" && Date.now() - new Date(a.decidedAt) >= APPROVAL_TTL_MS;
  const status = approvalExpired ? "expired" : a.status;
  return {
    action_id: a.id,
    tool: a.name,
    status,
    risk: a.risk,
    reasons: a.reasons,
    runnable: ["allowed", "approved"].includes(status),
    message:
      {
        allowed: "Allowed. The gateway runs it now.",
        approved: "The owner approved this exact call.",
        held: "Waiting for the owner to approve this call in the AgentPass dashboard.",
        rejected: "Not allowed under this mandate.",
        declined: "The owner declined this call.",
        executed: "Done.",
        failed: "The tool ran but reported an error.",
        expired: "The approval expired before the call ran. Ask again.",
      }[status] ?? status,
  };
}
