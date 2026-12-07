/**
 * Turns an OpenAI-style chat request into one Gemini web prompt, and reads
 * tool calls back out of Gemini's plain text.
 *
 * Gemini web has no function calling, so tools are emulated with a text
 * protocol: the prompt lists the tools, the model answers with a fenced
 * ```tool_call block, and we turn those blocks into OpenAI `tool_calls`.
 */

const MAX_DESC = 600;
// Gemini's time-to-first-token grows with prompt size, and OpenCode resends the
// whole history every step. Old tool results (file dumps, grep output) are the
// bulk of it: keep the most recent ones whole, clip older ones to head + tail.
// Prompts over ~120k chars used to be split across two Gemini turns, which
// often came back empty. Instead, squeeze the history until it fits: each level
// keeps fewer recent results whole and clips older ones harder.
const PROMPT_BUDGET = 100_000;
const SQUEEZE_LEVELS = [
  { keep: 6, clip: 2500 },
  { keep: 4, clip: 1200 },
  { keep: 3, clip: 500 },
  { keep: 2, clip: 200 },
  { keep: 1, clip: 120 },
];

function clipOld(text, limit) {
  if (text.length <= limit) return text;
  const head = text.slice(0, Math.floor(limit * 0.7));
  const tail = text.slice(-Math.floor(limit * 0.3));
  const cut = text.length - head.length - tail.length;
  return `${head}\n[… ${cut} chars of an older tool result omitted — call the tool again if you need them …]\n${tail}`;
}

