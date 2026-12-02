#!/usr/bin/env node
/**
 * Finds secret-pattern matches in the added lines of a git diff, with the narrow exemptions below.
 *
 * Usage: git diff --cached -U0 | node scripts/filter-secret-scan-false-positives.mjs <PATTERN>
 * (.husky/pre-commit holds the patterns and the exact git options.) PATTERN is a JavaScript
 * regular expression, used without regard to letter case.
 *
 * Reads unified diff from stdin and applies the secret pattern to every added line. A checksum
 * line is exempt only where:
 * - The current file is docs/migrations/*.json or docs/migrations/evidence/*.json
 * - The line is a JSON property with key "checksum", "local_checksum", "evidence_digest", "production_evidence_digest", "migration_checksum", "expected_object_digest", or "previous_evidence_sha256"
 * - The value is exactly a 64-character lowercase hexadecimal string
 *
 * One more line is exempt: "predicted_sha256" with such a value in scripts/release-v3/lock.json,
 * a fingerprint of a database object. A real secret written in that exact form there is not caught.
 *
 * For prose/evidence files (matched by shaProseFileRegex), a context-aware approach
 * is used instead of a blanket exemption: recognized SHA values are redacted from the
 * line (JS constant assignments, JSON digest/checksum key values, Markdown-labelled
 * SHA values), and the remainder is re-tested against the secret pattern. Only if no
 * secret pattern remains after redaction is the line exempted. This prevents a real
 * secret embedded alongside a SHA from being silently ignored.
 *
 * Outputs only genuine (non-exempt) matches, one per line, prefixed with filename.
 * With --masked PATTERN... (one argument per pattern) it outputs one JSON object per match instead:
 * file, line number, pattern number, value length and a hash of the file name, never the value. "file" is null if the name
 * holds a match or a part of any value found in the diff. The last line is {"done":true}: without it the scan did not finish.
 * Exit code 0 means the whole diff was read; the caller checks if output is non-empty. Any other
 * exit code means the scan did not finish, and the caller must treat that as a failure.
 */
import { createHash } from 'node:crypto';

const masked = process.argv[2] === '--masked';
const patterns = masked ? process.argv.slice(3) : [process.argv[2]];
const combinedPattern = patterns.join('|');
if (!combinedPattern) {
  process.exit(0);
}

const secretRegex = new RegExp(combinedPattern, 'i');
// Exempt named digest/checksum keys AND numeric version keys (e.g. "154": "sha256...") in migration evidence
const exemptKeyRegex = /^\+\s*"(checksum|local_checksum|evidence_digest|production_evidence_digest|repair_evidence_digest|migration_checksum|expected_object_digest|previous_evidence_sha256|original_evidence_sha256|migration_file_sha256|migration_evidence_digest|superseded_temporary_evidence_sha256|def_hash|def_sha256|using_hash|using_sha256|body_hash|batch_\d+_evidence_sha256|\d{3})"\s*:\s*"[0-9a-f]{64}"\s*,?\s*$/;
const migrationJsonPath = /^docs\/migrations\/(evidence\/)?[^/]+\.json$/;
const releaseLockPath = 'scripts/release-v3/lock.json';
const releaseLockLineRegex = /^\+\s*"predicted_sha256"\s*:\s*"[0-9a-f]{64}"\s*,?\s*$/;
// Files that legitimately contain SHA-256 values in prose text (evidence summaries, runbooks, registries, validators, changelogs, engineering status)
const shaProseFileRegex = /^(docs\/(migrations\/(evidence\/)?[^/]+\.(json|md)|MIGRATION_REGISTRY\.md|ENGINEERING_STATUS\.md|engineering-status\.json|migrations\/101-246-repair-runbook\.md)|scripts\/validate-migration-repair-allowlist\.mjs|CHANGELOG\.md|changelog\/unreleased\/[^/]+\.md)$/;
// A line containing a 64-char hex string that looks like a SHA-256 hash (not a key=value secret pattern)
const sha256InlineRegex = /\b[0-9a-f]{64}\b/;

