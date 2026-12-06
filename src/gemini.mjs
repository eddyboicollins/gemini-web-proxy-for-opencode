/**
 * Gemini web client — StreamGenerate without a browser, guest mode only.
 *
 * Sends the same StreamGenerate request the gemini.google.com web app sends,
 * signed out. The tokens a call needs (build label, session id) come from the
 * public app page; no account, no cookies file, no API key — ever.
 *
 * Built to survive the anonymous endpoint:
 *   - one keep-alive TLS connection pool (no handshake per turn)
 *   - the guest session is fetched at startup and a spare is prefetched in the
 *     background, so a request never waits on the app page
 *   - sessions rotate after N turns, after a slow turn, and on 429 / bot-check /
 *     empty replies (a fresh guest session is what resets Google's throttling)
 *   - automatic retries with backoff, as long as nothing was streamed yet
 *
 * Uses node:https rather than fetch: Google sends ~40 Set-Cookie headers, and
 * undici's 16 KB header cap rejects the response ("Headers Overflow Error").
 *
 * Undocumented Google wire format — it can break if Google changes its frontend.
 */

import https from 'node:https';

const APP_URL = 'https://gemini.google.com/app';
const STREAM_URL =
  'https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate';

const num = (name, def) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== '' && process.env[name] != null ? v : def;
};

export const STREAM_TIMEOUT_MS = num('GEMINI_WEB_STREAM_TIMEOUT_MS', 600_000);
export const STALL_TIMEOUT_MS = num('GEMINI_WEB_STALL_TIMEOUT_MS', 180_000);
// The StreamGenerate API takes 140k+ chars in one turn (measured); the old 26k
// limit was the web paste box. 120k keeps a coding-agent prompt to one turn.
const CHUNK_LIMIT = num('GEMINI_WEB_CHUNK_LIMIT', 120_000);
const SESSION_TTL_MS = num('GEMINI_WEB_SESSION_TTL_MS', 20 * 60_000);
const ROTATE_TURNS = num('GEMINI_WEB_ROTATE_TURNS', 12);
const SLOW_TURN_MS = num('GEMINI_WEB_SLOW_TURN_MS', 30_000);
const RETRIES = num('GEMINI_WEB_RETRIES', 3);
const SESSION_TIMEOUT_MS = 30_000;
const TURN_GAP_MS = [num('GEMINI_WEB_TURN_GAP_MIN_MS', 300), num('GEMINI_WEB_TURN_GAP_MAX_MS', 900)];
const MAX_HEADER_BYTES = 512 * 1024;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

/**
 * Model picker. Guest Gemini answers with its default model unless the web
 * app's model header says otherwise. Measured signed out (Dec 2026):
 *   default → "4 Hydrogen" (best answers)   lite → "3.5 Flash-Lite" (~1 s faster, weaker)
 * A raw 16-hex model id from the web app also works.
 */
const MODEL_IDS = { lite: 'fbb127bbb056c959', 'flash-lite': 'fbb127bbb056c959' };
export function modelHeader(mode) {
  const m = String(mode || 'default').toLowerCase();
  const id = MODEL_IDS[m] || (/^[0-9a-f]{16}$/.test(m) ? m : null);
  return id ? JSON.stringify([1, null, null, null, id, null, null, 0, [4]]) : null;
}
const DEFAULT_MODEL = process.env.GEMINI_WEB_MODEL || 'default';

const BLOCK_PHRASES = [
  'unusual traffic',
  "verify you're human",
  'verify you are human',
  'our systems have detected unusual',
  'automated queries',
];

// ── HTTP plumbing ─────────────────────────────────────────────────────────

const agent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 4, maxFreeSockets: 2 });

function abortError() {
  const err = new Error('Cancelled');
  err.name = 'AbortError';
  return err;
}

/** Resolves with the response stream; rejects on transport errors. */
function request(urlString, { method = 'GET', headers = {}, body, signal, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlString);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method,
        headers,
        agent,
        maxHeaderSize: MAX_HEADER_BYTES,
      },
      (res) => resolve(res),
    );

    const onAbort = () => req.destroy(abortError());
    if (signal) {
      if (signal.aborted) return reject(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => signal.removeEventListener('abort', onAbort));
    }
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('Timed out.')));

    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function readAll(res) {
  let text = '';
  res.setEncoding('utf8');
  for await (const chunk of res) text += chunk;
  return text;
}

