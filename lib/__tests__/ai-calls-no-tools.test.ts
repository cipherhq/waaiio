/**
 * SEC-006 (RELEASE_GATE_V2.md §1.4): no Waaiio AI call may be given tools.
 *
 * AI output is data that our code validates. Sending messages, moving money,
 * changing or deleting records always runs in deterministic code (plus a person
 * where the flow needs one), never as a model tool call.
 *
 * This guard reads every non-test source file in the repository (all folders
 * and root files, except dependencies, build output and agent folders) and:
 *  - finds every file that talks to an AI model: it imports the Anthropic SDK,
 *    calls the Anthropic HTTP API or fixed OpenAI transcription endpoint, or calls `.messages.create(`,
 *    `.messages.stream(` or `beta.messages` (so wrappers such as
 *    `getClient().messages.create(` are covered);
 *  - fails if any of those files passes `tools` or `tool_choice`, in either
 *    the `tools: [...]` or the shorthand `{ tools }` form;
 *  - fails if any file imports another AI SDK (openai, @ai-sdk/*, ai, ...):
 *    a new AI provider needs its own review first;
 *  - checks that it found the known AI call sites, so it cannot pass by
 *    scanning nothing.
 *
 * Limit: this is a text scan. Tools hidden in an object that is built elsewhere
 * and spread into the call (`create({ ...opts })`) are out of its reach. Code
 * review must catch that case.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '..', '..');
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const SKIP_DIR = new Set([
  'node_modules', '.next', '.git', '.vercel', 'dist', 'build', 'coverage', 'out',
  '__tests__', '__shortest__', '.claude', '.agents', 'graphify-out', 'playwright-report', 'test-results',
]);
const TEST_FILE = /\.(test|spec)\.[a-z]+$/;

/** A file talks to an AI model if it imports the SDK, calls the HTTP API, or calls the messages API. */
const CALLS_AI = /@anthropic-ai\/sdk|api\.anthropic\.com|api\.openai\.com\/v1\/audio\/transcriptions|\.messages\.create\s*\(|\.messages\.stream\s*\(|\bbeta\.messages\b/;
/** A tool definition or tool choice: `tools:`, shorthand `{ tools }` / `{ tools, x }`, `"tools":`, `tool_choice`. */
const TOOL_PARAM = /\btools\b\s*[:,}]|["']tools["']\s*:|\btool_choice\b|\.(?:set|append)\s*\(\s*["']tools["']/;
/** Imports of other AI SDKs. Adding a provider needs review against SEC-006 first. */
const OTHER_AI_SDK = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](?:openai|ai|@ai-sdk\/[^"']+|@google\/generative-ai|@google\/genai|@mistralai\/[^"']+|cohere-ai|groq-sdk|@langchain\/[^"']+|langchain)["']/;

/** Drop comments so a note such as "No tools: ..." is not read as code. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
}

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return; }
  for (const name of entries) {
    if (SKIP_DIR.has(name)) continue;
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (SOURCE.test(name) && !TEST_FILE.test(name)) out.push(full);
  }
}

const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join('/');

function sourceFiles(): { file: string; code: string }[] {
  const files: string[] = [];
  walk(ROOT, files);
  return files.map((file) => ({ file: rel(file), code: stripComments(readFileSync(file, 'utf8')) }));
}

describe('SEC-006: AI calls have no tools', () => {
  it('detectors work (self-check)', () => {
    // tool parameters, every form
    expect(TOOL_PARAM.test('anthropic.messages.create({ model, tools: [x] })')).toBe(true);
    expect(TOOL_PARAM.test('anthropic.messages.create({ model, tools })')).toBe(true);
    expect(TOOL_PARAM.test('anthropic.messages.create({ tools, model })')).toBe(true);
    expect(TOOL_PARAM.test('{ tool_choice: { type: "auto" } }')).toBe(true);
    expect(TOOL_PARAM.test('body: JSON.stringify({ "tools": [] })')).toBe(true);
    expect(TOOL_PARAM.test('messages.create({ model, system, messages })')).toBe(false);
    expect(TOOL_PARAM.test('const toolsList = 1; doTools();')).toBe(false);
    // comments are ignored
    expect(TOOL_PARAM.test(stripComments('// No tools: text only\n/* tools: none */\ncreate({ model })'))).toBe(false);
    expect(TOOL_PARAM.test(stripComments('// note\ncreate({ model, tools: [x] })'))).toBe(true);
    // a wrapper caller with no SDK import is still found
    expect(CALLS_AI.test('const r = await getClient().messages.create({ model, tools });')).toBe(true);
    expect(CALLS_AI.test('await client.beta.messages.create({})')).toBe(true);
    expect(CALLS_AI.test('const s = anthropic.messages.stream({})')).toBe(true);
    expect(CALLS_AI.test('import Anthropic from "@anthropic-ai/sdk";')).toBe(true);
    expect(CALLS_AI.test('const x = list.messages.length;')).toBe(false);
    expect(CALLS_AI.test("fetch('https://api.openai.com/v1/audio/transcriptions')")).toBe(true);
    expect(TOOL_PARAM.test("body.set('tools', 'bad')")).toBe(true);
    expect(TOOL_PARAM.test("body.append('tool_choice', 'bad')")).toBe(true);
    expect(TOOL_PARAM.test("body.set('model', 'gpt-transcribe')")).toBe(false);
    // other AI SDKs
    expect(OTHER_AI_SDK.test('import OpenAI from "openai";')).toBe(true);
    expect(OTHER_AI_SDK.test("import { generateText } from 'ai';")).toBe(true);
    expect(OTHER_AI_SDK.test("import { anthropic } from '@ai-sdk/anthropic';")).toBe(true);
    expect(OTHER_AI_SDK.test("const m = await import('openai');")).toBe(true);
    expect(OTHER_AI_SDK.test("import { x } from './ai';")).toBe(false);
    expect(OTHER_AI_SDK.test("import { x } from '@/lib/ai-setup/image-catalog';")).toBe(false);
  });

  it('finds the known AI call sites (scan is not empty)', () => {
    const callers = sourceFiles().filter((s) => CALLS_AI.test(s.code)).map((s) => s.file);
    for (const known of [
      'lib/bot/receipt-ocr.ts',
      'lib/bot/llm-intent.ts',
      'lib/bot/transcription.ts',
      'lib/bot/translate.ts',
      'lib/onboarding/catalog-extract.ts',
      'app/api/ai-setup/parse-image/route.ts',
      'app/api/ai-setup/chat/route.ts',
    ]) {
      expect(callers).toContain(known);
    }
  });

  it('no non-test file that calls an AI model passes tools or tool_choice', () => {
    const offenders = sourceFiles()
      .filter((s) => CALLS_AI.test(s.code) && TOOL_PARAM.test(s.code))
      .map((s) => s.file);
    expect(offenders).toEqual([]);
  });

  it('voice provider key is never exposed to browser environment names', () => {
    const exposed = /(?:NEXT_PUBLIC_|VITE_)OPENAI_API_KEY/;
    expect(sourceFiles().filter(row => exposed.test(row.code)).map(row => row.file)).toEqual([]);
    expect(exposed.test(readFileSync(path.join(ROOT, '.env.example'), 'utf8'))).toBe(false);
  });

  it('no non-test file imports another AI SDK', () => {
    const offenders = sourceFiles().filter((s) => OTHER_AI_SDK.test(s.code)).map((s) => s.file);
    expect(offenders).toEqual([]);
  });
});