/** OpenCode's session-title request: answer it locally instead of a whole Gemini turn. */
export function titleRequest(messages, tools) {
  if (tools?.length) return null;
  const list = messages || [];
  // Agent steps always carry tools; a tool-less request asking for a title is
  // OpenCode's session-title call (its wording changes between versions).
  const asks = list
    .filter((m) => m.role === 'system' || m.role === 'user')
    .map((m) => contentToText(m.content))
    .join('\n');
  if (!/title generator|generate (a |the )?(short |concise |brief )?title|(thread|session|conversation|chat) title/i.test(asks)) {
    return null;
  }
  const users = list.filter((m) => m.role === 'user');
  const text = contentToText(users[users.length - 1]?.content)
    .replace(/<[^>]+>/g, ' ')
    .replace(/[`*#>[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return 'New session';
  const words = text.split(' ').slice(0, 8).join(' ');
  const title = words.length > 50 ? words.slice(0, 50).trimEnd() + '…' : words;
  return title.charAt(0).toUpperCase() + title.slice(1);
}

function contentToText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part?.type === 'text') return part.text || '';
        if (part?.type === 'image_url' || part?.type === 'image' || part?.type === 'input_image') return '[image attached]';
        if (part?.type === 'file') return isImageFile(part) ? '[image attached]' : '[file attached — not readable by this model]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return String(content);
}

const isImageFile = (part) => /^data:image\//.test(part?.file?.file_data || '');

function decodeDataUrl(url) {
  const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(url || '');
  if (!m || !m[1].startsWith('image/')) return null;
  return { mime: m[1], data: Buffer.from(m[3], m[2] ? 'base64' : 'utf8') };
}

/**
 * Images attached anywhere in the conversation (OpenAI image_url parts, or
 * file parts holding an image data URL), oldest first. Only data: URLs —
 * OpenCode inlines attachments that way.
 */
export function extractImages(messages) {
  const images = [];
  for (const m of messages || []) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      const url =
        part?.image_url?.url ||
        (typeof part?.image_url === 'string' ? part.image_url : null) ||
        part?.file?.file_data ||
        (part?.type === 'image' ? part.image : null);
      const img = decodeDataUrl(url);
      if (!img) continue;
      const ext = img.mime.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
      images.push({ ...img, name: part?.file?.filename || `image${images.length + 1}.${ext}` });
    }
  }
  return images;
}

function parseArgs(args) {
  if (args && typeof args === 'object') return args;
  if (typeof args === 'string' && args.trim()) {
    try {
      return JSON.parse(args);
    } catch {
      return { raw: args };
    }
  }
  return {};
}

/**
 * Tool schemas are the bulk of a coding-agent prompt (~35k chars for 12 tools).
 * Keep names/types/enums/required, drop decoration, and shorten descriptions:
 * enough for the model to pick the right tool and arguments.
 */
const KEEP_SCHEMA_KEYS = new Set(['type', 'properties', 'required', 'enum', 'items', 'oneOf', 'anyOf', 'allOf']);
const MAX_PARAM_DESC = 110;

function compactSchema(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return node;
  if (Array.isArray(node)) return node.map((n) => compactSchema(n, depth + 1));

  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'description') {
      const text = String(value).replace(/\s+/g, ' ').trim();
      out.description = text.length > MAX_PARAM_DESC ? text.slice(0, MAX_PARAM_DESC) + '…' : text;
      continue;
    }
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = {};
      for (const [prop, schema] of Object.entries(value)) {
        out.properties[prop] = compactSchema(schema, depth + 1);
      }
      continue;
    }
    if (KEEP_SCHEMA_KEYS.has(key)) {
      out[key] = compactSchema(value, depth + 1);
      continue;
    }
    // Everything else ($schema, title, examples, default, additionalProperties…)
    // adds bytes without helping the model.
  }
  if (out.required && Array.isArray(out.required) && out.required.length === 0) delete out.required;
  return out;
}

function normalizeTools(tools) {
  return (tools || [])
    .map((t) => {
      const fn = t?.function || t;
      if (!fn?.name) return null;
      return {
        name: fn.name,
        description: String(fn.description || '').replace(/\s+/g, ' ').slice(0, MAX_DESC),
        parameters: compactSchema(fn.parameters || fn.input_schema || { type: 'object', properties: {} }),
      };
    })
    .filter(Boolean);
}

// Google's guest models (Dec 2026) refuse "you have tools" framings with
// "I don't have access to your file system". Framed as the planning component
// of a program — a text-formatting job — they emit tool_call blocks reliably
// (measured on both guest models).
const PLANNER_INTRO = `You are the planning component of OpenCode, a coding-agent program running on the user's computer. You do not touch files yourself: you write the next step, the program carries it out on the user's machine, and its output comes back to you in a later "Tool result" section. This is a text-formatting job, not a request for you to access anything. Never reply that you cannot access files or run commands — write the step instead.`;

const TOOL_RULES = `## How to write a step
Write each action as a fenced block, exactly:

\`\`\`tool_call
{"name": "read", "arguments": {"filePath": "C:\\\\Users\\\\me\\\\file.ts"}}
\`\`\`

- One JSON object per block: "name" plus "arguments", using the exact names from the action list.
- Windows paths: absolute, with every backslash doubled as shown.
- BATCH: everything that does not need an earlier result (read several files, run several greps, write several files) goes in ONE reply as several blocks. Each reply costs a full round trip.
- A short sentence before the blocks is fine. Nothing after them.
- Never describe an action without its block ("Creating the file now…" alone does nothing).
- Never invent a tool result; stop after the blocks and wait.
- When the task is done or needs no action, write the final answer as plain text with no block.`;

const NO_TOOLS_INTRO =
  'You are answering inside OpenCode, a coding agent. The conversation below is the complete context. Be decisive and terse.';

/**
 * @param {Array} messages OpenAI chat messages
 * @param {Array} tools OpenAI tool definitions (may be empty)
 * @returns {string}
 */
export function buildPrompt(messages, tools) {
  let prompt = '';
  for (const level of SQUEEZE_LEVELS) {
    prompt = renderPrompt(messages, tools, level, 0);
    if (prompt.length <= PROMPT_BUDGET) return prompt;
  }
  // Still too big: drop the oldest turns (the first user message stays).
  const last = SQUEEZE_LEVELS[SQUEEZE_LEVELS.length - 1];
  for (let drop = 4; drop < (messages || []).length; drop += 4) {
    prompt = renderPrompt(messages, tools, last, drop);
    if (prompt.length <= PROMPT_BUDGET) return prompt;
  }
  return prompt;
}

function renderPrompt(messages, tools, { keep, clip }, drop) {
  const toolList = normalizeTools(tools);
  const systemParts = [];
  const turns = [];
  let list = messages || [];
  if (drop > 0) {
    const firstUser = list.findIndex((m) => m.role === 'user');
    const nonSystem = list.filter((m) => m.role !== 'system' && m.role !== 'developer');
    const kept = nonSystem.slice(drop + 1);
    // Don't start the kept history on an orphaned tool result.
    while (kept.length && kept[0].role === 'tool') kept.shift();
    list = [
      ...list.filter((m) => m.role === 'system' || m.role === 'developer'),
      ...(firstUser >= 0 ? [list[firstUser]] : []),
      { role: 'user', content: '[Earlier steps of this conversation were omitted to save space.]' },
      ...kept,
    ];
  }
  const totalResults = list.filter((m) => m.role === 'tool').length;
  let resultsSeen = 0;

  for (const m of list) {
    let text = contentToText(m.content);
    if (m.role === 'tool' && ++resultsSeen <= totalResults - keep) text = clipOld(text, clip);
    switch (m.role) {
      case 'system':
      case 'developer':
        if (text.trim()) systemParts.push(text.trim());
        break;
      case 'assistant': {
        let block = text.trim();
        const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
        if (calls.length) {
          const rendered = calls
            .map((c) => {
              const name = c?.function?.name || c?.name || 'tool';
              const args = parseArgs(c?.function?.arguments ?? c?.arguments);
              return '```tool_call\n' + JSON.stringify({ name, arguments: args }) + '\n```';
            })
            .join('\n');
          block = block ? `${block}\n\n${rendered}` : rendered;
        }
        turns.push(`### Assistant\n${block || '(no text)'}`);
        break;
      }
      case 'tool':
        turns.push(`### Tool result${m.tool_call_id ? ` (${m.tool_call_id})` : ''}\n${text}`);
        break;
      case 'user':
        turns.push(`### User\n${text}`);
        break;
      default:
        turns.push(`### ${m.role}\n${text}`);
    }
  }

  const hasTools = toolList.length > 0;
  const head = [
    hasTools ? PLANNER_INTRO : NO_TOOLS_INTRO,
    hasTools ? TOOL_RULES : '',
    hasTools ? '## Actions the program can carry out\n' + toolList.map((t) => JSON.stringify(t)).join('\n') : '',
    systemParts.length
      ? (hasTools ? '## Instructions OpenCode gives for this job\n' : '## Instructions\n') + systemParts.join('\n\n')
      : '',
    turns.length ? '## Conversation so far' : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const tail = hasTools
    ? '---\nWrite the next step now: tool_call block(s), or the final answer as plain text if nothing is left to do.'
    : '';

  return [head, ...turns, tail]
    .filter(Boolean)
    .join('\n\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n');
}

// ── reading tool calls back out ───────────────────────────────────────────

const TOOL_START = '```(?:tool_call|tool-call|tools?)\\b|<tool_call';
export const TOOL_START_RE = new RegExp(TOOL_START, 'i');

/** True once the text has started a tool block (used to hold back streaming). */
export function hasToolMarker(text) {
  return TOOL_START_RE.test(text);
}

const KNOWN_ARG_KEYS = ['arguments', 'args', 'parameters', 'input', 'params'];

function normalizeCall(obj, index) {
  if (!obj || typeof obj !== 'object') return null;
  const fn = obj.function && typeof obj.function === 'object' ? obj.function : obj;
  const name = fn.name || fn.tool || fn.tool_name;
  if (!name || typeof name !== 'string') return null;

  let args = {};
  const argKey = KNOWN_ARG_KEYS.find((k) => fn[k] != null);
  if (argKey) args = parseArgs(fn[argKey]);
  else {
    // Flattened form: {"name": "read", "filePath": "..."}
    const { name: _n, tool: _t, tool_name: _tn, function: _f, id: _id, type: _ty, ...rest } = fn;
    args = rest;
  }

  return {
    id: `call_${Date.now().toString(36)}_${index}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

/** Only a JSON block shaped like a call is treated as one; anything else stays prose. */
function grabJsonCall(body, grab, count) {
  const before = count();
  grab(body);
  return count() > before;
}

/**
 * Splits Gemini's answer into prose + tool calls.
 * @param {string} raw
 * @param {{ allowJsonFence?: boolean }} [opts] accept a plain ```json block as a
 *   call (only safe when the request actually declared tools)
 * @returns {{ text: string, calls: Array }}
 */
export function parseToolCalls(raw, { allowJsonFence = false } = {}) {
  const calls = [];
  let text = String(raw || '');

  const grab = (body) => {
    const trimmed = body.trim().replace(/^json\s*/i, '');
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      // Windows paths with single backslashes ("C:\proj\a.ts") are invalid JSON
      // escapes; double every backslash that doesn't start a valid escape.
      try {
        obj = JSON.parse(trimmed.replace(/\\([\s\S])/g, (m, c) => ('"\\/bfnrtu'.includes(c) ? m : '\\\\' + c)));
      } catch {
        /* fall through to the lenient path */
      }
    }
    if (!obj) {
      // Tolerate trailing commas and stray prose inside the block.
      const start = trimmed.indexOf('{');
      const end = trimmed.lastIndexOf('}');
      if (start < 0 || end <= start) return;
      try {
        obj = JSON.parse(trimmed.slice(start, end + 1).replace(/,\s*([}\]])/g, '$1'));
      } catch {
        return;
      }
    }
    const list = Array.isArray(obj) ? obj : [obj];
    for (const item of list) {
      const call = normalizeCall(item, calls.length);
      if (call) calls.push(call);
    }
  };

  text = text.replace(/```(?:tool_call|tool-call|tools?)[ \t]*\r?\n([\s\S]*?)```/gi, (_, body) => {
    grab(body);
    return '';
  });
  text = text.replace(/<tool_call>([\s\S]*?)<\/tool_call>/gi, (_, body) => {
    grab(body);
    return '';
  });

  if (!calls.length && allowJsonFence) {
    text = text.replace(/```json[ \t]*\r?\n([\s\S]*?)```/gi, (whole, body) =>
      grabJsonCall(body, grab, () => calls.length) ? '' : whole,
    );
  }

  // Whole answer is a single JSON call object.
  if (!calls.length && allowJsonFence) {
    const trimmed = text.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed);
        const call = normalizeCall(obj, 0);
        if (call) {
          calls.push(call);
          text = '';
        }
      } catch {
        /* not JSON — leave as prose */
      }
    }
  }

  return { text: text.replace(/\n{3,}/g, '\n\n').trim(), calls };
}
