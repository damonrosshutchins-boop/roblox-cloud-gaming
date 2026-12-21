/**
 * PIN ban policy shared by the site shell (main.js), the embedded player mirror
 * (site/public/mw/js/ui/PlayerJoinView.js) and its reconnecting page
 * (site/public/mw/retry.html). The mirror script copies this file to
 * site/public/mw/pin-ban.js, so all three read the same key, cookie and record.
 *
 * GitHub Pages is static, so the ban lives in this browser (localStorage plus a
 * cookie) and is enforced by the page. Clearing site data or using another
 * browser removes it. See README.md.
 */
export const BAN_KEY = 'cloudplay_ban_v1';
export const BAN_COOKIE = 'cloudplay_ban';
export const FAIL_KEY = 'cloudplay_pin_failures_v1';
export const BAN_LIMIT = 3;
export const BAN_EVENT = 'cloudplay-banned';

let memFailures = 0;
let memBanned = false;

export function hasBanCookie() {
  return document.cookie.split(';').some((part) => part.trim() === `${BAN_COOKIE}=1`);
}

export function isBanned() {
  if (memBanned) return true;
  try {
    const raw = JSON.parse(localStorage.getItem(BAN_KEY) || 'null');
    if (raw && raw.v === 1 && raw.banned === true) return true;
  } catch {
    // Storage can be blocked; the cookie below still carries the ban.
  }
  return hasBanCookie();
}

export function failures() {
  try {
    const raw = JSON.parse(localStorage.getItem(FAIL_KEY) || 'null');
    if (raw && raw.v === 1 && Number.isInteger(raw.count) && raw.count > 0) return raw.count;
  } catch {
    // Fall through to the in-memory count.
  }
  return memFailures;
}

export function saveFailures(count) {
  memFailures = count;
  try {
    if (count > 0) localStorage.setItem(FAIL_KEY, JSON.stringify({ v: 1, count }));
    else localStorage.removeItem(FAIL_KEY);
  } catch {
    // Storage blocked: the count lasts for this page only.
  }
}

export function ban(reason = 'pin') {
  memBanned = true;
  try {
    localStorage.setItem(BAN_KEY, JSON.stringify({ v: 1, banned: true, reason, at: Date.now() }));
  } catch {
    // The cookie and memory still block this page.
  }
  try {
    document.cookie = `${BAN_COOKIE}=1; Max-Age=31536000; Path=/; SameSite=Strict`;
  } catch {
    // Cookies blocked too: this page stays banned until it is closed.
  }
  saveFailures(0);
  try {
    if (window.parent && window.parent !== window) window.parent.postMessage({ type: BAN_EVENT }, location.origin);
  } catch {
    // No parent window to tell.
  }
}

/** Count a wrong PIN. Returns the tries left; 0 means this browser is now banned. */
export function recordWrongPin() {
  const count = failures() + 1;
  if (count >= BAN_LIMIT) {
    ban();
    return 0;
  }
  saveFailures(count);
  return BAN_LIMIT - count;
}

/** Only the host saying the PIN is wrong counts; network errors and locks do not. */
export function isWrongPin(error) {
  const body = error && error.responseBody;
  return !!(body && (body.error === 'invalid_pin' || body.error === 'wrong_pin'));
}
