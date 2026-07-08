// scripts/apply-oc-certificate-pricing.mjs
// ─────────────────────────────────────────────────────────────────────────────
// Roll one building's OC Certificate pricing out to every other building.
//
// WHY THIS EXISTS
//   A source building (default: the one whose name contains "Avant") has just
//   had its OC Certificate product prices (one row per type — e.g.
//   "OC Certificate — Standard", "OC Certificate — Urgent") updated to new
//   figures. This applies those same price / secondaryPrice values to the
//   identically-named OC Certificate product on every OTHER building.
//
// HOW IT MATCHES PRODUCTS (no guessing)
//   Only products whose name starts with "OC Certificate" (case-insensitive)
//   are treated as OC Certificate products — this excludes other per-building
//   catalog items like "Register of Owners Search" or "Insurance Certificate
//   of Currency", which are priced independently per building.
//   A target building's OC Certificate product is only touched if its name
//   matches (case-insensitive, trimmed) one of the source building's OC
//   Certificate product names EXACTLY — e.g. both call it
//   "OC Certificate — Standard". Products on other buildings named
//   "OC Certificate — <something the source doesn't have>" are left alone and
//   reported so a human can decide what to do with them.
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
const isOcCertProduct = p => /^oc certificate\b/i.test(String(p?.name || "").trim());
const money = v => (typeof v === "number" ? `$${v.toFixed(2)}` : String(v));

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
    console.error(`Building ${source.id} (${source.name}) has no products named "OC Certificate — …". Nothing to roll out — aborting.`);
    process.exit(1);
  }

  console.log(`\nSource building: ${source.id} — ${source.name}`);
  console.log("OC Certificate pricing to roll out:");
  for (const p of sourceOcProducts)
    console.log(`  ${p.name.padEnd(28)} price=${money(p.price)}${p.secondaryPrice != null ? `  secondaryPrice=${money(p.secondaryPrice)}` : ""}`);

  const priceByName = new Map(sourceOcProducts.map(p => [norm(p.name), p]));

  const changes = [];       // { plan, product, field, before, after }
  const unmatched = [];     // OC-cert-named products on other buildings with no same-named source product

  for (const plan of plans) {
    if (plan.id === source.id) continue;
    for (const product of (plan.products || [])) {
      if (!isOcCertProduct(product)) continue;
      const srcProduct = priceByName.get(norm(product.name));
      if (!srcProduct) {
        unmatched.push({ plan, product });
        continue;
      }
      if (product.price !== srcProduct.price) {
        changes.push({ plan, product, field: "price", before: product.price, after: srcProduct.price });
      }
      if (srcProduct.secondaryPrice != null && product.secondaryPrice !== srcProduct.secondaryPrice) {
        changes.push({ plan, product, field: "secondaryPrice", before: product.secondaryPrice, after: srcProduct.secondaryPrice });
      }
    }
  }

  if (unmatched.length > 0) {
    console.log(`\n${unmatched.length} OC Certificate product(s) on other buildings have no same-named match on ${source.id} — left untouched:`);
    for (const { plan, product } of unmatched)
      console.log(`  ${plan.id.padEnd(10)} ${plan.name.padEnd(28)} "${product.name}"`);
  }

  if (changes.length === 0) {
    console.log("\nNothing to change — every matching OC Certificate product on every other building already matches the source pricing. ✅");
    return;
  }

  console.log(`\nPlanned changes (${changes.length}):`);
  for (const { plan, product, field, before, after } of changes)
    console.log(`  ${plan.id.padEnd(10)} ${plan.name.padEnd(28)} ${product.name.padEnd(28)} ${field}: ${money(before)} → ${money(after)}`);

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
