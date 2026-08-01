// api/_lib/stripe-event-claim.test.js
// A Stripe event claim taken before processing must be released if the
// processing failed.
//
// The webhook claims event.id up front for idempotency, then does the work. If
// the work threw (lock contention with the stripe-confirm redirect, a transient
// Redis error) the handler returned 503 and asked Stripe to retry — but the
// claim was never given back, so every retry short-circuited as a duplicate.
// A genuinely charged customer could sit in "Awaiting Stripe Payment" forever,
// because the only other path that marks the order Paid is a browser redirect
// they may never complete.
//
// Claim/replay dedup itself is Redis-only (it needs SET NX); without a Redis
// client the helpers deliberately fall open. So this exercises the webhook's
// wiring — that a failed attempt hands the event id back — with the store
// mocked, which is where the defect actually lived.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { Readable } from "node:stream";

process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
process.env.STRIPE_SECRET_KEY = "sk_test";

const EVENT = {
  id: "evt_lock_timeout",
  type: "checkout.session.completed",
  data: { object: { id: "cs_test_1", payment_status: "paid", metadata: { orderId: "TOCS-1" } } },
};

const claimed = [];
const released = [];
let lockBehaviour = () => { throw new Error("lock wait exceeded"); };

vi.mock("./store.js", () => ({
  readData:   vi.fn(async () => ({ orders: [{ id: "TOCS-1", status: "Awaiting Stripe Payment", auditLog: [] }], strataPlans: [] })),
  writeData:  vi.fn(async () => {}),
  readConfig: vi.fn(async () => ({ stripe: { secretKey: "sk_test" }, smtp: {}, sharepoint: {} })),
  readAuthority: vi.fn(async () => null),
  cors: vi.fn(),
  withOrderLock: vi.fn(async (_id, fn) => lockBehaviour(fn)),
  tryClaimStripeEvent: vi.fn(async (id) => { claimed.push(id); return true; }),
  releaseStripeEvent:  vi.fn(async (id) => { released.push(id); }),
  KV_AVAILABLE: false,
}));

vi.mock("stripe", () => ({
  default: vi.fn(() => ({
    webhooks: { constructEvent: () => EVENT },
  })),
}));

vi.mock("./sharepoint.js", () => ({
  uploadToSharePoint: vi.fn(async () => null), SHAREPOINT_ENABLED: false,
  isSharePointEnabled: vi.fn(() => false), uploadOrderDocs: vi.fn(async () => ({})),
  sanitiseSegment: vi.fn(s => String(s || "")), pushAuditOnce: vi.fn(),
}));
vi.mock("./email.js", () => ({
  buildOrderEmailHtml: vi.fn(() => ""), buildCustomerEmailHtml: vi.fn(() => ""),
  buildPiqPaymentEmailHtml: vi.fn(() => ""),
  createTransporter: vi.fn(() => ({ sendMail: vi.fn(async () => ({})) })),
}));
vi.mock("./pdf.js", () => ({
  generateOrderPdf: vi.fn(async () => Buffer.from("")),
  generateReceiptPdf: vi.fn(async () => Buffer.from("")),
}));

const { default: handler } = await import("../stripe-webhook/index.js");

function makeReq() {
  const req = Readable.from([Buffer.from(JSON.stringify(EVENT))]);
  req.method = "POST";
  req.headers = { "stripe-signature": "sig", "content-type": "application/json" };
  return req;
}
function makeRes() {
  const res = { _status: 0, _body: null, headers: {} };
  res.status = (c) => { res._status = c; return res; };
  res.json = (b) => { res._body = b; return res; };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.end = () => res;
  return res;
}

beforeEach(() => { claimed.length = 0; released.length = 0; });

describe("Stripe webhook event claim lifecycle", () => {
  it("releases the claim when processing fails, so Stripe's retry can work", async () => {
    lockBehaviour = () => { throw new Error("lock wait exceeded"); };
    const res = makeRes();
    await handler(makeReq(), res);

    expect(res._status).toBe(503);                 // asks Stripe to retry
    expect(claimed).toEqual(["evt_lock_timeout"]);
    expect(released).toEqual(["evt_lock_timeout"]); // ...and the retry won't be a no-op
  });

  it("keeps the claim when processing succeeds", async () => {
    lockBehaviour = (fn) => fn();
    const res = makeRes();
    await handler(makeReq(), res);

    expect(claimed).toEqual(["evt_lock_timeout"]);
    expect(released).toEqual([]); // side effects landed — the event stays consumed
  });
});
