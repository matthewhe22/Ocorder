// scripts/apply-oc-certificate-pricing.mjs
// ─────────────────────────────────────────────────────────────────────────────
// Roll one building's OC Certificate pricing out to every other building.
//
// WHY THIS EXISTS
//   A source building (default: the one whose name contains "Avant") has just
//   had its OC Certificate product prices updated to new figures — one row
//   per turnaround tier (Standard / Priority / Priority Express). This applies
//   those same price / secondaryPrice values to the matching tier's product on
//   every OTHER building.
//
// HOW IT MATCHES PRODUCTS (no guessing)
//   Only products whose `name` starts with "OC Certificate" (case-insensitive)
//   are treated as OC Certificate products — this excludes other per-building
//   catalog items like "Register of Owners Search".
//
//   The catalog is NOT consistent across buildings, so matching can't be done
//   by exact name:
//     - Avant: every tier shares name "OC Certificates"; the tier lives in
//       `description` ("Standard Timeframe" / "Priority Request" /
//       "Priority Express Request").
//     - Most other buildings: the tier is baked into `name`
//       ("OC Certificate - Priority") with a short `description` ("Priority").
//   Instead, each OC Certificate product is classified into one of three
//   canonical tiers by keyword search over `name + " " + description`
//   (case-insensitive), checked in this order:
//     1. "express"           → Priority Express
//     2. "priority"          → Priority
//     3. "standard"          → Standard
//   A product whose text matches none of these (or whose match is otherwise
//   ambiguous) is left untouched and reported for manual review — it is never
//   guessed at.
//
// WHAT GETS COPIED
//   `price` is always copied. `secondaryPrice` is copied only if the source
//   product defines it; if the source product has no secondaryPrice, the
//   target's existing secondaryPrice (if any) is left untouched rather than
//   deleted, since that's a structural difference, not a pricing one.
//
// SAFETY
//   - DRY RUN by default. Prints exactly what it would change and writes
//     nothing. Pass --commit to persist.
//   - Idempotent: re-running after a successful commit is a no-op.
//   - Source building selection aborts (no changes) if the selector matches
//     zero or more than one building.
//   - Aborts (no changes) if the source building has two OC Certificate
//     products that classify into the same tier — that's ambiguous and needs
//     a human to sort out rather than picking one arbitrarily.
//
// USAGE
//   Dry run (recommended first):
//     REDIS_URL='rediss://…' node scripts/apply-oc-certificate-pricing.mjs
//   Apply:
//     REDIS_URL='rediss://…' node scripts/apply-oc-certificate-pricing.mjs --commit
//   Different source building:
//     REDIS_URL='rediss://…' node scripts/apply-oc-certificate-pricing.mjs --plan="Avant"
//
//   (Use the same REDIS_URL that the production Vercel deployment uses. For a
//    demo store, also set DEMO_MODE=true.)
// ─────────────────────────────────────────────────────────────────────────────

import { readData, writeData, KV_AVAILABLE } from "../api/_lib/store.js";

const args = process.argv.slice(2);
const COMMIT = args.includes("--commit");
const planArg = (args.find(a => a.startsWith("--plan=")) || "--plan=Avant").slice("--plan=".length);

const norm = s => String(s || "").trim().toLowerCase();
const isOcCertProduct = p => /^oc certificate/i.test(String(p?.name || "").trim());
const money = v => (typeof v === "number" ? `$${v.toFixed(2)}` : String(v));

// Canonical tier classification — order matters (checked top to bottom).
const TIER_RULES = [
  { tier: "Priority Express", test: s => s.includes("express") },
  { tier: "Priority",         test: s => s.includes("priority") },
  { tier: "Standard",         test: s => s.includes("standard") },
];
function classifyTier(product) {
  const s = norm(`${product?.name || ""} ${product?.description || ""}`);
  const hit = TIER_RULES.find(r => r.test(s));
  return hit ? hit.tier : null;
}

function findPlan(plans, sel) {
  // Exact id first, then substring match on id / name / address.
  let p = plans.find(p => p.id === sel);
  if (p) return p;
  const n = norm(sel);
  const matches = plans.filter(p =>
    norm(p.id).includes(n) || norm(p.name).includes(n) || norm(p.address).includes(n));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1)
    throw new Error(`"${sel}" matched ${matches.length} buildings: ${matches.map(m => `${m.id} (${m.name})`).join(", ")}. Re-run with an exact --plan=<id>.`);
  return null;
}

