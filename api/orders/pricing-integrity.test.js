// api/orders/pricing-integrity.test.js
// Server-side price integrity for POST /api/orders.
//
// Keys/fob orders used to trust the client's `item.price` and
// `selectedShipping.cost` outright — the reconciliation loop did
// `recomputedItemsTotal += item.price; continue;` with no catalog lookup, and
// shipping was read straight off the request. A crafted order could buy a
// $36.50 fob with free express shipping for one cent, and because nothing tied
// orderCategory to a payment method it could be taken through Stripe, where the
// webhook marks it Paid with no admin review.
//
// These tests pin both directions: the tampered orders are rejected, and the
// legitimate ones the portal actually sends still go through.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeReq, makeRes } from "../../test/request-factory.js";

let written = null;
let config = {};

const PLAN = {
  id: "SP1", name: "Victoria One", active: true,
  shippingOptions: [
    { id: "pickup",  name: "Pickup",       cost: 0,  requiresAddress: false },
    { id: "express", name: "Express Post", cost: 30, requiresAddress: true  },
  ],
  products: [
    { id: "K1", name: "Fob", category: "keys", price: 36.5, managerAdminCharge: 20 },
    // Bulky item with a per-product shipping override on the express option.
    { id: "K2", name: "Intercom Handset", category: "keys", price: 90, shippingCosts: { express: 45 } },
    // Legitimately $0 — quoted by the locksmith, invoiced later.
    { id: "K3", name: "Letterbox Key", category: "keys", price: 0 },
    { id: "P1", name: "OC Certificate - Standard", price: 183.13, secondaryPrice: 100.68, perOC: true },
  ],
  ownerCorps: { "OC-A": { name: "OC A" }, "OC-B": { name: "OC B" } },
};

