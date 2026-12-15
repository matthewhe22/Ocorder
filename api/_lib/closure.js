// Office-closure notice (e.g. Christmas / New Year shutdown).
//
// Stored on the config blob as `cfg.closureNotice`:
//   { enabled, title, message, startsAt, endsAt }
// startsAt / endsAt are optional ISO-8601 instants. When either is set the
// notice is only "active" inside that window, so an admin can schedule the
// closure in advance and have it switch itself off afterwards.
//
// While active, the public portal shows a popup + banner and POST /api/orders
// refuses OC-certificate orders. Keys/fob orders are unaffected.
//
// Kept in its own module (rather than constants.js) because several order
// tests mock constants.js wholesale; a missing export there would break them.

export const CLOSURE_TITLE_MAX   = 120;
export const CLOSURE_MESSAGE_MAX = 2000;

export const DEFAULT_CLOSURE_TITLE   = "Holiday Office Closure";
export const DEFAULT_CLOSURE_MESSAGE =
  "Our office is closed for the holiday period. OC certificate orders cannot be placed until we reopen. We apologise for any inconvenience.";

// Strip control characters (keeping newlines/tabs in the message body). The
// text is only ever rendered as React text or placed in a JSON error string,
// so ordinary characters such as "<", ">" and "&" are kept as typed.
function cleanText(v, max, allowNewlines) {
  if (typeof v !== "string") return "";
  const re = allowNewlines ? /[\x00-\x08\x0b-\x1f\x7f]/g : /[\x00-\x1f\x7f]/g;
  return v.replace(/\r\n?/g, "\n").replace(re, "").trim().slice(0, max);
}

function parseInstant(v) {
  if (v === undefined || v === null || v === "") return { ok: true, value: "" };
  if (typeof v !== "string") return { ok: false };
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return { ok: false };
  return { ok: true, value: new Date(t).toISOString() };
}

// Normalise whatever is stored (possibly nothing) into the full shape.
export function readClosureNotice(cfg) {
  const c = (cfg && typeof cfg.closureNotice === "object" && cfg.closureNotice) || {};
  return {
    enabled:  c.enabled === true,
    title:    typeof c.title   === "string" ? c.title   : "",
    message:  typeof c.message === "string" ? c.message : "",
    startsAt: typeof c.startsAt === "string" ? c.startsAt : "",
    endsAt:   typeof c.endsAt   === "string" ? c.endsAt   : "",
  };
}

// Validate an admin-submitted closureNotice patch and merge it onto the
// current value. Returns { ok, value } or { ok: false, error }.
export function mergeClosureNotice(current, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "closureNotice must be an object." };
  }
  const next = { ...readClosureNotice({ closureNotice: current }) };
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") return { ok: false, error: "closureNotice.enabled must be true or false." };
    next.enabled = patch.enabled;
  }
  if (patch.title !== undefined) {
    if (typeof patch.title !== "string") return { ok: false, error: "closureNotice.title must be text." };
    if (patch.title.length > CLOSURE_TITLE_MAX) return { ok: false, error: `Closure title must be ${CLOSURE_TITLE_MAX} characters or fewer.` };
    next.title = cleanText(patch.title, CLOSURE_TITLE_MAX, false);
  }
  if (patch.message !== undefined) {
    if (typeof patch.message !== "string") return { ok: false, error: "closureNotice.message must be text." };
    if (patch.message.length > CLOSURE_MESSAGE_MAX) return { ok: false, error: `Closure message must be ${CLOSURE_MESSAGE_MAX} characters or fewer.` };
    next.message = cleanText(patch.message, CLOSURE_MESSAGE_MAX, true);
  }
  for (const k of ["startsAt", "endsAt"]) {
    if (patch[k] !== undefined) {
      const p = parseInstant(patch[k]);
      if (!p.ok) return { ok: false, error: `closureNotice.${k} must be a valid date/time.` };
      next[k] = p.value;
    }
  }
  if (next.startsAt && next.endsAt && Date.parse(next.endsAt) <= Date.parse(next.startsAt)) {
    return { ok: false, error: "Closure end date must be after the start date." };
  }
  return { ok: true, value: next };
}

// Is the closure in force at `now`? Decided server-side so a visitor's clock
// can't affect it.
export function isClosureActive(cfg, now = Date.now()) {
  const c = readClosureNotice(cfg);
  if (!c.enabled) return false;
  if (c.startsAt && now < Date.parse(c.startsAt)) return false;
  if (c.endsAt && now >= Date.parse(c.endsAt)) return false;
  return true;
}

// What the public site needs. Null when the closure isn't active, so nothing
// about a scheduled-but-future closure leaks before it starts.
export function publicClosureNotice(cfg, now = Date.now()) {
  if (!isClosureActive(cfg, now)) return null;
  const c = readClosureNotice(cfg);
  return {
    title:   c.title   || DEFAULT_CLOSURE_TITLE,
    message: c.message || DEFAULT_CLOSURE_MESSAGE,
    endsAt:  c.endsAt  || "",
  };
}

// The error customers see if they try to place an OC order during closure.
// `now` is passed through so the text matches the isClosureActive() decision
// even if the window boundary passes between the two calls.
export function closureOrderError(cfg, now = Date.now()) {
  const n = publicClosureNotice(cfg, now);
  const c = readClosureNotice(cfg);
  const title   = n?.title   || c.title   || DEFAULT_CLOSURE_TITLE;
  const message = n?.message || c.message || DEFAULT_CLOSURE_MESSAGE;
  return `Your order has not been placed. ${title}: ${message}`;
}
