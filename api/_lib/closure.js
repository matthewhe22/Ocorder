// Office-closure notice (e.g. Christmas / New Year shutdown).
//
// Stored on the config blob as `cfg.closureNotice`:
//   { enabled, title, message, startsAt, endsAt, icon }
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
  "Our office is closed for the holiday period, so OC certificate orders can't be placed until we reopen. Keys, fobs and remotes can still be ordered. We apologise for any inconvenience.";

// Icon shown on the popup. A fixed list of keys (the page maps each to an
// emoji) so nothing arbitrary is stored. "calendar" suits any closure.
export const CLOSURE_ICONS = Object.freeze(["calendar", "christmas", "info", "none"]);
export const DEFAULT_CLOSURE_ICON = "calendar";

// Sane bounds for closure dates — rejects typos such as year 20027.
const MIN_INSTANT = Date.UTC(2000, 0, 1);
const MAX_INSTANT = Date.UTC(2100, 0, 1);

// Strip control characters (keeping newlines/tabs in the message body). The
// text is only ever rendered as React text or placed in a JSON error string,
// so ordinary characters such as "<", ">" and "&" are kept as typed.
function cleanText(v, max, allowNewlines) {
  if (typeof v !== "string") return "";
  const re = allowNewlines ? /[\x00-\x08\x0b-\x1f\x7f]/g : /[\x00-\x1f\x7f]/g;
  return v.replace(/\r\n?/g, "\n").replace(re, "").trim().slice(0, max);
}

// Dates must carry an explicit timezone ("Z" or "+11:00"): a bare
// "2026-12-24T17:00" would otherwise be read in the server's own timezone,
// which differs between Vercel (UTC) and a local dev machine.
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
function parseInstant(v) {
  if (v === undefined || v === null || v === "") return { ok: true, value: "" };
  if (typeof v !== "string" || !INSTANT_RE.test(v)) return { ok: false };
  const t = Date.parse(v);
  if (!Number.isFinite(t) || t < MIN_INSTANT || t >= MAX_INSTANT) return { ok: false };
  return { ok: true, value: new Date(t).toISOString() };
}

// Normalise whatever is stored (possibly nothing) into the full shape.
// Stored values are re-checked here too, so a hand-edited or corrupted
// record can't produce surprising behaviour: an unreadable date is treated
// as unset (and shows blank in the admin form, where it can be fixed), and
// over-long text is cut to the limits.
export function readClosureNotice(cfg) {
  const c = (cfg && typeof cfg.closureNotice === "object" && cfg.closureNotice) || {};
  const date = (v) => { const p = parseInstant(typeof v === "string" ? v : ""); return p.ok ? p.value : ""; };
  return {
    enabled:  c.enabled === true,
    title:    cleanText(c.title,   CLOSURE_TITLE_MAX,   false),
    message:  cleanText(c.message, CLOSURE_MESSAGE_MAX, true),
    startsAt: date(c.startsAt),
    endsAt:   date(c.endsAt),
    icon:     CLOSURE_ICONS.includes(c.icon) ? c.icon : DEFAULT_CLOSURE_ICON,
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
  if (patch.icon !== undefined) {
    if (!CLOSURE_ICONS.includes(patch.icon)) return { ok: false, error: `closureNotice.icon must be one of: ${CLOSURE_ICONS.join(", ")}.` };
    next.icon = patch.icon;
  }
  for (const k of ["startsAt", "endsAt"]) {
    if (patch[k] !== undefined) {
      const p = parseInstant(patch[k]);
      if (!p.ok) return { ok: false, error: `closureNotice.${k} must be a date/time with a timezone (e.g. 2026-12-24T17:00:00+11:00), between 2000 and 2099.` };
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
    icon:    c.icon,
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
