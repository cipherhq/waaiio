import { beforeEach, it, expect, vi } from 'vitest';
import { createHmac } from 'node:crypto';
const m = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('./public-destination', () => ({ sendPublicWebhook: m.send }));
import { dispatchWebhook } from './dispatcher';
import { encryptWebhookSecret } from './secret';

const KEY = 'b'.repeat(64);
beforeEach(() => { vi.clearAllMocks(); vi.stubEnv('WEBHOOK_SECRET_ENCRYPTION_KEY', KEY); });

function client(stored: string | null = encryptWebhookSecret('secret'), failureCount = 2) {
  const insert = vi.fn().mockResolvedValue({});
  const updateEq = vi.fn().mockResolvedValue({});
  const update = vi.fn(() => ({ eq: updateEq }));
  const select = vi.fn();
  const rows = [{ id: 'endpoint', url: 'https://example.com', secret: stored, events: ['event.created'], is_active: true, failure_count: failureCount }];
  // Chain must preserve the selected query across both scope predicates.
  const from = vi.fn((table: string) => {
    const chain = { eq: vi.fn(() => chain), then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: rows }).then(resolve) };
    select.mockReturnValue(chain);
    return table === 'webhook_deliveries' ? { insert } : { select, update };
  });
  return { service: { from } as unknown as Parameters<typeof dispatchWebhook>[0], insert, update, select };
}

it('signs the timestamp and body together and sends the timestamp header', async () => {
  const c = client();
  m.send.mockResolvedValue({ status: 204, text: '' });
  const before = Math.floor(Date.now() / 1000);
  await dispatchWebhook(c.service, 'business', 'event.created', { id: 'event' });
  const [url, headers, body] = m.send.mock.calls[0];
  expect(url).toBe('https://example.com');
  expect(JSON.parse(body)).toMatchObject({ event: 'event.created', data: { id: 'event' } });
  const ts = headers['X-Webhook-Timestamp'];
  expect(Number(ts)).toBeGreaterThanOrEqual(before);
  expect(headers['X-Webhook-Signature']).toBe(`v1=${createHmac('sha256', 'secret').update(`${ts}.${body}`).digest('hex')}`);
  // The body-only signature is no longer sent.
  expect(headers['X-Webhook-Signature']).not.toContain(createHmac('sha256', 'secret').update(body).digest('hex'));
  expect(c.insert).toHaveBeenCalledWith(expect.objectContaining({ success: true, response_status: 204 }));
  expect(c.update).toHaveBeenCalledWith(expect.objectContaining({ failure_count: 0 }));
});

it('selects failure_count and increments it on a failed delivery', async () => {
  const c = client(undefined, 2);
  m.send.mockResolvedValue({ status: 500, text: 'no' });
  await dispatchWebhook(c.service, 'business', 'event.created', {});
  expect(c.select).toHaveBeenCalledWith(expect.stringContaining('failure_count'));
  expect(c.update).toHaveBeenCalledWith(expect.objectContaining({ failure_count: 3 }));
});

it.each([
  ['a legacy plain secret', 'f'.repeat(64)],
  ['no secret', null],
])('never sends unsigned: %s is recorded as a failed delivery', async (_label, stored) => {
  const c = client(stored as string | null, 0);
  await dispatchWebhook(c.service, 'business', 'event.created', {});
  expect(m.send).not.toHaveBeenCalled();
  expect(c.insert).toHaveBeenCalledWith(expect.objectContaining({ success: false, response_status: null }));
  expect(c.update).toHaveBeenCalledWith(expect.objectContaining({ failure_count: 1 }));
});

it('never sends when the key is missing', async () => {
  const c = client();
  vi.stubEnv('WEBHOOK_SECRET_ENCRYPTION_KEY', '');
  await dispatchWebhook(c.service, 'business', 'event.created', {});
  expect(m.send).not.toHaveBeenCalled();
});

it('records blocked destination as failed without escaping caller', async () => {
  const c = client();
  m.send.mockRejectedValue(new Error('Webhook destination is not public'));
  await expect(dispatchWebhook(c.service, 'business', 'event.created', {})).resolves.toBeUndefined();
  expect(c.insert).toHaveBeenCalledWith(expect.objectContaining({ success: false, response_status: null }));
});
