import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import robotsParser from 'robots-parser';
import { validateWebhookDestination } from '@/lib/webhooks/public-destination';

export const CATALOG_LIMITS = { pages: 5, candidates: 50, redirects: 3, htmlBytes: 2 * 1024 * 1024,
  robotsBytes: 64 * 1024, imageBytes: 5 * 1024 * 1024, requestMs: 10_000, crawlMs: 45_000 } as const;
const AGENT = 'WaaiioCatalogue/1.0';
type Resource = { url: string; status: number; contentType: string; body: Buffer };
export class CatalogSourceError extends Error {}
export function catalogUrl(value: string, hostname?: string, base?: string): URL {
  let url: URL;
  try { url = new URL(value, base); } catch { throw new CatalogSourceError('Enter a public website URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || value.length > 2048 || url.href.length > 2048 || (hostname && url.hostname !== hostname)) {
    throw new CatalogSourceError('Only public HTTP(S) URLs on the merchant website are supported.');
  }
  url.hash = '';
  return url;
}
function abortError() { return new CatalogSourceError('The website request timed out.'); }
async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop: () => void = () => {};
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      stop = () => reject(abortError());
      if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', stop); }
}
async function pause(ms: number, signal: AbortSignal) {
  if (ms <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await abortable(new Promise<void>(resolve => { timer = setTimeout(resolve, ms); }), signal); }
  finally { if (timer) clearTimeout(timer); }
}

/** Every hop pins the validated public DNS address; source headers/cookies are never forwarded. */
async function readHop(url: URL, bytes: number, signal: AbortSignal) {
  let destination: Awaited<ReturnType<typeof validateWebhookDestination>>;
  try { destination = await abortable(validateWebhookDestination(url.href), signal); }
  catch { throw new CatalogSourceError('Could not fetch this website safely.'); }
  return new Promise<Resource & { location?: string }>((resolve, reject) => {
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const request = transport(url, {
      method: 'GET', agent: false, signal,
      headers: { 'User-Agent': AGENT, Accept: 'text/html,application/json,text/plain,image/*',
        'Accept-Encoding': 'identity' },
      lookup: (_host, options, callback) => {
        if (typeof options === 'object' && options.all) {
          callback(null, [{ address: destination.address, family: destination.family }]);
        } else callback(null, destination.address, destination.family);
      },
    }, response => {
      const status = response.statusCode || 0;
      const contentType = (response.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if ([301,302,303,307,308].includes(status)) {
        const location = response.headers.location;
        response.destroy();
        resolve({ url: url.href, status, contentType, body: Buffer.alloc(0), location });
        return;
      }
      const encoding = response.headers['content-encoding'];
      if ((encoding && encoding !== 'identity') || Number(response.headers['content-length']) > bytes) {
        response.destroy(); reject(new CatalogSourceError('The website response exceeds the supported limits.')); return;
      }
      const chunks: Buffer[] = []; let received = 0;
      response.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > bytes) {
          response.destroy(); reject(new CatalogSourceError('The website response exceeds the supported limits.'));
        } else chunks.push(Buffer.from(chunk));
      });
      response.on('end', () => resolve({ url: url.href, status, contentType, body: Buffer.concat(chunks) }));
      response.on('error', () => reject(new CatalogSourceError('The website response was interrupted.')));
    });
    request.on('error', () => reject(new CatalogSourceError(signal.aborted ? 'The website request timed out.' : 'Could not reach this website.')));
    request.end();
  });
}

export function createCatalogFetcher(source: string, signal: AbortSignal) {
  const initial = catalogUrl(source);
  const rules = new Map<string, Promise<ReturnType<typeof robotsParser>>>();
  let lastRead = 0;
  async function raw(value: string, bytes: number, obeyRobots: boolean): Promise<Resource> {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(CATALOG_LIMITS.requestMs)]);
    let url = catalogUrl(value, initial.hostname);
    for (let hop = 0; hop <= CATALOG_LIMITS.redirects; hop++) {
      if (obeyRobots) {
        const robots = await forOrigin(url.origin);
        if (robots.isAllowed(url.href, AGENT) !== true) throw new CatalogSourceError('This website does not permit importing that page.');
        const delay = Math.max(250, (robots.getCrawlDelay(AGENT) || 0) * 1000);
        if(!Number.isFinite(delay)||delay>CATALOG_LIMITS.requestMs) throw new CatalogSourceError('This website requires a crawl delay beyond the import time limit.');
        await pause(delay - (Date.now() - lastRead), requestSignal);
      }
      const response = await readHop(url, bytes, requestSignal);
      lastRead = Date.now();
      if (![301,302,303,307,308].includes(response.status)) return response;
      if (!response.location || hop === CATALOG_LIMITS.redirects) throw new CatalogSourceError('The website redirected too many times.');
      url = catalogUrl(response.location, initial.hostname, url.href);
    }
    throw new CatalogSourceError('The website redirected too many times.');
  }
  function forOrigin(origin: string) {
    if (!rules.has(origin)) rules.set(origin, (async () => {
      const robotsUrl = origin + '/robots.txt';
      const response = await raw(robotsUrl, CATALOG_LIMITS.robotsBytes, false);
      if ([404,410].includes(response.status)) return robotsParser(robotsUrl, '');
      if (response.status !== 200 || !['text/plain',''].includes(response.contentType)) {
        throw new CatalogSourceError('Could not verify this website’s robots.txt permission.');
      }
      return robotsParser(robotsUrl, response.body.toString('utf8'));
    })());
    return rules.get(origin)!;
  }
  return {
    hostname: initial.hostname,
    async page(value: string) {
      const response = await raw(value, CATALOG_LIMITS.htmlBytes, true);
      if (response.status !== 200 || !['text/html','application/xhtml+xml','application/json','application/ld+json'].includes(response.contentType)) {
        throw new CatalogSourceError('This page could not be read as a catalogue.');
      }
      return response;
    },
    async image(value: string) {
      const response = await raw(value, CATALOG_LIMITS.imageBytes, true);
      if (response.status !== 200 || !response.contentType.startsWith('image/')) {
        throw new CatalogSourceError('This image could not be imported. Replace or remove it before retrying this item.');
      }
      return response;
    },
  };
}