// ── payload scanning (fallback extractors) ────────────────────────────────

function* findStringLiterals(text) {
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '"') {
      i++;
      continue;
    }
    const start = i + 1;
    let j = start;
    let escaped = false;
    while (j < text.length) {
      const c = text[j];
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') break;
      j++;
    }
    if (j >= text.length) break;
    yield text.slice(start, j);
    i = j + 1;
  }
}

const CODE_SIGNAL_RE =
  /```(react|tsx|jsx|javascript|js|ts)|import\s+React|function App\s*\(|export default function|export\s+default\s+\w+/;

function walkLiterals(text, onDecoded) {
  function walk(str, depth) {
    if (depth > 30) return;
    for (const literal of findStringLiterals(str)) {
      if (literal.length < 50) continue;
      let decoded;
      try {
        decoded = JSON.parse('"' + literal + '"');
      } catch {
        continue;
      }
      onDecoded(decoded, depth);
      const trimmed = decoded.trim();
      if ((trimmed.startsWith('[') || trimmed.startsWith('{')) && decoded.length > 100) {
        walk(decoded, depth + 1);
      }
    }
  }
  walk(text, 0);
}

function findBestCodeCandidate(text) {
  let best = null;
  walkLiterals(text, (decoded, depth) => {
    if (depth >= 1 && decoded.length > 200 && CODE_SIGNAL_RE.test(decoded)) {
      if (!best || decoded.length > best.length) best = decoded;
    }
  });
  return best;
}

function findBestTextCandidate(text) {
  let best = null;
  walkLiterals(text, (decoded, depth) => {
    if (depth < 1 || decoded.length < 80) return;
    if (CODE_SIGNAL_RE.test(decoded)) return;
    const trimmed = decoded.trim();
    if (!/[ \n]/.test(trimmed)) return;
    if (!best || decoded.length > best.length) best = decoded;
  });
  return best;
}

function stripCodeFence(text) {
  return text.replace(/^```(react|tsx|jsx|javascript|js|ts|json)?\n/, '').replace(/\n```\s*$/, '');
}

function detectBlock(text) {
  const lower = text.toLowerCase();
  return BLOCK_PHRASES.find((x) => lower.includes(x)) || null;
}

function mergeCookies(...sources) {
  const jar = new Map();
  for (const source of sources) {
    for (const pair of String(source || '').split(';')) {
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

const setCookies = (res) => (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).filter(Boolean).join('; ');

// ── reasoning: what Gemini does under the hood ────────────────────────────

// Gemini runs Python server-side and inlines it in the reply as
// ```python?code_reference … ``` and ```text?code_stdout … ``` blocks. Those are
// its working, not the answer: move them to the reasoning stream.
const WORK_BLOCK_RE = /\n*```[\w-]*\?code_[\w&=]*[^\n]*\n[\s\S]*?(?:```|$)/g;

function splitWork(text) {
  const work = [];
  const answer = text.replace(WORK_BLOCK_RE, (block) => {
    work.push(block.trim());
    return '\n\n';
  });
  return { answer: answer.replace(/^\s+/, '').replace(/\n{3,}/g, '\n\n'), work };
}

/** Thought text (candidate[37][0][0]) plus tool-step labels (candidate[37][1]). */
function readThoughts(candidate) {
  const slot = candidate?.[37];
  if (!Array.isArray(slot)) return '';
  const parts = [];
  const thought = slot[0]?.[0];
  if (typeof thought === 'string' && thought.trim()) parts.push(thought.trim());
  for (const step of Array.isArray(slot[1]) ? slot[1] : []) {
    if (!Array.isArray(step)) continue;
    const label = typeof step[1] === 'string' ? step[1] : '';
    const code = Array.isArray(step[8]) && typeof step[8][0] === 'string' ? step[8][0] : '';
    if (code) parts.push(`${label || 'Running code'}:\n\`\`\`${step[8][1] || ''}\n${code}\n\`\`\``);
    else if (label) parts.push(label);
  }
  return parts.join('\n\n');
}

// ── prompt chunking ───────────────────────────────────────────────────────

