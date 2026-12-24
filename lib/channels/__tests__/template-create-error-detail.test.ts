/**
 * Issue #1343: Meta rejects six templates with a bare "Invalid parameter".
 *
 * The reason is carried by error_user_title / error_user_msg and the code pair,
 * so these tests pin that every one of those fields survives a failed create —
 * bounded, with control characters and credential-shaped runs removed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  provisionTemplates,
  templateCreateFailureDetail,
  templateCreateFailureSummary,
} from '@/lib/channels/provision-templates';

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const WABA = '1111';
const TOKEN = 'synthetic-provisioning-key';

/** The shape Meta actually returns for a rejected template create. */
const metaRejection = (over: Record<string, unknown> = {}) => ({
  error: {
    message: 'Invalid parameter',
    type: 'OAuthException',
    code: 100,
    error_subcode: 2388043,
    error_user_title: 'Template Category Is Incorrect',
    error_user_msg: 'The template category does not match the template content. Choose MARKETING instead.',
    fbtrace_id: 'AbCdEf123456',
    ...over,
  },
});

describe('templateCreateFailureDetail — Meta diagnostics survive a bare "Invalid parameter"', () => {
  it('keeps every named field instead of only the first truthy one', () => {
    const detail = templateCreateFailureDetail(metaRejection());
    expect(detail).toEqual({
      message: 'Invalid parameter',
      type: 'OAuthException',
      code: 100,
      subcode: 2388043,
      userTitle: 'Template Category Is Incorrect',
      userMessage: 'The template category does not match the template content. Choose MARKETING instead.',
      traceId: 'AbCdEf123456',
    });
  });

  it('summarises the user message and the code pair, not just "Invalid parameter"', () => {
    const summary = templateCreateFailureSummary(templateCreateFailureDetail(metaRejection()));
    expect(summary).toContain('Invalid parameter');
    expect(summary).toContain('Template Category Is Incorrect');
    expect(summary).toContain('Choose MARKETING instead.');
    expect(summary).toContain('code 100');
    expect(summary).toContain('subcode 2388043');
  });

  it('keeps the message alone when Meta sends nothing else', () => {
    const detail = templateCreateFailureDetail({ error: { message: 'Invalid parameter' } });
    expect(detail).toEqual({ message: 'Invalid parameter' });
    expect(templateCreateFailureSummary(detail)).toBe('Invalid parameter');
  });

  it('bounds the length of provider text', () => {
    const detail = templateCreateFailureDetail(metaRejection({ error_user_msg: 'the category is wrong. '.repeat(400) }));
    expect(detail.userMessage!.length).toBeLessThanOrEqual(303);
    expect(detail.userMessage!.endsWith('...')).toBe(true);
  });

  it('removes credential-shaped runs and control characters', () => {
    const token = `EAA${'b'.repeat(120)}`;
    const detail = templateCreateFailureDetail(metaRejection({
      error_user_msg: `Rejected for request with token ${token}\n\tsent at 10:00`,
    }));
    expect(detail.userMessage).not.toContain(token);
    expect(detail.userMessage).toContain('[REDACTED]');
    expect(detail.userMessage).toBe('Rejected for request with token [REDACTED] sent at 10:00');
  });

  it('drops a code or subcode outside the bounded numeric range', () => {
    const detail = templateCreateFailureDetail(metaRejection({ code: 0, error_subcode: '2388043' }));
    expect(detail.code).toBeUndefined();
    expect(detail.subcode).toBeUndefined();
    expect(detail.userMessage).toBeDefined();
  });

  it('falls back to a bounded view of an unrecognised response', () => {
    const detail = templateCreateFailureDetail({ unexpected: 'a new shape from Meta. '.repeat(400) });
    expect(detail.message).toBeUndefined();
    expect(detail.raw).toBeDefined();
    expect(detail.raw!.length).toBeLessThanOrEqual(303);
    expect(templateCreateFailureSummary(detail)).toBe(detail.raw);
  });

  it('reports Unknown only when there is genuinely nothing to report', () => {
    expect(templateCreateFailureSummary(templateCreateFailureDetail(undefined))).toBe('Unknown');
  });
});

describe('provisionTemplates records Meta detail for a rejected create', () => {
  let createBodies: string[];

  beforeEach(() => {
    createBodies = [];
    vi.stubEnv('META_GRAPH_API_VERSION', 'v22.0');
    vi.stubGlobal('fetch', vi.fn(async (input: string, opts?: RequestInit) => {
      if ((opts?.method || 'GET') === 'POST') {
        createBodies.push(String(opts?.body));
        return new Response(JSON.stringify(metaRejection()), { status: 400 });
      }
      return Response.json({ data: [] });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

  it('surfaces the user message, title and code pair rather than a bare "Invalid parameter"', async () => {
    const result = await provisionTemplates(WABA, TOKEN);
    expect(createBodies.length).toBeGreaterThan(0);

    const failure = result.errors.find(e => e.name === 'booking_confirmation');
    expect(failure).toBeDefined();
    expect(failure!.error).toContain('Template Category Is Incorrect');
    expect(failure!.error).toContain('Choose MARKETING instead.');
    expect(failure!.error).toContain('subcode 2388043');
    expect(failure!.details).toMatchObject({
      httpStatus: 400,
      message: 'Invalid parameter',
      userTitle: 'Template Category Is Incorrect',
      code: 100,
      subcode: 2388043,
      traceId: 'AbCdEf123456',
    });
  });

  it('logs the detail and never the provisioning credential', async () => {
    const { logger } = await import('@/lib/logger');
    const result = await provisionTemplates(WABA, TOKEN);

    const logged = (logger.error as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter(c => String(c[0]).includes('booking_confirmation'));
    expect(logged).toHaveLength(1);
    expect(logged[0][1]).toMatchObject({ httpStatus: 400, subcode: 2388043, userTitle: 'Template Category Is Incorrect' });

    const everything = JSON.stringify([result, logged]);
    expect(everything).not.toContain(TOKEN);
  });

  it('leaves the counts and the withheld templates alone', async () => {
    const result = await provisionTemplates(WABA, TOKEN);
    expect(result.created).toBe(0);
    expect(createBodies.some(b => (JSON.parse(b) as { name: string }).name === 'delivery_on_the_way')).toBe(false);
    expect(result.errors.find(e => e.name === 'delivery_on_the_way')?.error)
      .toBe('Automatic template submission requires reviewed copy and category');
  });
});
