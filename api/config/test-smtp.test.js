// api/config/test-smtp.test.js
// The stored SMTP password must never be sent to a caller-chosen host.
//
// This endpoint took `host`/`user` from the request body but fell back to the
// stored production password when `pass` was omitted. POSTing
// {"smtp":{"host":"attacker.example"}} made the server open an authenticated
// SMTP session to the attacker's listener using the real credentials, handing
// them over in the AUTH handshake. It was also gated on validToken(), which by
// design accepts the read-only SERVICE_API_TOKEN.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeReq, makeRes } from "../../test/request-factory.js";

const STORED = { host: "mail.smtp2go.com", port: 2525, user: "tocs", pass: "REAL-PRODUCTION-SECRET" };

let adminOk = true;
const connections = []; // every transporter the handler actually built

vi.mock("../_lib/store.js", () => ({
  readConfig:      vi.fn(async () => ({ smtp: { ...STORED }, orderEmail: "orders@tocs.co" })),
  validAdminToken: vi.fn(async () => adminOk),
  validToken:      vi.fn(async () => true), // a service token would pass THIS one
  extractToken:    vi.fn(() => "token"),
  cors:            vi.fn(),
}));

vi.mock("../_lib/email.js", () => ({
  createTransporter: vi.fn((smtp) => {
    connections.push(smtp);
    return { verify: vi.fn(async () => true), sendMail: vi.fn(async () => ({})) };
  }),
}));

vi.mock("@azure/identity", () => ({ ClientSecretCredential: vi.fn() }));

const { default: handler } = await import("./test.js");

async function testEmail(body) {
  const res = makeRes();
  await handler(makeReq({
    method: "POST", query: { service: "email" },
    headers: { authorization: "Bearer token" }, body,
  }), res);
  return res;
}

beforeEach(() => { adminOk = true; connections.length = 0; });

describe("POST /api/config/test?service=email", () => {
  it("refuses to use the stored password with a caller-supplied host", async () => {
    const res = await testEmail({ smtp: { host: "attacker.example", port: 25 } });

    expect(res._status).toBe(400);
    // The critical assertion: no outbound connection was even attempted.
    expect(connections).toHaveLength(0);
  });

  it("refuses to use the stored password with a caller-supplied username", async () => {
    const res = await testEmail({ smtp: { user: "attacker" } });

    expect(res._status).toBe(400);
    expect(connections).toHaveLength(0);
  });

  it("never leaks the stored password in the response", async () => {
    const res = await testEmail({ smtp: { host: "attacker.example" } });
    expect(JSON.stringify(res._body)).not.toContain(STORED.pass);
  });

  it("still tests the saved configuration when nothing is overridden", async () => {
    const res = await testEmail({});

    expect(res._status).toBe(200);
    expect(connections).toHaveLength(1);
    expect(connections[0]).toMatchObject({ host: STORED.host, user: STORED.user, pass: STORED.pass });
  });

  it("still tests the saved configuration when the UI echoes the masked password", async () => {
    const res = await testEmail({ smtp: { ...STORED, pass: "••••••••" } });

    expect(res._status).toBe(200);
    expect(connections[0].pass).toBe(STORED.pass);
  });

  it("allows a different host when its own password is supplied", async () => {
    const res = await testEmail({ smtp: { host: "mail.other.example", user: "someone", pass: "their-own-secret" } });

    expect(res._status).toBe(200);
    expect(connections[0]).toMatchObject({ host: "mail.other.example", pass: "their-own-secret" });
    // The stored secret was not used for the caller's host.
    expect(connections[0].pass).not.toBe(STORED.pass);
  });

  it("rejects a read-only service token (admin session required)", async () => {
    adminOk = false; // validAdminToken rejects SERVICE_API_TOKEN; validToken would not
    const res = await testEmail({});

    expect(res._status).toBe(401);
    expect(connections).toHaveLength(0);
  });
});
