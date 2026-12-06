/**
 * Google login through the user's own Chrome / Edge — never automated.
 *
 * Google blocks sign-in from automated or headless browsers ("This browser or
 * app may not be secure"). So:
 *
 *   1. login(): opens the real installed browser, visible, in a dedicated
 *      profile, with NO automation flags and NO debugging port. To Google this
 *      is an ordinary browser window. The user signs in and closes it.
 *   2. readCookies(): later, reopens the same profile headless with a DevTools
 *      port, visits gemini.google.com (which rotates the session cookies the
 *      same way a real visit does) and reads the fresh cookies. The sign-in
 *      page is never touched while automated.
 *
 * The profile lives in ~/.gemini-web-proxy/browser-profile and is the source
 * of truth for the login; the cookies read from it are cached next to it.
 */

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME_DIR = process.env.GEMINI_WEB_HOME || path.join(os.homedir(), '.gemini-web-proxy');
export const PROFILE_DIR = path.join(HOME_DIR, 'browser-profile');
export const CACHE_FILE = path.join(HOME_DIR, 'account.json');

const LOGIN_URL =
  'https://accounts.google.com/ServiceLogin?continue=' + encodeURIComponent('https://gemini.google.com/app');
const VISIT_URL = 'https://gemini.google.com/app';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

let busy = false; // the profile can only be open in one browser at a time

/** Path to an installed Chrome / Edge / Chromium, or null. */
export function findBrowser() {
  if (process.env.GEMINI_WEB_BROWSER) return process.env.GEMINI_WEB_BROWSER;
  const env = process.env;
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
          path.join(env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
          path.join(env.ProgramFiles || 'C:\\Program Files', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
            '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          ]
        : [];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  if (process.platform !== 'win32') {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser']) {
      try {
        const p = execFileSync('which', [name], { encoding: 'utf8' }).trim();
        if (p) return p;
      } catch {
        /* not installed */
      }
    }
  }
  return null;
}

function requireBrowser() {
  const exe = findBrowser();
  if (!exe) {
    throw new Error('No Chrome, Edge, Brave or Chromium found. Install one, or set GEMINI_WEB_BROWSER to its path.');
  }
  return exe;
}

/** Opens a normal, visible browser window for sign-in. Resolves when it is closed. */
export function login() {
  if (busy) return Promise.reject(new Error('The login browser profile is already in use.'));
  const exe = requireBrowser();
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  busy = true;
  return new Promise((resolve, reject) => {
    const child = spawn(
      exe,
      [`--user-data-dir=${PROFILE_DIR}`, '--no-first-run', '--no-default-browser-check', '--new-window', LOGIN_URL],
      { stdio: 'ignore' },
    );
    child.on('error', (err) => {
      busy = false;
      reject(err);
    });
    child.on('exit', () => {
      busy = false;
      resolve();
    });
  });
}

export function hasProfile() {
  return fs.existsSync(path.join(PROFILE_DIR, 'Local State'));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Reopens the profile headless, visits Gemini so the session cookies rotate,
 * and returns every Google cookie as a Cookie header string.
 */
export async function readCookies({ visitMs = 6000, timeoutMs = 45_000 } = {}) {
  if (typeof WebSocket === 'undefined') throw new Error('Login needs Node 22 or newer.');
  if (!hasProfile()) throw new Error('Not logged in yet. Run: npm run login');
  if (busy) throw new Error('The login browser profile is in use (is the login window still open?).');
  const exe = requireBrowser();
  busy = true;

  const child = spawn(
    exe,
    [
      '--headless=new',
      `--user-data-dir=${PROFILE_DIR}`,
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--mute-audio',
      `--user-agent=${UA}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );

  const killTimer = setTimeout(() => child.kill(), timeoutMs);
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let err = '';
      const onData = (d) => {
        err += d.toString();
        const m = err.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) {
          child.stderr.off('data', onData);
          resolve(m[1]);
        }
      };
      child.stderr.on('data', onData);
      child.on('error', reject);
      child.on('exit', (code) => reject(new Error(`Browser exited early (code ${code}). Is the login window still open?`)));
    });

    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error('Could not connect to the headless browser.'));
    });
    let nextId = 1;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    };
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });

    if (visitMs > 0) {
      await send('Target.createTarget', { url: VISIT_URL });
      await sleep(visitMs);
    }
    const { cookies } = await send('Storage.getCookies');
    await send('Browser.close').catch(() => {});
    ws.close();

    const google = (cookies || []).filter(
      (c) => c.domain === '.google.com' || c.domain === 'google.com' || c.domain.endsWith('gemini.google.com'),
    );
    const header = google.map((c) => `${c.name}=${c.value}`).join('; ');
    const signedIn = google.some((c) => c.name === '__Secure-1PSID');
    return { header, signedIn };
  } finally {
    clearTimeout(killTimer);
    // Give Chrome a moment to flush the profile, then make sure it is gone.
    await Promise.race([new Promise((r) => child.once('exit', r)), sleep(5000)]);
    if (child.exitCode === null) child.kill();
    busy = false;
  }
}

export function readCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

export function writeCache(data) {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(data), { mode: 0o600 });
}

/** Forget the login: deletes the dedicated profile and the cached cookies. */
export function logout() {
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
  fs.rmSync(CACHE_FILE, { force: true });
}