export function splitPrompt(prompt, limit = CHUNK_LIMIT) {
  if (prompt.length <= limit) return [prompt];
  const chunks = [];
  let cur = '';
  const push = () => {
    if (cur) chunks.push(cur);
    cur = '';
  };
  for (const line of prompt.split('\n')) {
    if (line.length > limit) {
      push();
      for (let i = 0; i < line.length; i += limit) chunks.push(line.slice(i, i + limit));
      continue;
    }
    if ((cur ? cur.length + 1 : 0) + line.length > limit) push();
    cur = cur ? cur + '\n' + line : line;
  }
  push();
  return chunks.filter(Boolean);
}

const holdSuffix = (i, n) =>
  `\n\n[Note: this request continues in part ${i + 1} of ${n} — reply with exactly "OK" and nothing else.]`;
const GO_SUFFIX = '\n\n[Note: this is the final part. Now fulfill the complete request above.]';

// ── guest sessions: prewarmed, rotated, never signed in ───────────────────

let session = null;
let spare = null; // Promise<session> being prefetched
let queue = Promise.resolve();
let lastTurnAt = 0;
const stats = { turns: 0, retries: 0, rotations: 0, lastTurnMs: 0, lastError: null };

export class HttpStatusError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
  }
}

export function hasSession() {
  return !!session;
}

export function sessionInfo() {
  return {
    session: !!session,
    sessionTurns: session?.turns || 0,
    sessionAgeS: session ? Math.round((Date.now() - session.at) / 1000) : 0,
    spareReady: !!spare,
    model: DEFAULT_MODEL,
    ...stats,
  };
}

export function forgetSession() {
  session = null;
  spare = null;
}

async function fetchSession(signal) {
  try {
    const res = await request(`${APP_URL}?hl=en`, {
      signal,
      timeoutMs: SESSION_TIMEOUT_MS,
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    const html = await readAll(res);
    if (res.statusCode === 429) {
      throw new HttpStatusError('Gemini rate-limited this IP (HTTP 429).', 429);
    }
    if (res.statusCode !== 200) throw new HttpStatusError(`Could not open Gemini (HTTP ${res.statusCode}).`, res.statusCode);
    const block = detectBlock(html);
    if (block) throw new HttpStatusError(`Google served a bot-challenge page (matched "${block}").`, 429);
    const bl = html.match(/"cfb2h":"([^"]+)"/)?.[1];
    if (!bl) throw new Error('Gemini page did not load as expected. Google may have changed its frontend.');
    return {
      at: Date.now(),
      turns: 0,
      bl,
      sid: html.match(/"FdrFJe":"([^"]+)"/)?.[1] || '',
      cookies: setCookies(res),
      retire: false,
    };
  } catch (err) {
    if (signal?.aborted || err.name === 'AbortError') throw abortError();
    if (/Timed out/.test(err.message)) throw new Error('Timed out opening the Gemini page.');
    throw err;
  }
}

const usable = (s) => s && !s.retire && s.turns < ROTATE_TURNS && Date.now() - s.at < SESSION_TTL_MS;

/** Fetch the next guest session in the background so rotation costs nothing. */
function prefetchSpare() {
  if (spare) return;
  const p = fetchSession().catch(() => null);
  spare = p;
  p.then((s) => {
    if (!s && spare === p) spare = null;
  });
}

async function getSession(signal) {
  if (usable(session)) return session;
  if (session) stats.rotations++;
  session = null;
  if (spare) {
    const s = await spare;
    spare = null;
    if (s && Date.now() - s.at < SESSION_TTL_MS) session = s;
  }
  if (!session) session = await fetchSession(signal);
  return session;
}

/** Prewarm: open the TLS connection and fetch the first guest session now. */
export function warmup() {
  return getSession()
    .then((s) => {
      prefetchSpare();
      return s;
    })
    .catch((err) => {
      stats.lastError = err.message;
      throw err;
    });
}

function retireSession(s) {
  if (s) s.retire = true;
  if (session === s) session = null;
  prefetchSpare();
}

// ── one turn ──────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sleepAbortable(ms, signal) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (signal?.aborted) throw abortError();
    await sleep(Math.min(250, until - Date.now()));
  }
}

/**
 * One turn. `onText(answerSoFar)` fires as the answer grows; `onThought(soFar)`
 * fires as Gemini's under-the-hood work (code runs, thought text) grows.
 */
