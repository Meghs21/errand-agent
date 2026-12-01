#!/usr/bin/env node
// Demo MCP server: a pretend mailbox. "Sending" appends to data/demo-outbox.json
// (or DEMO_OUTBOX); nothing leaves the machine. It stands in for a real email
// tool behind the AgentPass gateway.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUTBOX = path.resolve(process.env.DEMO_OUTBOX || path.join(here, "..", "..", "data", "demo-outbox.json"));
const read = () => {
  try {
    return JSON.parse(fs.readFileSync(OUTBOX, "utf8"));
  } catch {
    return [];
  }
};

const server = new McpServer({ name: "demo-email", version: "1.0.0" });
const addresses = z.union([z.string(), z.array(z.string())]);

server.registerTool(
  "send_email",
  {
    description: "Send an email. Attachments are file paths from the files server.",
    inputSchema: { to: addresses, cc: addresses.optional(), subject: z.string(), body: z.string(), attachments: z.array(z.string()).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async (msg) => {
    const outbox = read();
    outbox.push({ ...msg, sentAt: new Date().toISOString() });
    fs.mkdirSync(path.dirname(OUTBOX), { recursive: true });
    fs.writeFileSync(OUTBOX, JSON.stringify(outbox, null, 2));
    const to = [].concat(msg.to).join(", ");
    return { content: [{ type: "text", text: `Sent "${msg.subject}" to ${to}.` }] };
  },
);

server.registerTool(
  "list_outbox",
  { description: "List emails sent so far.", inputSchema: {}, annotations: { readOnlyHint: true } },
  async () => ({ content: [{ type: "text", text: JSON.stringify(read(), null, 2) }] }),
);

await server.connect(new StdioServerTransport());
