# Gemini Web Proxy for OpenCode: free Gemini, no API key, no login

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
![Node 18+](https://img.shields.io/badge/node-%3E%3D18-brightgreen)
![Zero dependencies](https://img.shields.io/badge/dependencies-0-blue)
![OpenAI compatible](https://img.shields.io/badge/API-OpenAI%20compatible-black)

Use **Google Gemini for free in [OpenCode](https://opencode.ai)**, with **no API
key, no Google account and no cookies**. This is a small local server that talks
to `gemini.google.com` in signed-out guest mode and exposes it as an
**OpenAI-compatible API** (`/v1/chat/completions`), with **tool calling** and
**streaming**, so OpenCode can use Gemini as a coding agent.

```
OpenCode  ──HTTP──►  localhost:8788/v1  ──►  gemini.google.com (guest, signed out)
```

- **Free.** No API key, no billing, no quota setup.
- **No login.** Guest mode only. Nothing to paste, no cookies to refresh.
- **Plug and play.** Start it, pick the model in OpenCode, done.
- **Works as a coding agent.** Reads, edits, greps and runs commands through emulated tool calls.
- **Fast.** About 3 to 5 seconds per agent step.
- **Zero dependencies.** One `node` command, Node 18+. Windows, macOS, Linux.

## Quick start

```bash
git clone https://github.com/eddyboicollins/gemini-web-proxy-for-opencode.git
cd gemini-web-proxy-for-opencode
npm start
```

On Windows you can double-click `start.cmd` instead. Leave the window open
while you use OpenCode.

The server listens on `http://127.0.0.1:8788/v1`.

## Add it to OpenCode

Add this provider to your OpenCode config (`~/.config/opencode/opencode.json`):

```json
{
  "providers": {
    "gemini-web": {
      "name": "Gemini Web (guest, free)",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8788/v1",
        "apiKey": "local"
      },
      "models": {
        "gemini-web": {
          "name": "Gemini 4 Hydrogen (best)",
          "capabilities": { "tools": true },
          "limit": { "context": 120000, "output": 8192 },
          "cost": { "input": 0, "output": 0 }
        },
        "gemini-web-lite": {
          "name": "Gemini 3.5 Flash-Lite (fastest)",
          "capabilities": { "tools": true },
          "limit": { "context": 120000, "output": 8192 },
          "cost": { "input": 0, "output": 0 }
        }
      }
    }
  }
}
```

Then in OpenCode run `/models` and pick **Gemini Web (guest, free)**. Or from
the command line:

```bash
opencode run -m gemini-web/gemini-web "explain this repo"
```

Any other OpenAI-compatible client works too: point it at
`http://127.0.0.1:8788/v1` with any API key.

## Models

| Model ID | Needs login | Speed | What it is |
| --- | --- | --- | --- |
| `gemini-web` | no | ~3–5 s per step | Gemini 4 Hydrogen, guest. Default. |
| `gemini-web-lite` | no | ~2.5–3 s per step | Gemini 3.5 Flash-Lite, guest. Fastest. |
| `gemini-account` | yes | ~4–5 s per step | Your account's fast model, with signed-in limits |
| `gemini-account-thinking` | yes | ~14–20 s per step | Thinking tier. Streams Gemini's reasoning into OpenCode. |

Guest models are the only two Google serves signed out. The account models were
probed on a free account (December 2026); paid tiers may unlock more. Without a
login, account models answer in guest mode and say so in the reasoning panel,
so switching is always safe.

## Optional: log in for thinking models

```bash
npm run login     # Windows: double-click login.cmd
```

A normal Chrome, Edge or Brave window opens in its **own separate profile**.
Sign in to Google, wait for Gemini to load, close the window. That's it, and
the running server picks it up without a restart.

- **Why Google allows it:** the login window is your real browser with no
  automation attached, so you don't get "This browser may not be secure".
  Google may show a normal CAPTCHA the first time, because the profile is new.
- **Staying logged in:** every 30 minutes the server quietly reopens that
  profile headless and visits Gemini, which rotates the session cookies the way
  a real visit does. Expect the login to last until you sign out or Google asks
  for a re-login. If it lapses, account models fall back to guest and
  `/health` says to run `npm run login` again.
- **Your Gemini history stays clean:** account requests use temporary chats.
- **Log out:** `npm run logout` deletes the profile and the saved session.

**Images:** once logged in, images you attach in OpenCode are uploaded to
Gemini and it can see them (screenshots, photos, diagrams). If a guest model is
selected, image requests go through your account automatically. Each image is
uploaded once and reused while OpenCode resends the history. Without a login,
images are skipped and the model only sees "[image attached]".

The profile and session live in `~/.gemini-web-proxy/`, never in the repo.
This is unofficial automated use of your Google account, so a spare account is
the safer choice.

## Features

- **OpenAI-compatible API:** `/v1/models`, `/v1/chat/completions`, streaming (SSE) and non-streaming.
- **Tool calling for coding agents:** the guest web endpoint has no function calling, so tools are emulated with a text protocol and returned to the client as real OpenAI `tool_calls`. Several actions can come back in one reply.
- **Session warmup:** the guest session is fetched at startup, with a spare kept ready, so requests never wait on Google's page.
- **Automatic recovery:** on rate limits (HTTP 429), bot checks or empty replies, it switches to a fresh guest session and retries with backoff. It never retries after text has started streaming, so output is never duplicated.
- **Smaller prompts:** older tool results are trimmed and tool schemas compacted, because Gemini answers faster with shorter prompts.
- **Instant session titles:** OpenCode's title request is answered locally instead of costing a Gemini turn.
- **Reasoning stream:** when Gemini runs Python on Google's side, that work is streamed as `reasoning_content` instead of cluttering the answer.
- **Terminal chat:** `npm run chat`, or `node src/cli.mjs "your question"`.

## FAQ

**Is this really free? Do I need a Gemini API key?**
Yes, it's free, and no, you don't need a key. It uses the same public guest mode as visiting gemini.google.com without signing in.

**Does it need my Google account?**
No. Guest models need nothing. Logging in is optional and only unlocks the account models; you never paste cookies.

**Can it see images?**
Yes, once you run `npm run login`. Attach them in OpenCode as usual.

**Can I get thinking mode?**
Yes, with `npm run login` and the `gemini-account-thinking` model. Guest mode has no thinking, and there is no temperature or effort setting either way.

**Can I use it outside OpenCode?**
Yes. Anything that speaks the OpenAI chat completions API works: Continue, Aider, Open WebUI, LangChain, plain `curl`.

**It stopped working. Why?**
It uses an undocumented Google endpoint, so Google can change it at any time. If Google rate-limits your IP heavily, wait a few minutes. Please [open an issue](https://github.com/eddyboicollins/gemini-web-proxy-for-opencode/issues).

## Limits

- Guest mode is text only. Images need `npm run login`. Other file uploads (PDFs etc.) aren't supported yet.
- One request at a time, on purpose. Parallel chats from one IP trigger Google's abuse detection.
- Not private. It's Google's free consumer product, so don't send secrets.
- Tool calling is emulated. It works well, but now and then the model may describe an action instead of doing it.

## HTTP API

```bash
curl http://127.0.0.1:8788/v1/models
curl http://127.0.0.1:8788/health            # session state, retries, last error
curl -X POST http://127.0.0.1:8788/reset     # drop the guest session

curl http://127.0.0.1:8788/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini-web","stream":false,"messages":[{"role":"user","content":"hi"}]}'
```

Nothing needs configuring, but optional environment variables exist:
`GEMINI_WEB_PORT` (default `8788`), `GEMINI_WEB_HOST` (default `127.0.0.1`),
`GEMINI_WEB_RETRIES` (default `3`).

## How it works

1. Fetches the public `gemini.google.com/app` page for the session tokens (build label, session id). No login is involved.
2. Sends the same `StreamGenerate` request the Gemini web app sends.
3. Reads the streamed reply and turns it into OpenAI SSE chunks, converting `tool_call` blocks into OpenAI `tool_calls`.

| File | Purpose |
| --- | --- |
| `src/gemini.mjs` | Guest Gemini client: sessions, streaming, retries |
| `src/prompt.mjs` | OpenAI messages → Gemini prompt; tool calls parsed back out |
| `src/server.mjs` | OpenAI-compatible HTTP server |
| `src/cli.mjs` | Terminal chat |
| `src/browser.mjs` | Login window and headless session refresh |
| `src/account.mjs` | Keeps the login alive; guest fallback |
| `src/login.mjs` | `npm run login` / `npm run logout` |

## Disclaimer

Unofficial and not affiliated with Google or OpenCode. It uses an undocumented
web endpoint that may change or stop working at any time. Use it responsibly
and within Google's terms.

## License

[MIT](LICENSE)
