// api/_lib/store-concurrency.test.js
// writeData's change-diff must be scoped to ONE read-modify-write cycle.
//
// The diff baseline used to live in module-level variables. A warm Node
// instance serves concurrent invocations (Fluid Compute, plus any `waitUntil`
// work that outlives its response), so whichever request read last owned the
// baseline for everyone. A writer would then compare its own orders against
// another request's snapshot, conclude that orders it never touched had
// "changed", and write its stale copies over the other request's fresh ones —
// silently reverting a confirmed payment when an admin updated an unrelated
// order, with no error raised anywhere.

import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, existsSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

delete process.env.REDIS_URL;
delete process.env.KV_URL;
const KV_DIR = mkdtempSync(join(tmpdir(), "tocs-kv-concurrency-"));
process.env.LOCAL_KV_DIR = KV_DIR;

const store = await import("./store.js");

const fileFor = (key) => join(KV_DIR, key.replace(/[^A-Za-z0-9._-]+/g, "_") + ".json");
const readKey = (key) => {
  const f = fileFor(key);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")).v : null;
};
const statusOf = (id) => readKey(`tocs:order:${id}`)?.status;

const order = (id, status) => ({
  id, status, total: 220, date: "2026-06-10T00:00:00.000Z",
  items: [{ productId: "P1", productName: "OC Cert", price: 220 }], auditLog: [],
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

beforeEach(async () => {
  for (const f of readdirSync(KV_DIR)) unlinkSync(join(KV_DIR, f));
  await store.replaceData({
    strataPlans: [],
    orders: [order("ORD-A", "Pending Payment"), order("ORD-B", "Pending Payment")],
  });
});

describe("concurrent read-modify-write cycles", () => {
  it("does not let one request's write revert an order it never touched", async () => {
    // Request A: admin moves ORD-A to Processing, with work in between the
    // read and the write (an email send, a SharePoint call).
    const requestA = async () => {
      const d = await store.readData();
      await sleep(10);
      d.orders.find(o => o.id === "ORD-A").status = "Processing";
      await store.writeData(d);
    };
    // Request B: the PIQ cron confirms payment on the OTHER order, and
    // finishes while A is still working.
    const requestB = async () => {
      await sleep(3);
      const d = await store.readData();
      d.orders.find(o => o.id === "ORD-B").status = "Paid";
      await store.writeData(d);
    };

    await Promise.all([requestA(), requestB()]);

    expect(statusOf("ORD-A")).toBe("Processing");
    expect(statusOf("ORD-B")).toBe("Paid"); // must not be reverted by A's write
  });

  it("keeps an order added by one request when another writes concurrently", async () => {
    const adder = async () => {
      const d = await store.readData();
      await sleep(8);
      d.orders.unshift(order("ORD-NEW", "Pending Payment"));
      await store.writeData(d);
    };
    const updater = async () => {
      await sleep(2);
      const d = await store.readData();
      d.orders.find(o => o.id === "ORD-A").status = "Issued";
      await store.writeData(d);
    };

    await Promise.all([adder(), updater()]);

    expect(readKey("tocs:order-ids")).toContain("ORD-NEW");
    expect(statusOf("ORD-A")).toBe("Issued");
  });

  it("still writes only the orders that actually changed", async () => {
    const d = await store.readData();
    const before = readKey("tocs:order:ORD-B");
    d.orders.find(o => o.id === "ORD-A").status = "Issued";
    await store.writeData(d);

    expect(statusOf("ORD-A")).toBe("Issued");
    // Untouched order is byte-identical — the diff skipped it.
    expect(readKey("tocs:order:ORD-B")).toEqual(before);
  });

  it("sequential cycles on the same instance still persist correctly", async () => {
    const d1 = await store.readData();
    d1.orders.find(o => o.id === "ORD-A").status = "Processing";
    await store.writeData(d1);

    const d2 = await store.readData();
    d2.orders.find(o => o.id === "ORD-A").status = "Issued";
    await store.writeData(d2);

    expect(statusOf("ORD-A")).toBe("Issued");
  });
});
