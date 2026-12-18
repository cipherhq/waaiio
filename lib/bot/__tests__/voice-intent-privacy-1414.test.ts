import { describe, expect, it, vi } from 'vitest';

const { create, warn } = vi.hoisted(() => ({ create: vi.fn(), warn: vi.fn() }));
vi.mock('@anthropic-ai/sdk', () => ({ default: class { messages = { create }; } }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ allowed: true }) }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn } }));

import { classifyWithLLM } from '../llm-intent';

function response(keyword: string) {
  return { content: [{ type: 'text', text: JSON.stringify({
    intent: 'booking', entities: { serviceKeywords: [keyword] }, confidence: 0.9, language: 'en',
    semanticFamily: 'service_time_booking', requestedAction: 'create_new',
  }) }] };
}

describe('verified voice intent privacy (#1414)', () => {
  it('does not read or populate the existing typed classification cache', async () => {
    create.mockReset();
    create.mockResolvedValueOnce(response('first voice')).mockResolvedValueOnce(response('first typed')).mockResolvedValueOnce(response('second voice'));
    const input = 'lavender arrangement cache fixture';
    expect((await classifyWithLLM(input, 'salon', true)).entities.serviceKeywords).toEqual(['first voice']);
    expect((await classifyWithLLM(input, 'salon')).entities.serviceKeywords).toEqual(['first typed']);
    expect((await classifyWithLLM(input, 'salon', true)).entities.serviceKeywords).toEqual(['second voice']);
    expect((await classifyWithLLM(input, 'salon')).entities.serviceKeywords).toEqual(['first typed']);
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('omits content-bearing errors for voice while preserving typed diagnostics', async () => {
    warn.mockClear();
    const error = new Error('private fixture transcript');
    create.mockRejectedValue(error);
    await classifyWithLLM('voice error fixture', 'salon', true);
    expect(warn).toHaveBeenLastCalledWith(expect.any(String), 'Voice classification failed');
    await classifyWithLLM('typed error fixture', 'salon');
    expect(warn).toHaveBeenLastCalledWith(expect.any(String), error);
  });
});
