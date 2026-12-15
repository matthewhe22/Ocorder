// api/_lib/closure.test.js — holiday office-closure notice helpers.
import { describe, it, expect } from "vitest";
import {
  isClosureActive, publicClosureNotice, mergeClosureNotice, readClosureNotice,
  closureOrderError, DEFAULT_CLOSURE_TITLE, DEFAULT_CLOSURE_MESSAGE,
} from "./closure.js";

const T0 = Date.parse("2026-12-24T00:00:00Z");
const T1 = Date.parse("2027-01-05T00:00:00Z");
const cfg = (cn) => ({ closureNotice: cn });

describe("isClosureActive", () => {
  it("is off when nothing is configured", () => {
    expect(isClosureActive({})).toBe(false);
    expect(isClosureActive(null)).toBe(false);
  });
  it("is off when disabled, even inside the window", () => {
    expect(isClosureActive(cfg({ enabled: false, startsAt: new Date(T0).toISOString() }), T0 + 1)).toBe(false);
  });
  it("is on when enabled with no dates", () => {
    expect(isClosureActive(cfg({ enabled: true }))).toBe(true);
  });
  it("only rejects enabled === true (no truthy strings)", () => {
    expect(isClosureActive(cfg({ enabled: "yes" }))).toBe(false);
  });
  it("honours the start/end window", () => {
    const c = cfg({ enabled: true, startsAt: new Date(T0).toISOString(), endsAt: new Date(T1).toISOString() });
    expect(isClosureActive(c, T0 - 1)).toBe(false);
    expect(isClosureActive(c, T0)).toBe(true);
    expect(isClosureActive(c, T1 - 1)).toBe(true);
    expect(isClosureActive(c, T1)).toBe(false);
  });
  it("supports an open-ended start or end", () => {
    expect(isClosureActive(cfg({ enabled: true, endsAt: new Date(T1).toISOString() }), T0)).toBe(true);
    expect(isClosureActive(cfg({ enabled: true, startsAt: new Date(T1).toISOString() }), T0)).toBe(false);
  });
});

describe("publicClosureNotice", () => {
  it("is null when inactive (scheduled closures don't leak early)", () => {
    const c = cfg({ enabled: true, title: "Secret", startsAt: new Date(T1).toISOString() });
    expect(publicClosureNotice(c, T0)).toBeNull();
  });
  it("falls back to default title/message when blank", () => {
    expect(publicClosureNotice(cfg({ enabled: true }))).toEqual({
      title: DEFAULT_CLOSURE_TITLE, message: DEFAULT_CLOSURE_MESSAGE, endsAt: "",
    });
  });
  it("returns only title, message and endsAt", () => {
    const n = publicClosureNotice(cfg({ enabled: true, title: "Closed", message: "Back soon", endsAt: new Date(T1).toISOString(), startsAt: "" }), T0);
    expect(n).toEqual({ title: "Closed", message: "Back soon", endsAt: new Date(T1).toISOString() });
  });
  it("closureOrderError says the order was not placed and includes title and message", () => {
    expect(closureOrderError(cfg({ enabled: true, title: "Closed", message: "Back 6 Jan" }))).toBe("Your order has not been placed. Closed: Back 6 Jan");
  });
  it("closureOrderError keeps the admin's text even if the window ends between check and message", () => {
    const c = cfg({ enabled: true, title: "Closed", message: "Back soon", endsAt: new Date(T1).toISOString() });
    expect(closureOrderError(c, T1 - 1)).toBe("Your order has not been placed. Closed: Back soon");
    expect(closureOrderError(c, T1 + 1)).toBe("Your order has not been placed. Closed: Back soon");
  });
});

describe("mergeClosureNotice", () => {
  it("merges a partial patch onto the stored value", () => {
    const r = mergeClosureNotice({ enabled: false, title: "Old", message: "Keep me" }, { enabled: true, title: "New" });
    expect(r.ok).toBe(true);
    expect(r.value).toEqual({ enabled: true, title: "New", message: "Keep me", startsAt: "", endsAt: "" });
  });
  it("normalises dates to ISO and allows clearing them", () => {
    const r = mergeClosureNotice({ startsAt: "2026-12-24T00:00:00.000Z" }, { startsAt: "", endsAt: "2027-01-05T09:00:00+11:00" });
    expect(r.ok).toBe(true);
    expect(r.value.startsAt).toBe("");
    expect(r.value.endsAt).toBe("2027-01-04T22:00:00.000Z");
  });
  it("strips control characters but keeps message newlines and ordinary characters", () => {
    const r = mergeClosureNotice({}, { title: "Clo\r\nsed <b>", message: "Line 1\r\nLine 2 Fees < $100 & > $50\x07" });
    expect(r.value.title).toBe("Closed <b>");
    expect(r.value.message).toBe("Line 1\nLine 2 Fees < $100 & > $50");
  });
  it.each([
    [{ enabled: "true" }, /enabled/],
    [{ title: 5 }, /title/],
    [{ message: "x".repeat(2001) }, /2000/],
    [{ title: "x".repeat(121) }, /120/],
    [{ startsAt: "not a date" }, /startsAt/],
    [{ startsAt: "2027-01-05T00:00:00Z", endsAt: "2026-12-24T00:00:00Z" }, /after/],
    [null, /object/],
    [[], /object/],
  ])("rejects %j", (patch, re) => {
    const r = mergeClosureNotice({}, patch);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(re);
  });
  it("readClosureNotice tolerates garbage in storage", () => {
    expect(readClosureNotice({ closureNotice: "junk" })).toEqual({ enabled: false, title: "", message: "", startsAt: "", endsAt: "" });
  });
});
