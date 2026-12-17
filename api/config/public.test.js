// api/config/public.test.js — the public config exposes the closure notice
// only while it is in force.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeReq, makeRes } from "../../test/request-factory.js";

let config = {};
vi.mock("../_lib/store.js", () => ({
  readConfig: vi.fn(async () => structuredClone(config)),
  cors:       vi.fn(),
  DEMO_MODE:  false,
}));
const { default: handler } = await import("./public.js");

async function get() {
  const res = makeRes();
  await handler(makeReq({ method: "GET" }), res);
  return res._body;
}

describe("GET /api/config/public — closureNotice", () => {
  beforeEach(() => { config = {}; });

  it("is null when no closure is configured", async () => {
    expect((await get()).closureNotice).toBeNull();
  });

  it("is null when the closure is switched off", async () => {
    config.closureNotice = { enabled: false, title: "Closed" };
    expect((await get()).closureNotice).toBeNull();
  });

  it("is null for a closure scheduled in the future", async () => {
    config.closureNotice = { enabled: true, title: "Closed", startsAt: new Date(Date.now() + 86_400_000).toISOString() };
    expect((await get()).closureNotice).toBeNull();
  });

  it("returns title, message and reopen date while active", async () => {
    const endsAt = new Date(Date.now() + 86_400_000).toISOString();
    config.closureNotice = { enabled: true, title: "Closed", message: "Back soon", endsAt, startsAt: "" };
    expect((await get()).closureNotice).toEqual({ title: "Closed", message: "Back soon", endsAt, icon: "calendar" });
  });
});
