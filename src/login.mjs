#!/usr/bin/env node
/**
 *   npm run login    sign in to Google once, in a normal browser window
 *   npm run logout   forget the login (back to guest only)
 *
 * A running server picks the change up by itself — no restart needed.
 */

import { login, logout, readCookies, writeCache, findBrowser, PROFILE_DIR } from './browser.mjs';

if (process.argv.includes('--logout')) {
  logout();
  console.log('Logged out. The server is back to guest mode.');
  process.exit(0);
}

const exe = findBrowser();
if (!exe) {
  console.error('No Chrome, Edge, Brave or Chromium found. Install one, or set GEMINI_WEB_BROWSER.');
  process.exit(1);
}

console.log('');
console.log('  Opening a normal browser window in its own profile.');
console.log('  1. Sign in to Google there (it is not automated, so Google allows it).');
console.log('  2. Wait until Gemini loads.');
console.log('  3. Close that browser window.');
console.log('');
console.log(`  Browser: ${exe}`);
console.log(`  Profile: ${PROFILE_DIR}`);
console.log('');

await login();
console.log('  Window closed. Reading the session…');

try {
  const { header, signedIn } = await readCookies();
  writeCache({ cookies: header, signedIn, savedAt: Date.now() });
  if (signedIn) {
    console.log('  ✓ Signed in. Account models (thinking) are ready. The running server picks this up by itself.');
  } else {
    console.log('  ✗ No Google login found in that window. Run `npm run login` again and sign in before closing it.');
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`  ✗ ${err.message}`);
  process.exitCode = 1;
}
