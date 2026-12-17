// api/orders/closure.test.js
// POST /api/orders must refuse OC-certificate orders while the holiday office
// closure is active, and keep accepting keys/fob orders.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeReq, makeRes } from "../../test/request-factory.js";

let config = {};
const PLANS = [{
  id: "SP1", name: "Harbour View", active: true, shippingOptions: [],
  lots: [{ id: "L1", number: "1", ownerCorps: ["OC-A"] }],
  ownerCorps: { "OC-A": { name: "OC A" } },
  products: [
    { id: "P1", name: "OC Certificate", category: "oc", price: 100, perOC: true },
    { id: "K3", name: "Garage Remote", category: "keys", price: 110 },
  ],
}];

vi.mock("../_lib/store.js", () => ({
  readData:           vi.fn(async () => ({ orders: [], strataPlans: PLANS })),
  writeData:          vi.fn(async () => {}),
  readConfig:         vi.fn(async () => structuredClone(config)),
  cors:               vi.fn(),
  writeAuthority:     vi.fn(async () => {}),
  writePiqPollStatus: vi.fn(async () => {}),
  readPiqPollStatus:  vi.fn(async () => null),
  rateLimit:          vi.fn(async () => ({ allowed: true })),
  clientIp:           vi.fn(() => "203.0.113.1"),
  validToken:         vi.fn(async () => true),
  KV_AVAILABLE:       false,
}));
vi.mock("../_lib/sharepoint.js", () => ({
  uploadToSharePoint: vi.fn(async () => null), SHAREPOINT_ENABLED: false, FOLDER_PATH: "",
  sanitiseSegment: vi.fn((s) => String(s || "")), pushAuditOnce: vi.fn(),
}));
vi.mock("../_lib/pdf.js",   () => ({ generateOrderPdf: vi.fn(async () => Buffer.from("")) }));
vi.mock("../_lib/email.js", () => ({
  buildOrderEmailHtml: vi.fn(() => ""), buildCustomerEmailHtml: vi.fn(() => ""),
  buildPiqPaymentEmailHtml: vi.fn(() => ""), createTransporter: vi.fn(() => ({ sendMail: vi.fn(async () => ({})) })),
}));
vi.mock("../_lib/piq.js",       () => ({ detectPiqPayment: vi.fn(async () => null) }));
vi.mock("../_lib/constants.js", () => ({ normaliseLotNumber: vi.fn((s) => String(s || "")) }));
vi.mock("stripe", () => ({ default: vi.fn(() => ({})) }));

const { default: handler } = await import("./index.js");

const contactInfo = { name: "Emma Henderson", email: "emma@example.com", phone: "0428914255" };
const ocOrder = (payment = "bank") => ({ order: {
  orderCategory: "oc", payment, total: 100, contactInfo,
  items: [{ productId: "P1", productName: "OC Certificate", planId: "SP1", planName: "Harbour View", lotNumber: "1", ocId: "OC-A", ocName: "OC A", price: 100 }],
} });
const keysOrder = () => ({ order: {
  orderCategory: "keys", payment: "invoice", total: 110, contactInfo,
  items: [{ productId: "K3", productName: "Garage Remote", planId: "SP1", lotNumber: "1", price: 110, qty: 1 }],
} });

async function post(body) {
  const res = makeRes();
  await handler(makeReq({ method: "POST", body }), res);
  return res;
}

const ACTIVE = { enabled: true, title: "Holiday Closure", message: "Back on 6 January." };

describe("POST /api/orders — holiday office closure", () => {
  beforeEach(() => { config = { smtp: {}, orderEmail: "orders@tocs.co", sharepoint: {} }; });

  it("refuses an OC order while the closure is active, with the admin's message", async () => {
    config.closureNotice = ACTIVE;
    const res = await post(ocOrder());
    expect(res._status).toBe(403);
    expect(res._body.code).toBe("OFFICE_CLOSED");
    expect(res._body.error).toBe("Your order has not been placed. Holiday Closure: Back on 6 January.");
  });

  it("refuses OC orders for every payment method, including Stripe", async () => {
    config.closureNotice = ACTIVE;
    config.stripe = { secretKey: "sk_test_x" };
    for (const p of ["bank", "payid", "stripe"]) {
      const res = await post(ocOrder(p));
      expect(res._status, p).toBe(403);
    }
  });

  it("still accepts keys/fob orders during the closure", async () => {
    config.closureNotice = ACTIVE;
    const res = await post(keysOrder());
    expect(res._status).toBe(200);
    expect(res._body.ok).toBe(true);
  });

  it("does not block OC orders when the closure is switched off", async () => {
    config.closureNotice = { ...ACTIVE, enabled: false };
    const res = await post(ocOrder());
    expect(res._status, JSON.stringify(res._body)).toBe(200);
    expect(res._body.ok).toBe(true);
  });

  it("does not block OC orders before a scheduled closure starts", async () => {
    config.closureNotice = { ...ACTIVE, startsAt: new Date(Date.now() + 86_400_000).toISOString() };
    const res = await post(ocOrder());
    expect(res._status, JSON.stringify(res._body)).toBe(200);
    expect(res._body.ok).toBe(true);
  });

  it("does not block OC orders after a scheduled closure has ended", async () => {
    config.closureNotice = { ...ACTIVE, endsAt: new Date(Date.now() - 1000).toISOString() };
    const res = await post(ocOrder());
    expect(res._status, JSON.stringify(res._body)).toBe(200);
    expect(res._body.ok).toBe(true);
  });
});
