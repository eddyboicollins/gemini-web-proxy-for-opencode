#!/usr/bin/env node
/**
 * Terminal chat with Gemini web.
 *
 *   node src/cli.mjs                # interactive
 *   node src/cli.mjs "your prompt"  # one-shot
 *   echo "your prompt" | node src/cli.mjs
 */

import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { askGemini, forgetSession, hasSession } from './gemini.mjs';

const args = process.argv.slice(2);
const oneShot = args.join(' ').trim();

async function ask(prompt) {
  let printed = 0;
  stdout.write('\x1b[2m…\x1b[0m');
  try {
    const answer = await askGemini(prompt, {
      onText: (full) => {
        if (full.length > printed) {
          const delta = full.slice(printed);
          printed = full.length;
          stdout.write(delta);
        }
      },
    });
    // onText may not fire (fallback extraction), so print whatever is left.
    if (printed === 0) stdout.write(answer);
    else if (answer.length > printed) stdout.write(answer.slice(printed));
    stdout.write('\n');
  } catch (err) {
    stdout.write(`\n\x1b[31m${err.message}\x1b[0m\n`);
  }
}

if (!stdin.isTTY) {
  const chunks = [];
  for await (const chunk of stdin) chunks.push(chunk);
  const piped = Buffer.concat(chunks).toString('utf8').trim();
  await ask(oneShot ? `${oneShot}\n\n${piped}` : piped);
  process.exit(0);
}

if (oneShot) {
  await ask(oneShot);
  process.exit(0);
}

const rl = readline.createInterface({ input: stdin, output: stdout });
console.log('Gemini Web CLI — type a prompt, /reset to drop the session, /exit to quit.');
console.log(`Session cached: ${hasSession() ? 'yes' : 'no (first call fetches it)'}\n`);

for (;;) {
  let line;
  try {
    line = (await rl.question('\x1b[36m›\x1b[0m ')).trim();
  } catch {
    break;
  }
  if (!line) continue;
  if (line === '/exit' || line === '/quit') break;
  if (line === '/reset') {
    forgetSession();
    console.log('session dropped');
    continue;
  }
  if (line === '/help') {
    console.log('/reset  drop the cached Gemini session\n/exit   quit');
    continue;
  }
  await ask(line);
  console.log('');
}

rl.close();