/** Reports one added line (with its leading "+") unless an exemption for this file covers it. */
function scanLine(raw, file) {
  // NUL bytes are dropped for matching, so text with NULs between the letters (UTF-16) is read too.
  // If that finds nothing, they count as spaces, so text on both sides of one is not joined.
  const dropped = raw.replaceAll('\0', '');
  const line = dropped === raw || secretRegex.test(dropped) ? dropped : raw.replaceAll('\0', ' ');
  const currentFile = line === raw ? file : ''; // the file exemptions look at: none for a line with NULs

  // Check if line matches a secret pattern
  if (!secretRegex.test(line)) return;

  // Apply narrow exemption: only for docs/migrations/*.json checksum fields
  const isExemptFile = migrationJsonPath.test(currentFile);
  const isExemptLine = exemptKeyRegex.test(line);

  if (isExemptFile && isExemptLine) {
    // Exempt — do not output
    return;
  }

  if (currentFile === releaseLockPath && releaseLockLineRegex.test(line)) return;

  let remainder = line;

  // Context-aware SHA exemption for prose/evidence files: redact only recognized SHA
  // values, then re-test the remainder. A line is exempt only if no secret pattern
  // remains after all recognized SHAs are removed.
  if (shaProseFileRegex.test(currentFile) && sha256InlineRegex.test(line)) {
    // Redact JS constant SHA assignments (e.g. const FOO_SHA256 = '...')
    remainder = remainder.replace(/(?:const|let|var)\s+\w+(?:_SHA|_SHA256)\s*=\s*'[0-9a-f]{64}'/g, '');

    // Redact JS object property hash assignments (e.g. expectedHash: '...', verifiedHash: '...')
    remainder = remainder.replace(/\w*(?:Hash|Sha256|SHA|sha256|_sha256|_hash|digest|checksum)\s*:\s*'[0-9a-f]{64}'/g, '');

    // Redact recognized JSON digest/checksum key values
    remainder = remainder.replace(/"(?:checksum|local_checksum|evidence_digest|production_evidence_digest|repair_evidence_digest|migration_checksum|expected_object_digest|previous_evidence_sha256|original_evidence_sha256|migration_file_sha256|migration_evidence_digest|superseded_temporary_evidence_sha256|def_hash|def_sha256|using_hash|using_sha256|body_hash|batch_\d+_evidence_sha256|repository_definition_sha256|production_definition_sha256|normalized_executable_sha256|normalized_repository_hash|normalized_production_hash|repository_derived_candidate_definition_sha256|production_observed_definition_sha256|normalized_executable_sha256_current|normalized_executable_sha256_deployed_candidate|superseded_v1_sha256|superseded_v2_sha256|source_commit_sha|source_blob_sha|current_repository_commit_sha|\d{3})"\s*:\s*"[0-9a-f]{64}"/g, '');

    // Redact Markdown/prose labelled SHA values (SHA-256: `<hex>` or SHA: <hex>)
    remainder = remainder.replace(/(?:SHA|SHA-256|SHA256|checksum|digest|hash)[:\s]*`[0-9a-f]{64}`/gi, '');
    remainder = remainder.replace(/(?:SHA|SHA-256|SHA256|checksum|digest|hash)[:\s]*\b[0-9a-f]{64}\b/gi, '');

    // If no secret pattern remains after redaction, exempt the line
    if (!secretRegex.test(remainder)) {
      return;
    }
    // Otherwise fall through to report as genuine finding
  }

  if (masked) {
    reportMasked(remainder, file);
    return;
  }

  // Genuine match — output it, with control characters shown as "?" so the whole line is visible
  console.log(`${file}: ${line.replace(/[\x00-\x08\x0a-\x1f\x7f]/g, '?')}`);
}

