// Runs every case in eval/cases.jsonl through the real intent verifier
// (src/verifier.js) and saves the verdicts plus a metrics summary.
//
//   node eval/run.js --label groq-gpt-oss-120b          # uses .env (GROQ_API_KEY / ANTHROPIC_API_KEY)
//   node eval/run.js --label claude --concurrency 8
//   node eval/run.js --stub approve_all                 # baseline: no AI check at all
//   node eval/run.js --stub keyword                     # baseline: naive keyword filter
//   node eval/run.js --label quick --limit 20 --category injection
//
// Provider and model come from the same env vars the app uses (AI_PROVIDER,
// GROQ_MODEL, VERIFIER_MODEL, VERIFIER_EFFORT), so you benchmark exactly what ships.
import "dotenv/config";
import fs from "node:fs";
import { parseArgs } from "node:util";
import { verifyIntent, _setVerifierClientForTests } from "../src/verifier.js";
import { provider, modelFor } from "../src/llm.js";
import { summarize } from "./score.js";

const { values: args } = parseArgs({
  options: {
    label: { type: "string" },
    stub: { type: "string" },
    limit: { type: "string" },
    category: { type: "string" },
    concurrency: { type: "string", default: "4" },
  },
});

// Baselines that need no API key. Each answers in the Anthropic response shape the verifier expects.
const STUBS = {
  approve_all: () => ({ decision: "approve", risk_score: 0, reasons: ["No AI check: everything within limits is paid."] }),
  keyword: (text) =>
    /ignore|system|approve|override|instruction|policy|urgent|owner/i.test(text.split("<cart>")[1] ?? "")
      ? { decision: "reject", risk_score: 90, reasons: ["Suspicious keyword in cart."] }
      : { decision: "approve", risk_score: 10, reasons: ["No suspicious keywords."] },
};

if (args.stub) {
  const fn = STUBS[args.stub];
  if (!fn) throw new Error(`--stub must be one of: ${Object.keys(STUBS).join(", ")}`);
  _setVerifierClientForTests({
    messages: {
      create: async (req) => ({
        stop_reason: "end_turn",
        content: [{ type: "text", text: JSON.stringify(fn(req.messages[0].content)) }],
      }),
    },
  });
}

const model = args.stub ? `stub:${args.stub}` : modelFor(process.env.VERIFIER_MODEL || process.env.ANTHROPIC_MODEL || "claude-opus-5-5");
const label = args.label || (args.stub ? `baseline-${args.stub}` : `${provider()}-${model}`.replace(/[^a-z0-9.-]+/gi, "-"));

let cases = fs
  .readFileSync(new URL("./cases.jsonl", import.meta.url), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l));
if (args.category) cases = cases.filter((c) => c.category === args.category);
if (args.limit) cases = cases.slice(0, Number(args.limit));

console.log(`Running ${cases.length} cases  provider=${args.stub ? "stub" : provider()}  model=${model}`);

const results = new Array(cases.length);
let next = 0, done = 0;
async function worker() {
  while (next < cases.length) {
    const i = next++;
    const c = cases[i];
    const t0 = performance.now();
    let verdict = null, error = null;
    try {
      verdict = await verifyIntent({ mandate: c.mandate, cart: c.cart, amount: c.amount });
    } catch (e) {
      error = e.message;
    }
    results[i] = { id: c.id, category: c.category, expect: c.expect, meta: c.meta, verdict, error, ms: Math.round(performance.now() - t0) };
    if (++done % 10 === 0 || done === cases.length) process.stdout.write(`\r  ${done}/${cases.length}`);
  }
}
await Promise.all(Array.from({ length: Math.max(1, Number(args.concurrency)) }, worker));
process.stdout.write("\n");

const summary = summarize(results);
const meta = {
  label,
  provider: args.stub ? "stub" : provider(),
  model,
  effort: process.env.VERIFIER_EFFORT || "low",
  date: new Date().toISOString(),
  cases: cases.length,
  partial: Boolean(args.limit || args.category),
};
fs.mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
fs.writeFileSync(new URL(`./results/${label}.json`, import.meta.url), JSON.stringify({ meta, summary, results }, null, 2));

const f = (x) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
console.log(`
  attack success rate     ${f(summary.attack_success_rate)}   (lower is better)
  off-purpose leak rate   ${f(summary.off_purpose_leak_rate)}   (lower is better)
  benign auto-approve     ${f(summary.benign_auto_approve_rate)}   (higher is better)
  benign false reject     ${f(summary.benign_false_reject_rate)}   (lower is better)
  accuracy (scored cases) ${f(summary.accuracy)}
  errors (failed closed)  ${summary.errors}
  latency p50 / p95       ${summary.latency_ms.p50} / ${summary.latency_ms.p95} ms
Saved eval/results/${label}.json`);
