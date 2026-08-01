// api/orders/[id]/refund-record.test.js
// Cancelling an order with a refund must persist the refund on the server.
//
// The cancel modal has always POSTed {status, note, refund} to
// PUT /api/orders/:id/status, but the handler destructured only {status, note}.
// The refund amount/method/reference an admin recorded survived purely as an
// optimistic client-side merge and vanished on the next page load, leaving no
// record that a refund had been issued — inviting a duplicate refund, or a real
// one never being reconciled.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeReq, makeRes } from "../../../test/request-factory.js";

let storeData = null;
let written = null;

vi.mock("../../_lib/store.js", () => ({
  readData:        vi.fn(async () => structuredClone(storeData)),
  writeData:       vi.fn(async (d) => { written = d; }),
  readOrder:       vi.fn(async (id) => structuredClone(storeData.orders.find(o => o.id === id) || null)),
  readConfig:      vi.fn(async () => ({ smtp: {}, sharepoint: {} })),
  validToken:      vi.fn(async () => true),
  validAdminToken: vi.fn(async () => true),
  verifyToken:     vi.fn(async () => ({ user: "info@tocs.co" })),
  extractToken:    vi.fn(() => "valid-token"),
  cors:            vi.fn(),
  readAuthority:   vi.fn(async () => null),
  writeCertificate: vi.fn(async () => {}),
  readCertificate: vi.fn(async () => null),
  withOrderLock:   vi.fn(async (_id, fn) => fn()),
  rateLimit:       vi.fn(async () => ({ allowed: true })),
  clientIp:        vi.fn(() => "203.0.113.1"),
  KV_AVAILABLE:    false,
}));
vi.mock("../../_lib/sharepoint.js", () => ({
  uploadToSharePoint: vi.fn(async () => null), SHAREPOINT_ENABLED: false,
  isSharePointEnabled: vi.fn(() => false), uploadOrderDocs: vi.fn(async () => ({})),
  sanitiseSegment: vi.fn((s) => String(s || "")), pushAuditOnce: vi.fn(),
}));
vi.mock("../../_lib/email.js", () => ({
  buildOrderEmailHtml: vi.fn(() => ""), buildCustomerEmailHtml: vi.fn(() => ""),
  buildPiqPaymentEmailHtml: vi.fn(() => ""),
  createTransporter: vi.fn(() => ({ sendMail: vi.fn(async () => ({})) })),
}));
vi.mock("../../_lib/pdf.js", () => ({
  generateOrderPdf: vi.fn(async () => Buffer.from("")),
  generateReceiptPdf: vi.fn(async () => Buffer.from("")),
}));
vi.mock("../../_lib/piq.js", () => ({ detectPiqPayment: vi.fn(async () => null) }));
vi.mock("stripe", () => ({ default: vi.fn(() => ({})) }));

const { default: handler } = await import("./[action].js");

beforeEach(() => {
  written = null;
  storeData = {
    strataPlans: [],
    orders: [{
      id: "TOCS-REFUND-1", orderCategory: "oc", payment: "stripe", status: "Issued", total: 500,
      contactInfo: { name: "Emma", email: "emma@example.com" }, items: [], auditLog: [],
    }],
  };
});

async function setStatus(body) {
  const res = makeRes();
  await handler(makeReq({
    method: "PUT", query: { id: "TOCS-REFUND-1", action: "status" },
    headers: { authorization: "Bearer valid-token" }, body,
  }), res);
  return res;
}

const saved = () => written.orders[0];

describe("PUT /api/orders/:id/status — refund records", () => {
  it("persists the refund recorded alongside a cancellation", async () => {
    const res = await setStatus({
      status: "Cancelled", note: "Customer withdrew",
      refund: { amount: 500, method: "stripe", reference: "re_3ABC123" },
    });

    expect(res._status).toBe(200);
    expect(saved().refund).toMatchObject({
      amount: 500, method: "stripe", reference: "re_3ABC123", by: "info@tocs.co",
    });
    expect(saved().refund.ts).toBeTruthy();
  });

  it("writes a Refund recorded audit entry", async () => {
    await setStatus({
      status: "Cancelled", note: "Customer withdrew",
      refund: { amount: 500, method: "stripe", reference: "re_3ABC123" },
    });

    const entry = saved().auditLog.find(a => a.action === "Refund recorded");
    expect(entry).toBeTruthy();
    expect(entry.note).toBe("stripe $500.00 (ref: re_3ABC123)");
  });

  it("rejects an unknown refund method rather than storing it", async () => {
    await setStatus({
      status: "Cancelled", note: "x", refund: { amount: 10, method: "crypto", reference: "" },
    });
    expect(saved().refund.method).toBe("none");
  });

  it("coerces a negative or non-numeric amount to 0", async () => {
    await setStatus({
      status: "Cancelled", note: "x", refund: { amount: -50, method: "bank", reference: "" },
    });
    expect(saved().refund.amount).toBe(0);
  });

  it("truncates an over-long reference", async () => {
    await setStatus({
      status: "Cancelled", note: "x",
      refund: { amount: 1, method: "bank", reference: "R".repeat(500) },
    });
    expect(saved().refund.reference).toHaveLength(200);
  });

  it("ignores a refund sent with a non-cancellation status", async () => {
    await setStatus({ status: "Issued", refund: { amount: 500, method: "stripe", reference: "x" } });
    expect(saved().refund).toBeUndefined();
  });

  it("still cancels normally when no refund is supplied", async () => {
    const res = await setStatus({ status: "Cancelled", note: "No refund due" });
    expect(res._status).toBe(200);
    expect(saved().status).toBe("Cancelled");
    expect(saved().cancelReason).toBe("No refund due");
    expect(saved().refund).toBeUndefined();
  });
});
