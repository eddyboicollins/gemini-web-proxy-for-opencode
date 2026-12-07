/**
 * OpenAI-compatible HTTP server in front of Gemini web.
 *
 *   GET  /v1/models
 *   POST /v1/chat/completions   (stream: true|false)
 *   GET  /health
 *   POST /reset                 (drop the cached Gemini session)
 *
 * No dependencies. Node 18+.
 */

import http from 'node:http';
import { askGemini, hasSession, sessionInfo, forgetSession, warmup, limitInfo, accountCooldownInfo, STALL_TIMEOUT_MS } from './gemini.mjs';
import { buildPrompt, parseToolCalls, hasToolMarker, titleRequest, extractImages, TOOL_START_RE } from './prompt.mjs';
import { accountInfo, startAccountKeeper } from './account.mjs';

const PORT = Number(process.env.GEMINI_WEB_PORT || 8788);
const HOST = process.env.GEMINI_WEB_HOST || '127.0.0.1';
const MODEL_ID = process.env.GEMINI_WEB_MODEL_ID || 'gemini-web';
const MODEL_NAME = process.env.GEMINI_WEB_MODEL_NAME || 'Gemini 4 Hydrogen (best)';
const KEEPALIVE_MS = 15_000;
const MAX_BODY = 64 * 1024 * 1024;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

const log = (...args) => console.log(new Date().toLocaleTimeString(), ...args);
const newId = () => 'chatcmpl-' + Math.random().toString(36).slice(2, 12);
const approxTokens = (text) => Math.max(1, Math.round(String(text || '').length / 4));

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...CORS,
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Guest: the two models Google serves signed out (measured Dec 2026).
// Account: need `npm run login`; without a login they answer as guest.
const LITE_ID = `${MODEL_ID}-lite`;
const MODELS = [
  { id: MODEL_ID, name: MODEL_NAME, upstream: 'default' },
  { id: LITE_ID, name: 'Gemini 3.5 Flash-Lite (fastest)', upstream: 'lite' },
  { id: 'gemini-account', name: 'Gemini Fast (logged in)', upstream: 'account:flash' },
  { id: 'gemini-account-thinking', name: 'Gemini Thinking (logged in, shows reasoning)', upstream: 'account:thinking' },
];
const upstreamFor = (model) => MODELS.find((m) => m.id === model)?.upstream || (/lite/i.test(String(model || '')) ? 'lite' : 'default');

function modelList() {
  return {
    object: 'list',
    data: MODELS.map((m) => ({
      id: m.id,
      object: 'model',
      created: 0,
      owned_by: 'google',
      name: m.name,
      context_length: 120000,
      architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    })),
  };
}

/** Reply with fixed text in OpenAI shape (stream or not) without calling Gemini. */
function quickReply(res, { stream, model, id, created }, text) {
  if (!stream) {
    return json(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: approxTokens(text), total_tokens: 1 + approxTokens(text) },
    });
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', ...CORS });
  const base = { id, object: 'chat.completion.chunk', created, model };
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

