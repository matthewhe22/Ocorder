// api/orders/manager-admin-charge.test.js
// Regression tests for the internal Manager Admin Charge snapshot.
//
// Bug: the admin Excel export's "Manager Admin Charge (AUD)" column was always
// blank on the Vercel backend, even for buildings with a charge configured.
// This handler persisted the client's `items` verbatim, and the public plan
// catalog (GET /api/plans, GET /api/data) strips `managerAdminCharge` — so the
// browser's cart always sent 0. The value must be taken from the server-side
// catalog at order creation, exactly as the local server.js does.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeReq, makeRes } from "../../test/request-factory.js";

let writtenData = null;

const PLANS = [{
  id: "SP1",
  name: "Victoria One",
  active: true,
  // perOC items must reference a real Owner Corporation.
  ownerCorps: { "OC-A": { name: "OC A — Residential" } },
  products: [
    { id: "K1", name: "Fob", category: "keys", price: 36.5, managerAdminCharge: 20 },
    { id: "K9", name: "Trolley Key", category: "keys", price: 0 }, // no charge configured
    { id: "P1", name: "OC Certificate - Standard", price: 183.13, perOC: true, secondaryPrice: 100.68 },
  ],
}];

vi.mock("../_lib/store.js", () => ({
  readData:           vi.fn(async () => ({ orders: [], strataPlans: PLANS })),
  writeData:          vi.fn(async (d) => { writtenData = d; }),
  readConfig:         vi.fn(async () => ({ smtp: {}, orderEmail: "orders@tocs.co", sharepoint: {} })),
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
  uploadToSharePoint: vi.fn(async () => null),
  SHAREPOINT_ENABLED: false,
  FOLDER_PATH:        "",
  sanitiseSegment:    vi.fn((s) => String(s || "")),
  pushAuditOnce:      vi.fn(),
}));

vi.mock("../_lib/pdf.js",   () => ({ generateOrderPdf: vi.fn(async () => Buffer.from("")) }));
vi.mock("../_lib/email.js", () => ({
  buildOrderEmailHtml:      vi.fn(() => "<html></html>"),
  buildCustomerEmailHtml:   vi.fn(() => "<html></html>"),
  buildPiqPaymentEmailHtml: vi.fn(() => "<html></html>"),
  createTransporter:        vi.fn(() => ({ sendMail: vi.fn(async () => ({})) })),
}));
vi.mock("../_lib/piq.js",       () => ({ detectPiqPayment: vi.fn(async () => null) }));
vi.mock("../_lib/constants.js", () => ({ normaliseLotNumber: vi.fn((s) => String(s || "")) }));
vi.mock("stripe", () => ({ default: vi.fn(() => ({})) }));

const { default: handler } = await import("./index.js");

function keysOrder(itemOverrides = {}, { qty = 1, price = 36.5, total = 36.5 } = {}) {
  return {
    order: {
      orderCategory: "keys",
      payment:       "invoice",
      total,
      contactInfo:   { name: "Victor Leung", email: "victor@example.com", phone: "0412 000 000" },
      items: [{
        productId:   "K1",
        productName: "Fob",
        planId:      "SP1",
        planName:    "Victoria One",
        lotNumber:   "2807",
        price,
        qty,
        ...itemOverrides,
      }],
    },
  };
}

async function post(body) {
  const req = makeReq({ method: "POST", body });
  const res = makeRes();
  await handler(req, res);
  return res;
}

const savedItems = () => writtenData.orders[0].items;

describe("POST /api/orders — Manager Admin Charge snapshot", () => {
  beforeEach(() => { writtenData = null; });

  it("snapshots the charge from the plan catalog when the client sends none", async () => {
    // This is exactly what the browser sends: the public catalog strips the
    // field, so the cart carries 0 (or nothing at all).
    const res = await post(keysOrder({ managerAdminCharge: 0 }, { qty: 3, price: 109.5, total: 109.5 }));

    expect(res._status).toBe(200);
    expect(savedItems()[0].managerAdminCharge).toBe(20);
  });

  it("ignores a client-supplied charge and uses the catalog value", async () => {
    const res = await post(keysOrder({ managerAdminCharge: 9999 }));

    expect(res._status).toBe(200);
    expect(savedItems()[0].managerAdminCharge).toBe(20);
  });

  it("leaves the field unset for a keys product with no charge configured", async () => {
    const res = await post(keysOrder(
      { productId: "K9", productName: "Trolley Key", managerAdminCharge: 50 },
      { price: 0, total: 0 },
    ));

    expect(res._status).toBe(200);
    expect("managerAdminCharge" in savedItems()[0]).toBe(false);
  });

  it("never echoes the internal charge back to the customer", async () => {
    const res = await post(keysOrder());

    expect(res._status).toBe(200);
    expect("managerAdminCharge" in res._body.order.items[0]).toBe(false);
  });

  it("does not attach a charge to OC certificate items", async () => {
    const res = await post({
      order: {
        orderCategory: "oc",
        payment:       "bank",
        total:         183.13,
        contactInfo:   { name: "Ada Lovelace", email: "ada@example.com" },
        items: [{
          productId: "P1", productName: "OC Certificate - Standard", planId: "SP1",
          planName: "Victoria One", lotNumber: "12", ocId: "OC-A", price: 183.13, qty: 1,
          managerAdminCharge: 40,
        }],
      },
    });

    expect(res._status).toBe(200);
    expect("managerAdminCharge" in savedItems()[0]).toBe(false);
  });
});
