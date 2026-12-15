/**
 * SEC-006 (RELEASE_GATE_V2.md §1.4): no Waaiio AI call may be given tools.
 *
 * AI output is data that our code validates. Sending messages, moving money,
 * changing or deleting records always runs in deterministic code (plus a person
 * where the flow needs one), never as a model tool call.
 *
 * This guard reads every non-test source file under lib, app, admin/src and
 * supabase/functions that talks to Anthropic, and fails if any of them passes
 * `tools` or `tool_choice`. It also checks that it really found the known AI
 * call sites, so it cannot pass by scanning nothing.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '..', '..');
const SCAN_DIRS = ['lib', 'app', 'admin/src', 'supabase/functions'];
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const SKIP_DIR = new Set(['node_modules', '__tests__', '__shortest__', '.next', 'dist']);
const TEST_FILE = /\.(test|spec)\.[a-z]+$/;

/** A file "talks to Anthropic" if it imports the SDK or calls the HTTP API. */
const USES_ANTHROPIC = /@anthropic-ai\/sdk|api\.anthropic\.com/;
/** Any tool definition or tool choice passed to a model call. */
const TOOL_PARAM = /\btools\s*:|\btool_choice\b|["']tools["']\s*:/;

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

function anthropicFiles(): string[] {
  const files: string[] = [];
  for (const d of SCAN_DIRS) walk(path.join(ROOT, d), files);
  return files.filter((f) => USES_ANTHROPIC.test(readFileSync(f, 'utf8')));
}

describe('SEC-006: AI calls have no tools', () => {
  it('detector flags tool parameters (self-check)', () => {
    expect(TOOL_PARAM.test('anthropic.messages.create({ model, tools: [x] })')).toBe(true);
    expect(TOOL_PARAM.test('{ tool_choice: { type: "auto" } }')).toBe(true);
    expect(TOOL_PARAM.test('body: JSON.stringify({ "tools": [] })')).toBe(true);
    expect(TOOL_PARAM.test('messages.create({ model, system, messages })')).toBe(false);
    expect(TOOL_PARAM.test(stripComments('// No tools: text only\n/* tools: none */\ncreate({ model })'))).toBe(false);
    expect(TOOL_PARAM.test(stripComments('// note\ncreate({ model, tools: [x] })'))).toBe(true);
  });

  it('finds the known AI call sites (scan is not empty)', () => {
    const rel = anthropicFiles().map((f) => path.relative(ROOT, f).split(path.sep).join('/'));
    for (const known of [
      'lib/bot/receipt-ocr.ts',
      'lib/bot/llm-intent.ts',
      'lib/bot/transcription.ts',
      'lib/bot/translate.ts',
      'lib/onboarding/catalog-extract.ts',
      'app/api/ai-setup/parse-image/route.ts',
      'app/api/ai-setup/chat/route.ts',
    ]) {
      expect(rel).toContain(known);
    }
  });

  it('no non-test file that calls Anthropic passes tools or tool_choice', () => {
    const offenders = anthropicFiles()
      .filter((f) => TOOL_PARAM.test(stripComments(readFileSync(f, 'utf8'))))
      .map((f) => path.relative(ROOT, f));
    expect(offenders).toEqual([]);
  });
});
