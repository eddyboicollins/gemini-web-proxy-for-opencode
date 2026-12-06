/**
 * Signed-in Google session: kept alive as long as possible, with no cookie pasting.
 *
 * Source of truth is the dedicated browser profile (see browser.mjs). Cookies
 * read from it are cached on disk so a restart is instant. To stay logged in:
 *   - every REFRESH_MS, a headless visit to gemini.google.com in that profile
 *     rotates the session cookies exactly like a real browser visit would
 *   - when Gemini rejects the account, one immediate refresh is tried
 *   - if the profile is really signed out, account models fall back to guest
 *     and /health says "run npm run login"
 */

import fs from 'node:fs';
import { readCookies, readCache, writeCache, hasProfile, findBrowser, CACHE_FILE } from './browser.mjs';

const REFRESH_MS = Number(process.env.GEMINI_WEB_ACCOUNT_REFRESH_MS || 30 * 60_000);
const MIN_REFRESH_GAP_MS = 60_000;

const state = {
  cookies: '',
  savedAt: 0,
  status: 'guest', // guest | signed-in | expired
  lastRefresh: 0,
  lastError: null,
  refreshing: null,
  listeners: new Set(),
};

function load() {
  const cache = readCache();
  if (cache?.cookies && cache.signedIn) {
    state.cookies = cache.cookies;
    state.savedAt = cache.savedAt || 0;
    state.status = 'signed-in';
  } else if (cache && !cache.signedIn && hasProfile()) {
    state.status = 'expired';
  }
}
load();

export function accountCookies() {
  return state.status === 'signed-in' ? state.cookies : '';
}

export function isSignedIn() {
  return state.status === 'signed-in';
}

export function accountInfo() {
  return {
    account: state.status,
    accountRefreshedAgoS: state.lastRefresh ? Math.round((Date.now() - state.lastRefresh) / 1000) : null,
    accountError: state.lastError,
    ...(state.status !== 'signed-in' && hasProfile() ? { hint: 'Login expired — run: npm run login' } : {}),
    ...(state.status === 'guest' && !hasProfile() ? { hint: 'Guest only. For thinking models run: npm run login' } : {}),
  };
}

/** Called when cookies change, so the client can drop its cached account session. */
export function onAccountChange(fn) {
  state.listeners.add(fn);
}

function changed() {
  for (const fn of state.listeners) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

/** Re-read fresh cookies from the profile (headless). Concurrent calls share one run. */
export function refreshAccount(reason = 'scheduled') {
  if (state.refreshing) return state.refreshing;
  if (!hasProfile() || !findBrowser()) return Promise.resolve(false);
  if (Date.now() - state.lastRefresh < MIN_REFRESH_GAP_MS && reason !== 'login') {
    return Promise.resolve(isSignedIn());
  }
  state.refreshing = (async () => {
    try {
      const { header, signedIn } = await readCookies();
      state.lastRefresh = Date.now();
      state.lastError = null;
      if (signedIn) {
        state.cookies = header;
        state.savedAt = Date.now();
        state.status = 'signed-in';
      } else {
        state.cookies = '';
        state.status = 'expired';
      }
      writeCache({ cookies: state.cookies, signedIn, savedAt: Date.now() });
      changed();
      return signedIn;
    } catch (err) {
      state.lastError = err.message;
      return isSignedIn();
    } finally {
      state.refreshing = null;
    }
  })();
  return state.refreshing;
}

let timer = null;
/** Keep the login alive in the background and pick up a new `npm run login`. */
export function startAccountKeeper(log = () => {}) {
  if (timer) return;
  if (hasProfile()) {
    refreshAccount('startup').then((ok) =>
      log(ok ? 'account: signed in (session refreshed)' : `account: ${state.status}${state.lastError ? ' — ' + state.lastError : ''}`),
    );
  }
  timer = setInterval(() => {
    if (hasProfile()) refreshAccount('scheduled');
  }, REFRESH_MS);
  timer.unref?.();
  // `npm run login` in another window writes the cache: reload it live.
  fs.watchFile(CACHE_FILE, { interval: 2000 }, () => {
    const before = state.cookies;
    load();
    if (!readCache()) {
      state.cookies = '';
      state.status = 'guest';
    }
    if (state.cookies !== before) {
      log(`account: ${state.status} (login file changed)`);
      changed();
    }
  });
}