async function turn(prompt, ids, s, { onText, onThought, signal, model } = {}) {
  const inner = [
    [prompt, 0, null, null, null, null, 0],
    ['en'],
    [ids[0], ids[1], ids[2], null, null, null, null, null, null, ''],
    '',
    '',
  ];
  const form = new URLSearchParams({ 'f.req': JSON.stringify([null, JSON.stringify(inner)]) });
  const url =
    STREAM_URL +
    '?' +
    new URLSearchParams({
      bl: s.bl,
      'f.sid': s.sid,
      hl: 'en',
      _reqid: String(100000 + Math.floor(Math.random() * 900000)),
      rt: 'c',
    });
  const mh = modelHeader(model || DEFAULT_MODEL);

  const ac = new AbortController();
  const onOuterAbort = () => ac.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });

  let idleTimer = null;
  let stalled = false;
  const bumpIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      stalled = true;
      ac.abort();
    }, STALL_TIMEOUT_MS);
  };
  const hardTimer = setTimeout(() => {
    stalled = true;
    ac.abort();
  }, STREAM_TIMEOUT_MS);

  let buf = '';
  let raw = '';
  let reply = '';
  let answer = '';
  let thoughts = '';
  let newIds = ids;
  let streamed = false;

  const onFrame = (line) => {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    for (const entry of Array.isArray(frame) ? frame : []) {
      if (!Array.isArray(entry) || entry[0] !== 'wrb.fr' || typeof entry[2] !== 'string') continue;
      let payload;
      try {
        payload = JSON.parse(entry[2]);
      } catch {
        continue;
      }
      if (payload?.[1]?.[0]) {
        newIds = [payload[1][0], payload[1][1] || '', payload?.[4]?.[0]?.[0] || newIds[2]];
      }
      const candidate = payload?.[4]?.[0];
      if (!candidate) continue;

      const text = candidate?.[1]?.[0];
      if (typeof text === 'string' && text.length > reply.length) reply = text;
      const { answer: clean, work } = splitWork(reply);
      const thinking = [readThoughts(candidate), ...work].filter(Boolean).join('\n\n');

      if (thinking.length > thoughts.length) {
        thoughts = thinking;
        streamed = true;
        try {
          onThought?.(thoughts);
        } catch {
          /* consumer failed — ignore */
        }
      }
      if (clean.length > answer.length) {
        answer = clean;
        streamed = true;
        try {
          onText?.(answer);
        } catch {
          /* consumer failed — ignore */
        }
      }
    }
  };

  try {
    bumpIdle();
    const res = await request(url, {
      method: 'POST',
      signal: ac.signal,
      body: form.toString(),
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Origin: 'https://gemini.google.com',
        Referer: 'https://gemini.google.com/',
        'Accept-Language': 'en-US,en;q=0.9',
        'X-Same-Domain': '1',
        ...(mh ? { 'x-goog-ext-525001261-jspb': mh } : {}),
        ...(s.cookies ? { Cookie: s.cookies } : {}),
      },
    });

    const fresh = setCookies(res);
    if (fresh) s.cookies = mergeCookies(s.cookies, fresh);

    if (res.statusCode !== 200) {
      const body = await readAll(res).catch(() => '');
      const block = detectBlock(body);
      if (block) throw new HttpStatusError(`Google served a bot-challenge (matched "${block}").`, 429);
      throw new HttpStatusError(`Gemini request failed (HTTP ${res.statusCode}).`, res.statusCode);
    }

    res.setEncoding('utf8');
    for await (const chunk of res) {
      bumpIdle();
      raw += chunk;
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.startsWith('[')) onFrame(line);
      }
    }
    if (buf.startsWith('[')) onFrame(buf);
  } catch (err) {
    err.streamed = streamed;
    if (signal?.aborted) throw abortError();
    if (stalled) {
      const e = new Error(`Gemini stopped responding (no output for ${Math.round(STALL_TIMEOUT_MS / 1000)}s).`);
      e.streamed = streamed;
      e.retryable = true;
      throw e;
    }
    if (err instanceof HttpStatusError) throw err;
    const e = new Error(`Could not reach Gemini: ${err.message}`);
    e.streamed = streamed;
    e.retryable = true;
    throw e;
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(hardTimer);
    signal?.removeEventListener('abort', onOuterAbort);
  }

  // Never strip fences off the real answer: the closing ``` of a trailing
  // tool_call block would go with it and that call would never parse.
  let result = answer.trim();
  if (!result && !reply.trim()) {
    const code = findBestCodeCandidate(raw);
    if (code) result = stripCodeFence(code);
    else {
      const fallback = findBestTextCandidate(raw);
      if (fallback) result = stripCodeFence(splitWork(fallback).answer).trim();
    }
  }

  if (!result) {
    const block = detectBlock(raw);
    const e = block
      ? new HttpStatusError(`Google served a bot-challenge (matched "${block}").`, 429)
      : new Error('Gemini returned no answer (empty reply).');
    e.streamed = streamed;
    e.retryable = true;
    throw e;
  }

  return { result, thoughts, ids: newIds };
}

