// api/orders/item-hygiene.test.js
// Order items are rebuilt server-side rather than persisted as sent.
//
// POST /api/orders used to store the client's item objects verbatim: arbitrary
// extra keys entered the database, control characters reached email subjects /
// the order PDF / the SharePoint folder name, display names were never checked
// against the catalog (so an order's documents could be filed under a building
// it had nothing to do with), perOC lines carried a qty that was never priced
// in but still rendered as "× N", and there was no cap on the line count.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeReq, makeRes } from "../../test/request-factory.js";

let written = null;

const PLAN = {
  id: "SP1", name: "Victoria One", active: true, shippingOptions: [],
  products: [
    { id: "P1", name: "OC Certificate - Standard", price: 183.13, secondaryPrice: 100.68, perOC: true },
    { id: "P2", name: "Insurance Certificate", price: 75 },
  ],
  ownerCorps: { "OC-A": { name: "OC A — Residential" }, "OC-B": { name: "OC B — Commercial" } },
};

vi.mock("../_lib/store.js", () => ({
  readData:   vi.fn(async () => ({ orders: [], strataPlans: [PLAN] })),
  writeData:  vi.fn(async (d) => { written = d; }),
  readConfig: vi.fn(async () => ({ smtp: {}, orderEmail: "o@t.co", sharepoint: {} })),
  cors: vi.fn(), writeAuthority: vi.fn(async () => {}),
  writePiqPollStatus: vi.fn(async () => {}), readPiqPollStatus: vi.fn(async () => null),
  rateLimit: vi.fn(async () => ({ allowed: true })), clientIp: vi.fn(() => "203.0.113.1"),
  validToken: vi.fn(async () => true), withOrderLock: vi.fn(async (_id, fn) => fn()),
  KV_AVAILABLE: false,
}));
vi.mock("../_lib/sharepoint.js", () => ({
  uploadToSharePoint: vi.fn(async () => null), SHAREPOINT_ENABLED: false,
  FOLDER_PATH: "", sanitiseSegment: vi.fn(s => String(s || "")), pushAuditOnce: vi.fn(),
}));
vi.mock("../_lib/pdf.js", () => ({ generateOrderPdf: vi.fn(async () => Buffer.from("")) }));
vi.mock("../_lib/email.js", () => ({
  buildOrderEmailHtml: vi.fn(() => ""), buildCustomerEmailHtml: vi.fn(() => ""),
  buildPiqPaymentEmailHtml: vi.fn(() => ""),
  createTransporter: vi.fn(() => ({ sendMail: vi.fn(async () => ({})) })),
}));
vi.mock("../_lib/piq.js", () => ({ detectPiqPayment: vi.fn(async () => null) }));
vi.mock("../_lib/constants.js", () => ({ normaliseLotNumber: vi.fn(s => String(s || "")) }));
vi.mock("stripe", () => ({ default: vi.fn(() => ({})) }));

const { default: handler } = await import("./index.js");

const contact = { name: "Ada Lovelace", email: "ada@example.com" };
const item = (over = {}) => ({
  productId: "P1", productName: "OC Certificate - Standard", planId: "SP1",
  planName: "Victoria One", lotNumber: "12", ocId: "OC-A", price: 183.13, qty: 1, ...over,
});

async function post(order) {
  const res = makeRes();
  await handler(makeReq({ method: "POST", body: { order } }), res);
  return res;
}

beforeEach(() => { written = null; });

const saved = () => written.orders[0].items[0];