vi.mock("../_lib/store.js", () => ({
  readData:   vi.fn(async () => ({ orders: [], strataPlans: [PLAN] })),
  writeData:  vi.fn(async (d) => { written = d; }),
  readConfig: vi.fn(async () => ({ smtp: {}, orderEmail: "o@t.co", sharepoint: {}, ...config })),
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

async function post(order) {
  const res = makeRes();
  await handler(makeReq({ method: "POST", body: { order } }), res);
  return res;
}

const contact = { name: "Victor Leung", email: "victor@example.com", phone: "0412 000 000" };
const keysItem = (over = {}) => ({
  productId: "K1", productName: "Fob", planId: "SP1", planName: "Victoria One",
  lotNumber: "2807", price: 36.5, qty: 1, ...over,
});
const ocItem = (over = {}) => ({
  productId: "P1", productName: "OC Certificate - Standard", planId: "SP1",
  planName: "Victoria One", lotNumber: "12", ocId: "OC-A", price: 183.13, qty: 1, ...over,
});

beforeEach(() => { written = null; config = {}; });

describe("keys/fob pricing is derived from the catalog", () => {
  it("accepts a genuine order: 3 × $36.50 fob + $30 express", async () => {
    const res = await post({
      orderCategory: "keys", payment: "invoice", total: 139.5, contactInfo: contact,
      selectedShipping: { id: "express", name: "Express Post", type: "express", cost: 30 },
      items: [keysItem({ price: 109.5, qty: 3 })],
    });
    expect(res._status).toBe(200);
    expect(written.orders[0].total).toBe(139.5);
  });

  it("rejects a client-chosen price below the catalog price", async () => {
    const res = await post({
      orderCategory: "keys", payment: "invoice", total: 0.01, contactInfo: contact,
      selectedShipping: { id: "express", name: "Express Post", type: "express", cost: 0 },
      items: [keysItem({ price: 0.01 })],
    });
    expect(res._status).toBe(400);
    expect(res._body.error).toMatch(/must be \$36\.50/);
  });

  it("rejects express shipping declared free when the catalog charges $30", async () => {
    const res = await post({
      orderCategory: "keys", payment: "invoice", total: 36.5, contactInfo: contact,
      selectedShipping: { id: "express", name: "Express Post", type: "express", cost: 0 },
      items: [keysItem()],
    });
    expect(res._status).toBe(400);
    expect(res._body.error).toMatch(/Invalid total: expected \$66\.50/);
  });

  it("honours a per-product shipping override (max across the cart)", async () => {
    // K2 overrides express to $45; K1 has no override. Highest wins, as the
    // cart's own calcShippingCost does.
    const res = await post({
      orderCategory: "keys", payment: "invoice", total: 171.5, contactInfo: contact,
      selectedShipping: { id: "express", name: "Express Post", type: "express", cost: 45 },
      items: [keysItem(), { productId: "K2", productName: "Intercom Handset", planId: "SP1",
                            planName: "Victoria One", lotNumber: "2807", price: 90, qty: 1 }],
    });
    expect(res._status).toBe(200);
    expect(written.orders[0].selectedShipping.cost).toBe(45);
    expect(written.orders[0].total).toBe(171.5);
  });

  it("still allows a legitimately $0 product (locksmith-quoted)", async () => {
    const res = await post({
      orderCategory: "keys", payment: "invoice", total: 0, contactInfo: contact,
      selectedShipping: { id: "pickup", name: "Pickup", type: "pickup", cost: 0 },
      items: [{ productId: "K3", productName: "Letterbox Key", planId: "SP1",
                planName: "Victoria One", lotNumber: "2807", price: 0, qty: 1 }],
    });
    expect(res._status).toBe(200);
    expect(written.orders[0].total).toBe(0);
  });

  it("rejects an unknown shipping option", async () => {
    const res = await post({
      orderCategory: "keys", payment: "invoice", total: 36.5, contactInfo: contact,
      selectedShipping: { id: "free-ship-lol", name: "Free", type: "std", cost: 0 },
      items: [keysItem()],
    });
    expect(res._status).toBe(400);
    expect(res._body.error).toMatch(/unknown shipping option/i);
  });
});

describe("order category and product category must agree", () => {
  it("rejects a keys product bought through the OC flow", async () => {
    const res = await post({
      orderCategory: "oc", payment: "bank", total: 36.5, contactInfo: contact,
      items: [keysItem()],
    });
    expect(res._status).toBe(400);
    expect(res._body.error).toMatch(/not valid for OC certificate orders/);
  });

  it("rejects an OC certificate bought through the keys flow", async () => {
    const res = await post({
      orderCategory: "keys", payment: "invoice", total: 183.13, contactInfo: contact,
      selectedShipping: { id: "pickup", name: "Pickup", type: "pickup", cost: 0 },
      items: [ocItem()],
    });
    expect(res._status).toBe(400);
    expect(res._body.error).toMatch(/not valid for keys\/fobs orders/);
  });
});

describe("per-OC volume discount", () => {
  it("still applies across two DIFFERENT Owner Corporations", async () => {
    const res = await post({
      orderCategory: "oc", payment: "bank", total: 283.81, contactInfo: contact,
      items: [ocItem({ ocId: "OC-A" }), ocItem({ ocId: "OC-B", price: 100.68 })],
    });
    expect(res._status).toBe(200);
    expect(written.orders[0].total).toBe(283.81); // 183.13 primary + 100.68 secondary
  });

  it("rejects the same OC submitted twice to claim the discount", async () => {
    const res = await post({
      orderCategory: "oc", payment: "bank", total: 283.81, contactInfo: contact,
      items: [ocItem({ ocId: "OC-A" }), ocItem({ ocId: "OC-A", price: 100.68 })],
    });
    expect(res._status).toBe(400);
    expect(res._body.error).toMatch(/Duplicate item/);
  });
});

describe("admin-disabled payment methods are enforced server-side", () => {
  it("rejects bank transfer when the admin disabled it", async () => {
    config = { paymentMethods: { bankEnabled: false } };
    const res = await post({
      orderCategory: "oc", payment: "bank", total: 183.13, contactInfo: contact, items: [ocItem()],
    });
    expect(res._status).toBe(400);
    expect(res._body.error).toMatch(/Bank transfer payments are currently disabled/);
  });

  it("rejects PayID when the admin disabled it", async () => {
    config = { paymentMethods: { payidEnabled: false } };
    const res = await post({
      orderCategory: "oc", payment: "payid", total: 183.13, contactInfo: contact, items: [ocItem()],
    });
    expect(res._status).toBe(400);
    expect(res._body.error).toMatch(/PayID payments are currently disabled/);
  });

  it("still accepts a method that is enabled", async () => {
    config = { paymentMethods: { bankEnabled: true, payidEnabled: false } };
    const res = await post({
      orderCategory: "oc", payment: "bank", total: 183.13, contactInfo: contact, items: [ocItem()],
    });
    expect(res._status).toBe(200);
  });
});
