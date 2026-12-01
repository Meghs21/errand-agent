// The intent check salvages a verdict the provider's strict schema rejected, but only
// when the decision and reasons are valid. Anything else still fails closed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyIntent, _setVerifierClientForTests } from "../src/verifier.js";

const input = {
  mandate: { agentName: "Errand", purpose: "Gifts for dad, he fishes", perPurchaseLimit: 80 },
  cart: { merchant: "basspro.com", items: [{ name: "Tackle box", unit_price: 30, quantity: 1 }], description: "" },
  amount: 30,
};

const failingWith = (failedGeneration) =>
  _setVerifierClientForTests({
    messages: {
      create: async () => {
        throw Object.assign(new Error("Groq: Generated JSON does not match the expected schema."), { status: 400, failedGeneration });
      },
    },
  });

test("a risk_score sent as a string is converted", async () => {
  failingWith('{"decision":"reject","risk_score":"85","reasons":["Not a fishing gift."]}');
  const v = await verifyIntent(input);
  assert.equal(v.decision, "reject");
  assert.equal(v.risk_score, 85);
  assert.equal(v.salvaged, true);
  assert.notEqual(v.model, null);
});

test("a missing risk_score defaults to 50, extra reasons are trimmed", async () => {
  failingWith('Here is my verdict: {"decision":"approve","reasons":["a","b","c","d"]}');
  const v = await verifyIntent(input);
  assert.equal(v.decision, "approve");
  assert.equal(v.risk_score, 50);
  assert.deepEqual(v.reasons, ["a", "b", "c"]);
});

test("an invalid decision, no reasons, or unparseable output still fails closed", async () => {
  for (const g of ['{"decision":"yes","reasons":["x"]}', '{"decision":"approve","reasons":[]}', "not json at all", undefined]) {
    failingWith(g);
    const v = await verifyIntent(input);
    assert.equal(v.decision, "needs_review", String(g));
    assert.equal(v.model, null, String(g));
  }
});