describe("order item hygiene", () => {
  it("drops client-supplied fields outside the whitelist", async () => {
    const res = await post({
      orderCategory: "oc", payment: "bank", total: 183.13, contactInfo: contact,
      items: [item({ isAdmin: true, internalNote: "x", __proto__ohno: 1 })],
    });

    expect(res._status).toBe(200);
    expect(saved()).not.toHaveProperty("isAdmin");
    expect(saved()).not.toHaveProperty("internalNote");
    // ...while keeping everything downstream actually needs. (No
    // managerAdminCharge here — that is keys-only, and set server-side.)
    expect(Object.keys(saved()).sort()).toEqual([
      "lotId", "lotNumber", "ocId", "ocName", "planId", "planName",
      "price", "productId", "productName", "qty", "turnaround",
    ]);
  });

  it("strips control characters from item strings", async () => {
    await post({
      orderCategory: "oc", payment: "bank", total: 183.13, contactInfo: contact,
      items: [item({ lotNumber: "12\r\nBcc: attacker@example.com" })],
    });

    expect(saved().lotNumber).toBe("12Bcc: attacker@example.com");
    expect(saved().lotNumber).not.toMatch(/[\r\n]/);
  });

  it("overrides a spoofed product name from the catalog", async () => {
    await post({
      orderCategory: "oc", payment: "bank", total: 183.13, contactInfo: contact,
      items: [item({ productName: "Totally Different Product" })],
    });
    expect(saved().productName).toBe("OC Certificate - Standard");
  });

  it("overrides a spoofed building name from the catalog", async () => {
    // planName drives the SharePoint folder the order's documents are filed in.
    await post({
      orderCategory: "oc", payment: "bank", total: 183.13, contactInfo: contact,
      items: [item({ planName: "Some Other Building" })],
    });
    expect(saved().planName).toBe("Victoria One");
  });

  it("overrides a spoofed Owner Corporation name from the catalog", async () => {
    await post({
      orderCategory: "oc", payment: "bank", total: 183.13, contactInfo: contact,
      items: [item({ ocName: "OC Z — Invented" })],
    });
    expect(saved().ocName).toBe("OC A — Residential");
  });

  it("rejects a perOC item whose ocId is not in the building", async () => {
    const res = await post({
      orderCategory: "oc", payment: "bank", total: 183.13, contactInfo: contact,
      items: [item({ ocId: "OC-NOPE" })],
    });
    expect(res._status).toBe(400);
    expect(res._body.error).toMatch(/valid Owner Corporation is required/);
  });

  it("clamps qty to 1 on a per-OC certificate", async () => {
    // qty was never priced in, but reached the PDF and emails as "× 500".
    await post({
      orderCategory: "oc", payment: "bank", total: 183.13, contactInfo: contact,
      items: [item({ qty: 500 })],
    });
    expect(saved().qty).toBe(1);
    expect(written.orders[0].total).toBe(183.13);
  });

  it("keeps qty on a non-perOC product and prices it per unit", async () => {
    const res = await post({
      orderCategory: "oc", payment: "bank", total: 225, contactInfo: contact,
      items: [{ productId: "P2", productName: "Insurance Certificate", planId: "SP1",
                planName: "Victoria One", lotNumber: "12", price: 75, qty: 3 }],
    });
    expect(res._status).toBe(200);
    expect(saved().qty).toBe(3);
    expect(written.orders[0].total).toBe(225);
  });

  it("requires a lot number on every item", async () => {
    // The portal cannot produce one without it — the product catalogue sits
    // behind `lotNumber.trim() &&` — so this only rejects hand-built requests.
    const res = await post({
      orderCategory: "oc", payment: "bank", total: 183.13, contactInfo: contact,
      items: [item({ lotNumber: "" })],
    });
    expect(res._status).toBe(400);
    expect(res._body.error).toMatch(/must include a lot number/);
  });

  it("rejects a lot number that is only whitespace", async () => {
    const res = await post({
      orderCategory: "oc", payment: "bank", total: 183.13, contactInfo: contact,
      items: [item({ lotNumber: "   " })],
    });
    expect(res._status).toBe(400);
  });

  it("accepts an order whose items all carry a lot number", async () => {
    const res = await post({
      orderCategory: "oc", payment: "bank", total: 283.81, contactInfo: contact,
      items: [item({ ocId: "OC-A" }), item({ ocId: "OC-B", price: 100.68 })],
    });
    expect(res._status).toBe(200);
    expect(written.orders[0].items.every(i => i.lotNumber === "12")).toBe(true);
  });

  it("does not require lotId — the cart always sends null", async () => {
    const res = await post({
      orderCategory: "oc", payment: "bank", total: 183.13, contactInfo: contact,
      items: [item({ lotId: null })],
    });
    expect(res._status).toBe(200);
    expect(saved().lotId).toBeNull();
  });

  it("rejects more than 50 line items", async () => {
    const res = await post({
      orderCategory: "oc", payment: "bank", total: 1, contactInfo: contact,
      items: Array.from({ length: 51 }, (_, i) => item({ ocId: `OC-${i}` })),
    });
    expect(res._status).toBe(400);
    expect(res._body.error).toMatch(/more than 50 items/);
  });
});
