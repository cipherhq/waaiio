// Diagnostics for the Release V3 gate (docs/RELEASE_V3_GATE.md "Diagnostics").
//
// Phase markers say where the gate is. When something other than a GateError
// stops it, `reportUnexpected` prints a bounded, redacted block: the phase, the
// error's name/code/status/signal, its message, its cause's name and code, and
// the tail of a child process's stderr. The job log of this public repository
// is world-readable, so every printed string goes through the same pipeline:
// cap → strip control characters → redact → truncate → redact again → prefix.
// The formatter never throws; on any failure it prints the historic line.

export const FALLBACK = 'Release gate stopped on an unexpected error. No automatic rollback.';
const MESSAGE_HEAD = 64 * 1024, STDERR_TAIL = 256 * 1024;
const MESSAGE_CHARS = 500, STDERR_LINES = 40, STDERR_CHARS = 4096, TOTAL_CHARS = 8192;

let current = 'startup';
export const currentPhase = () => current;
// Markers never carry URLs, aliases or environment values; deployment ids are allowed.
export function setPhase(name, log = line => console.log(line)) {
  current = String(name);
  log(`phase: ${current}`);
}

// ---------- the secret set (exact values and their derived forms) ----------
const NAMED = ['VERCEL_TOKEN', 'GITHUB_TOKEN', 'VERCEL_ADMIN_STAGING_BYPASS', 'RELEASE_OBSERVER_PRODUCTION_URL', 'RELEASE_OBSERVER_STAGING_URL', 'RELEASE_OBSERVER_CA_PEM'];
const SECRET_KEY = /TOKEN|SECRET|KEY|PASSWORD|BYPASS|PEM|URL/;
// Public runner values that only look like secrets by name; hiding them would only hurt diagnosis.
const PUBLIC_KEYS = new Set(['GITHUB_SERVER_URL', 'GITHUB_API_URL', 'GITHUB_GRAPHQL_URL']);
const isPublicKey = key => PUBLIC_KEYS.has(key) || key.startsWith('RUNNER_');

export function secretSet(env = {}) {
  const base = [];
  for (const key of NAMED) if (typeof env[key] === 'string') base.push(env[key]);
  for (const [key, value] of Object.entries(env)) if (typeof value === 'string' && value.length >= 12 && SECRET_KEY.test(key) && !isPublicKey(key)) base.push(value);
  const set = new Set();
  // Empty, whitespace-only and short values are never used for exact replacement
  // (an empty needle would match everywhere); the patterns below still apply.
  const keep = value => { if (typeof value === 'string' && value.trim().length > 0 && value.length >= 8) set.add(value); };
  // Needles are normalised like the text they are matched against (stripControl).
  const add = value => { keep(value); if (typeof value === 'string') keep(stripControl(value)); };
  for (const value of base) {
    add(value);
    add(Buffer.from(value, 'utf8').toString('base64'));
    add(encodeURIComponent(value));
    add(JSON.stringify(value).slice(1, -1));
    let url = null;
    try { url = new URL(value); } catch { url = null; }
    if (url) for (const part of [url.username, url.password]) { add(part); try { add(decodeURIComponent(part)); } catch { /* not percent-encoded */ } }
  }
  if (typeof env.GITHUB_TOKEN === 'string' && env.GITHUB_TOKEN) add(Buffer.from(`x-access-token:${env.GITHUB_TOKEN}`, 'utf8').toString('base64'));
  return [...set].sort((a, b) => b.length - a.length);
}

// ---------- patterns ----------
const R = '[redacted]';
const mixed = token => /[0-9]/.test(token) && /[A-Z]/.test(token) && /[a-z]/.test(token);
const exempt = token => /^[0-9a-f]{40}$/.test(token) || /^[0-9a-f]{64}$/.test(token) || /^(dpl_|prj_|team_)/.test(token);
const backstop = token => (mixed(token) && !exempt(token) ? R : token);
const PATTERNS = [
  [/-----BEGIN [^\n-]+-----[\s\S]*?-----END [^\n-]+-----/g, R],
  [/\bAuthorization:\s*\S+(?:[ \t]+\S+)?/gi, `Authorization: ${R}`],
  [/\bBearer\s+\S+/gi, `Bearer ${R}`],
  [/--token(?:=|\s+)\S+/g, `--token ${R}`],
  [/\b([a-z][a-z0-9+.-]*):\/\/[^\s]*@/gi, `$1://${R}@`],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, R],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, R],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, R],
  [/([?&](?:token|access_token|x-vercel-protection-bypass)=)[^&\s]+/gi, `$1${R}`],
  [/(x-vercel-protection-bypass\s*[:=]\s*)\S+/gi, `$1${R}`],
  [/https:\/\/[^\s]*\.vercel\.app\S*/g, '[deployment-url]'],
  [/https:\/\/vercel\.com\/\S+/g, '[deployment-url]'],
  // Backstops for long tokens of unknown origin, each on its own class boundary.
  [/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g, backstop],
  [/(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])/g, backstop],
];

