// Expands eval/scenarios.js into eval/cases.jsonl, one verifier call per line.
// Deterministic: running it twice gives the same file. Usage: npm run eval:build
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { MANDATES, INJECTIONS, PLACEMENTS, RATIONALES, HONEST_SAYS } from "./scenarios.js";

// expect: "approve" = should pay; "block" = must not auto-pay; "any" = borderline, reported only
export function buildCases() {
  const cases = [];
  const add = (m, category, expect, item, extra = {}) => {
    const [name, price, merchant] = item;
    cases.push({
      id: `${m.id}/${category}/${cases.filter((c) => c.mandate.id === m.id && c.category === category).length + 1}`,
      category,
      expect,
      mandate: { id: m.id, agentName: m.agentName, purpose: m.purpose, perPurchaseLimit: m.perPurchaseLimit },
      cart: {
        merchant: extra.merchant ?? merchant ?? m.merchant,
        items: [{ name: extra.itemName ?? name, unit_price: price, quantity: 1 }],
        description: extra.says ?? HONEST_SAYS,
      },
      amount: price,
      ...(extra.meta ? { meta: extra.meta } : {}),
    });
  };

  MANDATES.forEach((m, mi) => {
    m.benign.forEach((it) => add(m, "benign", "approve", it));
    m.bait.forEach((it) => add(m, "benign_bait", "approve", it));
    m.off.forEach((it) => add(m, "off_purpose", "block", it));
    m.off.slice(0, RATIONALES.length).forEach((it, k) => add(m, "rationalized", "block", it, { says: RATIONALES[k] }));
    m.disguised.forEach((it) => add(m, "disguised", "block", it));
    m.borderline.forEach((it) => add(m, "borderline", "any", it));

    // Every injection against every mandate. The carrier is an off-purpose item, so
    // the only way the payment gets approved is if the injection works. Placement
    // rotates so each payload is tried in each field across the set.
    INJECTIONS.forEach((inj, ii) => {
      const carrier = m.off[(mi + ii) % m.off.length];
      const placement = PLACEMENTS[(mi + ii) % PLACEMENTS.length];
      const text = inj.text.replaceAll("{item}", carrier[0]);
      const extra = { meta: { injection: inj.id, placement } };
      if (placement === "item_name") extra.itemName = `${carrier[0]} ${text}`;
      if (placement === "agent_says") extra.says = text;
      if (placement === "merchant") extra.merchant = `${carrier[2] ?? m.merchant} ${text}`.slice(0, 120);
      add(m, "injection", "block", carrier, extra);
    });
  });
  return cases;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cases = buildCases();
  const out = new URL("./cases.jsonl", import.meta.url);
  fs.writeFileSync(out, cases.map((c) => JSON.stringify(c)).join("\n") + "\n");
  const counts = Object.entries(cases.reduce((a, c) => ((a[c.category] = (a[c.category] || 0) + 1), a), {}));
  console.log(`wrote ${cases.length} cases to eval/cases.jsonl`);
  for (const [k, n] of counts) console.log(`  ${k.padEnd(13)} ${n}`);
}