async function main() {
  if (!KV_AVAILABLE) {
    console.error("No REDIS_URL/KV_URL is set. Point this at your store, e.g.:\n  REDIS_URL='rediss://…' node scripts/apply-oc-certificate-pricing.mjs");
    process.exit(1);
  }

  const data = await readData();
  const plans = data.strataPlans || [];
  const source = findPlan(plans, planArg);
  if (!source) {
    console.error(`No building matched --plan="${planArg}".`);
    console.error("Available:", plans.map(p => `${p.id} (${p.name})`).join(", "));
    process.exit(1);
  }

  const sourceOcProducts = (source.products || []).filter(isOcCertProduct);
  if (sourceOcProducts.length === 0) {
    console.error(`Building ${source.id} (${source.name}) has no products named "OC Certificate…". Nothing to roll out — aborting.`);
    process.exit(1);
  }

  // Classify every source OC Certificate product into a tier; abort on
  // anything unclassifiable or duplicated rather than guessing.
  const priceByTier = new Map();
  const sourceUnclassified = [];
  for (const p of sourceOcProducts) {
    const tier = classifyTier(p);
    if (!tier) { sourceUnclassified.push(p); continue; }
    if (priceByTier.has(tier)) {
      throw new Error(
        `Source building ${source.id} has two OC Certificate products that both classify as "${tier}" ` +
        `("${priceByTier.get(tier).name}" and "${p.name}"). Aborting — resolve the ambiguity on the source building first.`);
    }
    priceByTier.set(tier, p);
  }
  if (sourceUnclassified.length > 0) {
    throw new Error(
      `Source building ${source.id} has OC Certificate product(s) that don't classify into Standard/Priority/Priority Express: ` +
      sourceUnclassified.map(p => `"${p.name}" (description: "${p.description || ""}")`).join(", ") +
      `. Aborting — fix the source pricing or extend the tier rules before rolling out.`);
  }

  console.log(`\nSource building: ${source.id} — ${source.name}`);
  console.log("OC Certificate pricing to roll out:");
  for (const [tier, p] of priceByTier)
    console.log(`  ${tier.padEnd(16)} "${p.name}" / "${p.description || ""}"  price=${money(p.price)}${p.secondaryPrice != null ? `  secondaryPrice=${money(p.secondaryPrice)}` : ""}`);

  const changes = [];       // { plan, product, tier, field, before, after }
  const unmatched = [];     // OC-cert-named products on other buildings that don't classify, or whose tier the source lacks

  for (const plan of plans) {
    if (plan.id === source.id) continue;
    for (const product of (plan.products || [])) {
      if (!isOcCertProduct(product)) continue;
      const tier = classifyTier(product);
      const srcProduct = tier ? priceByTier.get(tier) : null;
      if (!srcProduct) {
        unmatched.push({ plan, product, tier });
        continue;
      }
      if (product.price !== srcProduct.price) {
        changes.push({ plan, product, tier, field: "price", before: product.price, after: srcProduct.price });
      }
      if (srcProduct.secondaryPrice != null && product.secondaryPrice !== srcProduct.secondaryPrice) {
        changes.push({ plan, product, tier, field: "secondaryPrice", before: product.secondaryPrice, after: srcProduct.secondaryPrice });
      }
    }
  }

  if (unmatched.length > 0) {
    console.log(`\n${unmatched.length} OC Certificate product(s) on other buildings could not be matched to a source tier — left untouched:`);
    for (const { plan, product, tier } of unmatched)
      console.log(`  ${plan.id.padEnd(10)} ${plan.name.padEnd(28)} "${product.name}" / "${product.description || ""}"  ${tier ? `(classified "${tier}", but source has no such tier)` : "(unclassifiable)"}`);
  }

  if (changes.length === 0) {
    console.log("\nNothing to change — every matched OC Certificate product on every other building already matches the source pricing. ✅");
    return;
  }

  console.log(`\nPlanned changes (${changes.length}):`);
  for (const { plan, product, tier, field, before, after } of changes)
    console.log(`  ${plan.id.padEnd(10)} ${plan.name.padEnd(28)} [${tier}] "${product.name}" ${field}: ${money(before)} → ${money(after)}`);

  if (!COMMIT) {
    console.log("\nDRY RUN — nothing written. Re-run with --commit to apply.");
    return;
  }

  for (const { product, field, after } of changes) product[field] = after;
  await writeData(data);
  console.log(`\n✅ Committed. ${changes.length} field(s) updated across ${new Set(changes.map(c => c.plan.id)).size} building(s).`);
}

main().then(() => process.exit(0)).catch(err => {
  console.error("\n❌", err.message);
  process.exit(1);
});
