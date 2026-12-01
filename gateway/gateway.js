#!/usr/bin/env node
// AgentPass action gateway: an MCP server that sits between an agent (Claude
// Desktop, Claude Code, Cursor, your own) and the owner's real MCP servers.
// It re-exposes their tools, and before forwarding any call it asks AgentPass
// whether this mandate may make it. AgentPass decides (rules, AI check, owner
// approval); the gateway only enforces, and reports each result for the audit log.
//
//   AGENTPASS_URL=http://localhost:3000 AGENTPASS_TOKEN=apm_... node gateway/gateway.js
//   (downstream servers come from gateway/gateway.config.json, or GATEWAY_CONFIG)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { agentPassClient } from "../src/agentpass-client.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const configPath = path.resolve(process.env.GATEWAY_CONFIG || path.join(here, "gateway.config.json"));
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const token = process.env.AGENTPASS_TOKEN;
if (!token) {
  console.error("Set AGENTPASS_TOKEN to an action mandate token from the AgentPass dashboard.");
  process.exit(1);
}
const agentpass = agentPassClient({ baseUrl: process.env.AGENTPASS_URL || "http://localhost:3000", token });
const holdWaitMs = Math.max(0, Number(process.env.GATEWAY_HOLD_WAIT_SECONDS ?? config.holdWaitSeconds ?? 50)) * 1000;
const pollMs = Number(process.env.GATEWAY_POLL_MS || 1500);
const overrides = config.overrides || {};
const SEP = "__"; // exposed tool name: <server>__<tool>; MCP tool names can't contain dots everywhere

// --- connect to the owner's real MCP servers -------------------------------------
const tools = new Map();
const clients = [];
for (const [server, spec] of Object.entries(config.servers || {})) {
  if (!/^[a-z0-9_-]{1,64}$/i.test(server) || server.includes(SEP)) throw new Error(`Bad server name "${server}" in ${configPath}`);
  const client = new Client({ name: "agentpass-gateway", version: "1.0.0" });
  // Downstream servers get a minimal environment plus what the config gives them,
  // never the mandate token: a tool server must not be able to act as the agent.
  await client.connect(
    new StdioClientTransport({
      command: spec.command === "node" ? process.execPath : spec.command,
      args: spec.args || [],
      env: { ...getDefaultEnvironment(), ...(spec.env || {}) },
      cwd: path.resolve(path.dirname(configPath), spec.cwd || "."),
      stderr: "inherit",
    }),
  );
  clients.push(client);
  for (const t of (await client.listTools()).tools) {
    tools.set(`${server}${SEP}${t.name}`, { server, tool: t.name, def: t, client });
  }
}

// --- the MCP server the agent talks to ---------------------------------------------
const gateway = new Server({ name: "agentpass-gateway", version: "1.0.0" }, { capabilities: { tools: {} } });

gateway.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [...tools.entries()].map(([name, { server, def }]) => ({
    ...def,
    name,
    description: `[${server}] ${def.description || ""}\nRuns through AgentPass: it may be refused, or wait for the owner's approval.`.trim(),
  })),
}));

const text = (s, isError = false) => ({ content: [{ type: "text", text: s }], ...(isError ? { isError: true } : {}) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

gateway.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const entry = tools.get(params.name);
  if (!entry) return text(`Unknown tool ${params.name}.`, true);
  const args = params.arguments || {};

  let decision;
  try {
    decision = await agentpass.requestAction({
      server: entry.server,
      tool: entry.tool,
      arguments: args,
      description: entry.def.description,
      annotations: entry.def.annotations,
      risk: overrides[`${entry.server}.${entry.tool}`],
    });
    // Held: wait a while for the owner. MCP clients time out long calls, so after
    // holdWaitMs we answer "still waiting" and the agent can retry the same call later.
    const deadline = Date.now() + holdWaitMs;
    while (decision.status === "held" && Date.now() < deadline) {
      await sleep(pollMs);
      decision = await agentpass.getAction(decision.action_id);
    }
  } catch (err) {
    // Fail closed: if AgentPass can't be asked, the call doesn't run.
    return text(`AgentPass couldn't be reached, so ${params.name} was not run: ${err.message}`, true);
  }

  if (decision.status === "held") {
    return text(
      `${params.name} is waiting for the owner's approval in AgentPass (${decision.reasons.join("; ")}). It has not run. Tell the user, and call it again with exactly the same arguments once they approve.`,
      true,
    );
  }
  if (!decision.runnable) {
    const why = (decision.reasons.join(" ") || decision.message).trim().replace(/([^.])$/, "$1.");
    return text(`AgentPass did not allow ${params.name} (${decision.status}): ${why} It has not run. Don't retry it in another form.`, true);
  }

  let result;
  try {
    result = await entry.client.callTool({ name: entry.tool, arguments: args });
  } catch (err) {
    result = text(`${params.name} failed: ${err.message}`, true);
  }
  const summary = (result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n").slice(0, 500);
  await agentpass.reportResult(decision.action_id, { ok: !result.isError, summary }).catch((e) => console.error("AgentPass result report failed:", e.message));
  return result;
});

await gateway.connect(new StdioServerTransport());
const shutdown = async () => {
  await Promise.allSettled(clients.map((c) => c.close()));
  process.exit(0);
};
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