async function pauseBetweenTurns(signal) {
  if (!lastTurnAt) return;
  const until = lastTurnAt + TURN_GAP_MS[0] + Math.random() * (TURN_GAP_MS[1] - TURN_GAP_MS[0]);
  if (until > Date.now()) await sleepAbortable(until - Date.now(), signal);
}

function retryDelay(err, attempt) {
  const throttled = err instanceof HttpStatusError && err.status === 429;
  const base = throttled ? [3000, 8000, 20000, 40000] : [400, 1500, 4000, 8000];
  const ms = base[Math.min(attempt, base.length - 1)];
  return ms + Math.random() * ms * 0.3;
}

function isRetryable(err) {
  if (err.name === 'AbortError') return false;
  if (err.streamed) return false; // never duplicate text the client already has
  if (err instanceof HttpStatusError) return true; // 429, 5xx, expired session (400/401/403)
  return !!err.retryable;
}

/** One turn with retries; each retry runs on a fresh guest session. */
async function turnWithRetry(text, ids, opts) {
  for (let attempt = 0; ; attempt++) {
    const s = await getSession(opts.signal);
    await pauseBetweenTurns(opts.signal);
    const started = Date.now();
    try {
      const res = await turn(text, ids, s, opts);
      s.turns++;
      stats.turns++;
      stats.lastTurnMs = Date.now() - started;
      stats.lastError = null;
      // Rotate a session that has gone slow; prefetch its successor early.
      if (stats.lastTurnMs > SLOW_TURN_MS) retireSession(s);
      else if (s.turns >= ROTATE_TURNS - 2 || Date.now() - s.at > SESSION_TTL_MS * 0.8) prefetchSpare();
      return res;
    } catch (err) {
      stats.lastError = err.message;
      if (!isRetryable(err) || attempt >= RETRIES) throw err;
      stats.retries++;
      retireSession(s);
      // Restarting from scratch: a multi-turn chat id belongs to the old session.
      if (ids[0]) throw err;
      await sleepAbortable(retryDelay(err, attempt), opts.signal);
    } finally {
      lastTurnAt = Date.now();
    }
  }
}

async function runTurns(prompt, { onText, onThought, signal, model } = {}) {
  const pieces = splitPrompt(prompt, CHUNK_LIMIT);
  let ids = ['', '', ''];
  let answer = '';

  for (let i = 0; i < pieces.length; i++) {
    if (signal?.aborted) throw abortError();
    const isLast = i === pieces.length - 1;
    const text = pieces.length > 1 ? pieces[i] + (isLast ? GO_SUFFIX : holdSuffix(i, pieces.length)) : pieces[i];
    const res = await turnWithRetry(text, ids, {
      onText: isLast ? onText : undefined,
      onThought: isLast ? onThought : undefined,
      signal,
      model,
    });
    ids = res.ids;
    answer = res.result;
  }
  return answer;
}

/**
 * Ask Gemini web as a guest. Calls are serialized so one IP never fires
 * parallel chats at Gemini. Returns the final answer text.
 * @param {string} prompt
 * @param {{ onText?: Function, onThought?: Function, signal?: AbortSignal, model?: string }} [opts]
 */
export function askGemini(prompt, { onText, onThought, signal, model } = {}) {
  if (!prompt || !prompt.trim()) return Promise.reject(new Error('Empty prompt.'));
  const task = queue.then(() => {
    if (signal?.aborted) throw abortError();
    return runTurns(prompt, { onText, onThought, signal, model });
  });
  queue = task.catch(() => {});
  if (!signal) return task;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