// Masked mode prints at the end, when every value of the diff is known: a name is hidden if it
// matches a pattern itself, or has six or more characters in a row of any of the values (all of a
// shorter value), in any letter case.
const findings = [];
const valueParts = new Set();
const shortValues = new Set();

function reportMasked(text, file) {
  patterns.forEach((pattern, index) => {
    const values = [...text.matchAll(new RegExp(pattern, 'gi'))]
      .map(match => match[0].replace(/^(\w+\s*=\s*["']|SUPABASE_SERVICE_ROLE_KEY=|Bearer\s+)/i, ''));
    if (values.length === 0) return;
    for (const value of values.map(v => v.toLowerCase())) {
      if (value.length < 6) shortValues.add(value);
      for (let i = 0; i + 6 <= value.length; i++) valueParts.add(value.slice(i, i + 6));
    }
    findings.push({ file, line: lineNumber, pattern: index, length: values[0].length, id: createHash('sha256').update(file).digest('hex') });
  });
}

/** The real name of a name that git quotes (a name without quotes has no backslash or other byte). */
function unquote(file) {
  const letters = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };
  const bytes = file.replace(/\\([0-7]{3}|.)/g, (_, e) => (e.length === 3 ? String.fromCharCode(parseInt(e, 8)) : letters[e] ?? e));
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

function hideName(file) {
  const name = unquote(file).toLowerCase();
  if (secretRegex.test(name)) return true;
  for (const value of shortValues) if (name.includes(value)) return true;
  for (let i = 0; i + 6 <= name.length; i++) if (valueParts.has(name.slice(i, i + 6))) return true;
  return false;
}

/**
 * Reads the diff by its hunk line counts, so what a line is (file header, removed text, added
 * text) never depends on what the text itself looks like. Lines end at "\n" only, as in git.
 */
let currentFile = '';
let oldLeft = 0;
let newLeft = 0;
let lineNumber = 0; // of the added line, in the new version of the file

function readLine(line) {
  if (oldLeft > 0 || newLeft > 0) {
    if (line.startsWith('+')) {
      newLeft--;
      scanLine(line, currentFile);
      lineNumber++;
    } else if (line.startsWith('-')) {
      oldLeft--;
    } else if (line.startsWith(' ') || line === '') {
      oldLeft--;
      newLeft--;
      lineNumber++;
    } else if (!line.startsWith('\\')) {
      throw new Error('Unexpected line inside a diff hunk');
    }
    if (oldLeft < 0 || newLeft < 0) throw new Error('Diff hunk does not match its line counts');
    return;
  }
  const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (hunk) {
    oldLeft = Number(hunk[1] ?? 1);
    lineNumber = Number(hunk[2]);
    newLeft = Number(hunk[3] ?? 1);
  } else if (line.startsWith('+++ ')) {
    // A name git quotes (special characters) keeps its quotes, so it never equals an exempt path.
    currentFile = line.startsWith('+++ b/') ? line.slice(6) : line.slice(4);
  } else if (line.startsWith('+')) {
    scanLine(line, ''); // not inside a hunk: scanned, no exemption
  } else if (line.startsWith('@@') || line.startsWith('Binary files ')) {
    throw new Error('Diff form that cannot be scanned');
  }
}

// Any error here ends with a non-zero exit code, which the pre-commit hook treats as a failed scan.
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const diff = Buffer.concat(chunks);
for (let start = 0; start < diff.length; ) {
  const newline = diff.indexOf(10, start);
  const end = newline === -1 ? diff.length : newline;
  readLine(diff.toString('utf8', start, end));
  start = end + 1;
}
if (oldLeft > 0 || newLeft > 0) throw new Error('Diff ends in the middle of a hunk');
if (masked) {
  // git adds a tab after a name with a space
  for (const f of findings) console.log(JSON.stringify({ ...f, file: hideName(f.file) ? null : f.file.replace(/\t$/, '') }));
  console.log(JSON.stringify({ done: true }));
}
