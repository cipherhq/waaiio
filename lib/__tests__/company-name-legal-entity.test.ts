import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { describe, it, expect } from 'vitest';

// Owner 2026-12-14: the company is Waaiio Inc. (Delaware). The old operating
// company name and its mailing address must not appear in anything a user can
// see: pages, components, emails, PDFs, the admin app or public files.
// The GitHub account `cipherhq` is a different thing and is not checked here.

const ROOT = join(__dirname, '..', '..');
const USER_FACING_DIRS = ['app', 'components', 'lib/email', 'lib/pdf', 'admin/src', 'public'];
const TEXT_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.md', '.txt', '.html', '.json', '.svg']);
const FORBIDDEN = [/CipherHQ LLC/i, /d\/b\/a Waaiio/i, /doing business as\s+Waaiio/i, /Brubeck/i, /Ijamsville/i];

function listFiles(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const name of entries) {
    if (name === 'node_modules' || name === '__tests__') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files.push(...listFiles(path));
    else if (TEXT_EXTENSIONS.has(extname(name)) && !/\.test\.tsx?$/.test(name)) files.push(path);
  }
  return files;
}

describe('legal entity name in user-facing files', () => {
  it('scans a real set of files', () => {
    const files = USER_FACING_DIRS.flatMap((d) => listFiles(join(ROOT, d)));
    expect(files.length).toBeGreaterThan(100);
  });

  it('never shows the old company name or its mailing address', () => {
    const hits: string[] = [];
    for (const dir of USER_FACING_DIRS) {
      for (const file of listFiles(join(ROOT, dir))) {
        const text = readFileSync(file, 'utf8');
        for (const pattern of FORBIDDEN) {
          if (pattern.test(text)) hits.push(`${file.slice(ROOT.length + 1)} matches ${pattern}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it('names Waaiio Inc. as the company on the legal pages', () => {
    for (const page of ['terms', 'privacy', 'refund-policy', 'dpa', 'dmca', 'aml-kyc', 'cookies']) {
      const text = readFileSync(join(ROOT, 'app', '(marketing)', page, 'page.tsx'), 'utf8');
      expect(text, page).toContain('<strong>Company:</strong> Waaiio Inc. (Delaware)');
    }
  });

  it('removes the mailing address from the privacy page', () => {
    const text = readFileSync(join(ROOT, 'app', '(marketing)', 'privacy', 'page.tsx'), 'utf8');
    expect(text).not.toContain('Mailing address');
  });
});

// Owner 2026-12-14 ("Yes, add Inc."): every copyright footer that names Waaiio
// reads "© {year} Waaiio Inc.", never "© {year} Waaiio.". Footers that name a
// partner or shop instead of Waaiio are left alone.
const COPYRIGHT_LINE = /(©|&copy;|\\u00a9)/;

describe('copyright footers name Waaiio Inc.', () => {
  const lines = USER_FACING_DIRS.flatMap((d) => listFiles(join(ROOT, d))).flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .map((line, i) => ({ where: `${file.slice(ROOT.length + 1)}:${i + 1}`, line }))
      .filter(({ line }) => COPYRIGHT_LINE.test(line) && /Waaiio/.test(line)),
  );

  it('finds the known footers (auth layout, marketing footer, email layout)', () => {
    const where = lines.map((l) => l.where.split(':')[0]);
    expect(where).toEqual(expect.arrayContaining([
      join('app', '(auth)', 'layout.tsx'),
      join('components', 'marketing', 'Footer.tsx'),
      join('lib', 'email', 'layout.ts'),
    ]));
  });

  it('every © line that names Waaiio says "Waaiio Inc."', () => {
    const bad = lines.filter(({ line }) => !/Waaiio Inc\./.test(line)).map((l) => `${l.where}: ${l.line.trim()}`);
    expect(bad).toEqual([]);
  });
});
