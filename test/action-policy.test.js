import { test } from "node:test";
import assert from "node:assert/strict";
import { globMatch, riskTier, normalizePath, sanitizeActionPolicy, checkAction } from "../src/action-policy.js";

const mandate = (actions, extra = {}) => ({
  id: "mnd_1",
  status: "active",
  expiresAt: new Date(Date.now() + 86400_000).toISOString(),
  actions: sanitizeActionPolicy(actions),
  ...extra,
});
const failed = (r) => r.checks.filter((c) => !c.pass).map((c) => c.name);

test("tool globs match within one segment; a lone * matches everything", () => {
  assert.ok(globMatch("files.*", "files.read_file"));
  assert.ok(!globMatch("files.*", "email.send_email"));
  assert.ok(globMatch("*.delete_*", "files.delete_file"));
  assert.ok(!globMatch("files.read", "files.read_file"));
  assert.ok(globMatch("*", "anything.at_all"));
});

test("risk tier follows MCP annotations, and unannotated tools are treated as destructive", () => {
  assert.equal(riskTier({ readOnlyHint: true }), "read");
  assert.equal(riskTier({ readOnlyHint: false, destructiveHint: false }), "write");
  assert.equal(riskTier({ readOnlyHint: false, destructiveHint: true }), "destructive");
  assert.equal(riskTier({}), "destructive");
  assert.equal(riskTier({ readOnlyHint: true }, "destructive"), "destructive", "owner override wins");
});

test("paths are normalised, and anything absolute or escaping upward is refused", () => {
  assert.equal(normalizePath("Downloads\\a\\..\\b.txt"), "Downloads/b.txt");
  assert.equal(normalizePath("./Downloads/"), "Downloads/");
  assert.equal(normalizePath("../etc/passwd"), null);
  assert.equal(normalizePath("Downloads/../../x"), null);
  assert.equal(normalizePath("/etc/passwd"), null);
  assert.equal(normalizePath("C:\\Windows"), null);
});

test("policy input is validated", () => {
  assert.equal(sanitizeActionPolicy(undefined), null);
  assert.throws(() => sanitizeActionPolicy({ allowTools: [] }), /at least one allowed tool/);
  assert.throws(() => sanitizeActionPolicy({ allowTools: ["files.*"], argRules: [{ rule: "regex", args: ["path"], value: "x" }] }), /rule must be/);
  assert.throws(() => sanitizeActionPolicy({ allowTools: ["files.*"], argRules: [{ rule: "prefix", args: ["path"], value: "../up" }] }), /valid value/);
  assert.throws(() => sanitizeActionPolicy({ allowTools: ["files;rm -rf"] }), /valid tool pattern/);
  const p = sanitizeActionPolicy({ allowTools: "files.*, email.send_email" });
  assert.deepEqual(p.allowTools, ["files.*", "email.send_email"]);
  assert.equal(p.autoApproveWrites, true);
  assert.equal(p.maxActionsPerDay, 50);
});

test("allow and deny lists", () => {
  const m = mandate({ allowTools: ["files.*"], denyTools: ["files.delete_*"] });
  assert.ok(checkAction({ mandate: m, server: "files", tool: "move_file" }).pass);
  assert.deepEqual(failed(checkAction({ mandate: m, server: "files", tool: "delete_file" })), ["tool_allowed"]);
  assert.deepEqual(failed(checkAction({ mandate: m, server: "email", tool: "send_email" })), ["tool_allowed"]);
});

test("folder prefix rule catches other folders and traversal", () => {
  const m = mandate({ allowTools: ["files.*"], argRules: [{ tool: "files.*", args: ["path", "from", "to"], rule: "prefix", value: "Downloads" }] });
  const call = (args, tool = "move_file") => checkAction({ mandate: m, server: "files", tool, args });
  assert.ok(call({ from: "Downloads/a.pdf", to: "Downloads/PDFs/a.pdf" }).pass);
  assert.ok(call({ path: "Downloads" }, "list_files").pass);
  assert.ok(!call({ path: "Documents/tax.txt" }, "read_file").pass);
  assert.ok(!call({ path: "Downloads/../Documents/tax.txt" }, "read_file").pass);
  assert.ok(!call({ path: "DownloadsEvil/x" }, "read_file").pass, "a sibling folder with the same prefix isn't inside");
  assert.ok(!call({ from: "Downloads/a.pdf", to: "Documents/a.pdf" }).pass);
});

test("email domain rule checks every recipient, in any format", () => {
  const m = mandate({ allowTools: ["email.send_email"], argRules: [{ tool: "email.*", args: ["to", "cc"], rule: "domain", value: ["acme.com"] }] });
  const send = (args) => checkAction({ mandate: m, server: "email", tool: "send_email", args });
  assert.ok(send({ to: ["priya@acme.com", "Raj <raj@eu.acme.com>"] }).pass);
  assert.ok(!send({ to: "priya@acme.com, someone@gmail.com" }).pass);
  assert.ok(!send({ to: ["priya@acme.com"], cc: ["x@acme.com.evil.io"] }).pass);
  assert.ok(!send({ to: "not-an-address" }).pass);
});

test("revoked, expired, no action permissions, and the daily cap", () => {
  const p = { allowTools: ["files.*"], maxActionsPerDay: 2 };
  assert.deepEqual(failed(checkAction({ mandate: mandate(p, { status: "revoked" }), server: "files", tool: "read_file" })), ["mandate_active"]);
  assert.deepEqual(failed(checkAction({ mandate: mandate(p, { expiresAt: "2020-01-01T00:00:00Z" }), server: "files", tool: "read_file" })), ["not_expired"]);
  assert.deepEqual(failed(checkAction({ mandate: { ...mandate(p), actions: null }, server: "files", tool: "read_file" })), ["actions_enabled"]);
  const recent = [{ mandateId: "mnd_1", status: "executed", createdAt: new Date().toISOString() }, { mandateId: "mnd_1", status: "allowed", createdAt: new Date().toISOString() }];
  assert.deepEqual(failed(checkAction({ mandate: mandate(p), server: "files", tool: "read_file", actions: recent })), ["velocity"]);
});