async function handleChat(req, res) {
  const started = Date.now();
  let body;
  try {
    body = JSON.parse((await readBody(req)) || '{}');
  } catch {
    return json(res, 400, { error: { message: 'Invalid JSON body.', type: 'invalid_request_error' } });
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const stream = body.stream !== false;
  const model = body.model || MODEL_ID;
  const upstream = upstreamFor(model);
  const id = newId();
  const created = Math.floor(Date.now() / 1000);

  const title = titleRequest(messages, tools);
  if (title) {
    log(`title answered locally: ${title}`);
    return quickReply(res, { stream, model, id, created }, title);
  }
  if (!tools.length) {
    // Tool-less calls are OpenCode utilities (title, summary): show what they ask.
    const first = messages.find((m) => m.role === 'system') || messages[0];
    const text = typeof first?.content === 'string' ? first.content : JSON.stringify(first?.content || '');
    log(`no-tools request starts: ${JSON.stringify(text.slice(0, 100))}`);
  }

  const prompt = buildPrompt(messages, tools);
  const images = extractImages(messages);
  log(
    `chat ${stream ? 'stream' : 'whole'} · ${messages.length} messages · ${tools.length} tools · ` +
      `${prompt.length} chars of prompt${images.length ? ` · ${images.length} image(s)` : ""} · model=${model}`,
  );
  if (!messages.length) {
    return json(res, 400, { error: { message: 'No messages supplied.', type: 'invalid_request_error' } });
  }

  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) ac.abort();
  });

  // ── non-streaming ──────────────────────────────────────────────────────
  if (!stream) {
    let result;
    try {
      result = await askGemini(prompt, { signal: ac.signal, model: upstream, images });
    } catch (err) {
      log(`error after ${Math.round((Date.now() - started) / 1000)}s: ${err.message}`);
      return json(res, 502, { error: { message: err.message, type: 'upstream_error' } });
    }
    const parsed = parseToolCalls(result, { allowJsonFence: tools.length > 0 });
    const message = { role: 'assistant', content: parsed.text };
    if (parsed.calls.length) message.tool_calls = parsed.calls;
    log(`done in ${Math.round((Date.now() - started) / 1000)}s · ${result.length} chars` +
      (parsed.calls.length ? ` · ${parsed.calls.length} tool call(s)` : ''));
    return json(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: parsed.calls.length ? 'tool_calls' : 'stop',
        },
      ],
      usage: {
        prompt_tokens: approxTokens(prompt),
        completion_tokens: approxTokens(result),
        total_tokens: approxTokens(prompt) + approxTokens(result),
      },
    });
  }

  // ── streaming ──────────────────────────────────────────────────────────
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...CORS,
  });

  const send = (obj) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  const chunk = (delta, finish = null) =>
    send({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    });

  chunk({ role: 'assistant', content: '' });
  res.write(': waiting for Gemini\n\n');

  // Gemini streams the whole reply so far, so we emit only the growth. Hold a
  // few characters back until we know the text is not the start of a tool block
  // (longest marker: "```tool_call" = 12 chars), and flush the tail on finish.
  const HOLDBACK = 16;
  let full = '';
  let emitted = 0;
  let toolMode = false;

  const emit = (text) => {
    if (!text) return;
    chunk({ content: text });
  };

  const onText = (text) => {
    full = text;
    if (toolMode) return;
    if (hasToolMarker(full)) {
      toolMode = true;
      return;
    }
    const cut = Math.max(0, full.length - HOLDBACK);
    if (cut > emitted) {
      emit(full.slice(emitted, cut));
      emitted = cut;
    }
  };

  // Gemini's under-the-hood work (server-side code runs, and thought text if
  // Google ever sends it to guests) goes out as reasoning_content, which
  // OpenCode renders as the model's thinking.
  let thoughtSent = 0;
  const onThought = (soFar) => {
    if (soFar.length <= thoughtSent) return;
    chunk({ reasoning_content: soFar.slice(thoughtSent) });
    thoughtSent = soFar.length;
  };

  const keepAlive = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
  }, KEEPALIVE_MS);

  try {
    await askGemini(prompt, { onText, onThought, signal: ac.signal, model: upstream, images });
    const parsed = parseToolCalls(full, { allowJsonFence: tools.length > 0 });

    if (parsed.calls.length) {
      // Flush every byte of prose written before the tool block. The holdback
      // would otherwise swallow the last ~16 chars; OpenCode replays whatever
      // we sent as the assistant message, and the model would later say
      // "my last response got cut off" and lose its train of thought.
      const markerAt = full.search(TOOL_START_RE);
      const prose = (markerAt >= 0 ? full.slice(0, markerAt) : parsed.text).trimEnd();
      if (prose.length > emitted) emit(prose.slice(emitted));
      chunk({
        tool_calls: parsed.calls.map((c, i) => ({
          index: i,
          id: c.id,
          type: 'function',
          function: c.function,
        })),
      });
      chunk({}, 'tool_calls');
    } else {
      const prose = full.trimEnd();
      if (prose.length > emitted) emit(prose.slice(emitted));
      chunk({}, 'stop');
    }
    log(
      `done in ${Math.round((Date.now() - started) / 1000)}s · ${full.length} chars` +
        (parsed.calls.length ? ` · ${parsed.calls.length} tool call(s)` : ''),
    );
  } catch (err) {
    log(`error after ${Math.round((Date.now() - started) / 1000)}s: ${err.message}`);
    if (!ac.signal.aborted) {
      send({ error: { message: err.message, type: 'upstream_error' } });
    }
  } finally {
    clearInterval(keepAlive);
    if (!res.writableEnded) {
      // Token usage on the stream too (OpenAI sends it as a final chunk with
      // empty choices), so OpenCode's context counter works. Estimated at
      // ~4 chars per token: Gemini web does not report real counts.
      const promptTokens = approxTokens(prompt);
      const completionTokens = approxTokens(full);
      send({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [],
        usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
      });
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  try {
    if (path === '/' || path === '/info') {
      const html = `<!doctype html><meta charset="utf-8"><title>Gemini Web Client</title>
<style>body{font:15px/1.6 system-ui;max-width:42rem;margin:3rem auto;padding:0 1rem;color:#1d1d1f}
code{background:#f2f2f4;padding:.15em .35em;border-radius:4px}pre{background:#f2f2f4;padding:1rem;border-radius:8px;overflow:auto}</style>
<h1>Gemini Web Client</h1>
<p>OpenAI-compatible endpoint backed by gemini.google.com (free, no API key).</p>
<p>Base URL: <code>http://${HOST}:${PORT}/v1</code><br>Model: <code>${MODEL_ID}</code><br>
Gemini session cached: <b>${hasSession() ? 'yes' : 'no'}</b></p>
<pre>curl http://${HOST}:${PORT}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -d "{\\"model\\":\\"${MODEL_ID}\\",\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"hello\\"}]}"</pre>
<p>Leave this window open while OpenCode uses the model.</p>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...CORS });
      return res.end(html);
    }

    if (path === '/health') {
      return json(res, 200, {
        ok: true,
        ...accountInfo(),
        ...limitInfo(),
        ...accountCooldownInfo(),
        ...sessionInfo(),
        stallTimeoutMs: STALL_TIMEOUT_MS,
      });
    }

    if (path === '/reset') {
      forgetSession();
      return json(res, 200, { ok: true });
    }

    if (path === '/v1/models' || path === '/models') {
      return json(res, 200, modelList());
    }

    if (path === '/v1/chat/completions' || path === '/chat/completions') {
      if (req.method !== 'POST') return json(res, 405, { error: { message: 'POST only.', type: 'invalid_request_error' } });
      return await handleChat(req, res);
    }

    return json(res, 404, { error: { message: `No route for ${req.method} ${path}`, type: 'invalid_request_error' } });
  } catch (err) {
    log(`unhandled: ${err.stack || err.message}`);
    if (!res.headersSent) return json(res, 500, { error: { message: err.message, type: 'server_error' } });
    res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  Gemini Web Client — OpenAI-compatible');
  console.log(`  Base URL   http://${HOST}:${PORT}/v1`);
  console.log(`  Models     ${MODEL_ID} · ${LITE_ID} (guest) · gemini-account · gemini-account-thinking (login)`);
  console.log('  Tools      emulated through a text tool_call protocol');
  const acct = accountInfo();
  console.log(
    acct.account === 'signed-in'
      ? '  Auth       guest + Google account (account models unlocked)'
      : '  Auth       guest (run `npm run login` to unlock account models)',
  );
  startAccountKeeper(log);
  console.log('  Leave this window open. Ctrl+C stops the server.');
  console.log('');
  const t = Date.now();
  warmup().then(
    () => log(`guest session ready in ${Date.now() - t} ms`),
    (err) => log(`warmup failed (will retry on first request): ${err.message}`),
  );
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Set GEMINI_WEB_PORT to another port.`);
  else console.error(err);
  process.exit(1);
});