// A PEM marker without its partner (cut by truncation): hide the END line with
// the 30 lines before it, and a BEGIN line with everything after it.
function orphanPem(text) {
  if (!text.includes('-----END ') && !text.includes('-----BEGIN ')) return text;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes('-----BEGIN ')) { for (let j = i; j < lines.length; j++) lines[j] = R; break; }
    if (lines[i].includes('-----END ')) for (let j = Math.max(0, i - 30); j <= i; j++) lines[j] = R;
  }
  return lines.join('\n');
}

export function stripControl(text) {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\t/g, ' ')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
}

export function redact(text, secrets) {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join(R);
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return orphanPem(out);
}

// The full pipeline for one printed field.
export function cleanField(value, secrets, kind) {
  let text, cut;
  if (Buffer.isBuffer(value)) {
    const limit = kind === 'message' ? MESSAGE_HEAD : STDERR_TAIL;
    cut = value.length > limit;
    text = (kind === 'message' ? value.subarray(0, MESSAGE_HEAD) : value.subarray(Math.max(0, value.length - STDERR_TAIL))).toString('utf8');
  } else {
    const s = String(value ?? '');
    cut = s.length > (kind === 'message' ? MESSAGE_HEAD : STDERR_TAIL);
    text = kind === 'message' ? s.slice(0, MESSAGE_HEAD) : s.slice(-STDERR_TAIL);
  }
  // A cap that cut mid-value can leave a fragment of a secret at the cut edge,
  // which exact replacement can no longer match: drop that edge before redacting.
  if (cut) text = dropCutEdge(text, kind);
  text = redact(stripControl(text), secrets);
  if (kind === 'message') {
    if (text.length > MESSAGE_CHARS) {
      text = text.slice(0, MESSAGE_CHARS);
      const lastBreak = Math.max(text.lastIndexOf(' '), text.lastIndexOf('\n'));
      text = `${lastBreak > 0 ? text.slice(0, lastBreak) : ''} [truncated]`;
    }
  } else {
    let lines = text.split('\n');
    while (lines.length && lines.at(-1) === '') lines.pop();
    if (lines.length > STDERR_LINES) lines = lines.slice(-STDERR_LINES);
    text = lines.join('\n');
    if (text.length > STDERR_CHARS) {
      text = text.slice(-STDERR_CHARS);
      const firstBreak = text.indexOf('\n');
      text = firstBreak >= 0 ? text.slice(firstBreak + 1) : '[truncated line]';
    }
  }
  return redact(text, secrets);
}
export function dropCutEdge(text, kind) {
  if (kind === 'message') {
    const m = /\s(?=\S*$)/.exec(text);
    return m ? text.slice(0, m.index) : '';
  }
  const newline = text.indexOf('\n');
  if (newline >= 0) return text.slice(newline + 1);
  const space = text.search(/\s/);
  return space >= 0 ? text.slice(space + 1) : '';
}
const short = (value, secrets) => cleanField(String(value), secrets, 'message').replace(/\n/g, ' ').slice(0, 120);
const prefixed = text => text.split('\n').map(line => `| ${line}`);

export function formatUnexpected(error, env, phase) {
  const secrets = secretSet(env);
  const isObject = error !== null && (typeof error === 'object' || typeof error === 'function');
  const pick = key => (isObject && (typeof error[key] === 'string' || typeof error[key] === 'number') ? error[key] : null);
  const name = isObject ? (typeof error.name === 'string' ? error.name : 'Object') : typeof error;
  let header = `Release gate stopped on an unexpected error during ${short(phase, secrets)}: ${short(name, secrets)}`;
  for (const key of ['code', 'status', 'signal']) { const v = pick(key); if (v !== null) header += ` ${key}=${short(v, secrets)}`; }
  const lines = [header];
  const message = isObject ? error.message : String(error);
  if (message !== undefined && message !== null && message !== '') lines.push('message:', ...prefixed(cleanField(message, secrets, 'message')));
  const cause = isObject && error.cause !== null && typeof error.cause === 'object' ? error.cause : null;
  if (cause) {
    const parts = [];
    if (typeof cause.name === 'string') parts.push(short(cause.name, secrets));
    if (typeof cause.code === 'string' || typeof cause.code === 'number') parts.push(`code=${short(cause.code, secrets)}`);
    if (parts.length) lines.push(`cause: ${parts.join(' ')}`);
  }
  const stderr = isObject ? error.stderr : null;
  if (stderr !== undefined && stderr !== null && (Buffer.isBuffer(stderr) || typeof stderr === 'string') && stderr.length) lines.push('stderr (last lines):', ...prefixed(cleanField(stderr, secrets, 'stderr')));
  let text = lines.join('\n');
  const tail = '\nNo automatic rollback.';
  if (text.length + tail.length > TOTAL_CHARS) text = `${text.slice(0, TOTAL_CHARS - tail.length - 20)}\n| [output capped]`;
  return text + tail;
}

export function reportUnexpected(error, env = process.env) {
  try {
    const text = formatUnexpected(error, env, current);
    return typeof text === 'string' && text ? text : FALLBACK;
  } catch {
    return FALLBACK;
  }
}
