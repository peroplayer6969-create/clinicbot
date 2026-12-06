import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/sheets', () => ({
  getClinicInfo: vi.fn(async () => ({
    clinic_name: 'Smile Dental',
    address: '123 Main Street',
    phone: '912222222222',
  })),
  getFreeSlots: vi.fn(async () => [{ date: '2027-01-10', time: '10:00' }]),
  getPetBusinessInfo: vi.fn(async () => ({ info: {}, branches: [], services: [] })),
}));

vi.mock('../src/db', () => ({
  getRecent: vi.fn(() => []),
}));

import { aiProvider, generateDecision } from '../src/ai';

interface CapturedCall {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

const calls: CapturedCall[] = [];

function mockFetchJson(content: unknown): void {
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url: String(url), init: init ?? {}, body });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ choices: [{ message: { content } }] }),
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
}

const DECISION_JSON = JSON.stringify({
  reply: 'We are open Mon-Sat, 10am-8pm.',
  needsHuman: false,
  intent: 'faq',
  booking: null,
});

describe('AI provider selection', () => {
  beforeEach(() => {
    calls.length = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('defaults to gemini and only accepts openrouter/deepseek overrides', () => {
    vi.stubEnv('AI_PROVIDER', '');
    expect(aiProvider()).toBe('gemini');
    vi.stubEnv('AI_PROVIDER', 'openrouter');
    expect(aiProvider()).toBe('openrouter');
    vi.stubEnv('AI_PROVIDER', 'DeepSeek');
    expect(aiProvider()).toBe('deepseek');
    vi.stubEnv('AI_PROVIDER', 'something-else');
    expect(aiProvider()).toBe('gemini');
  });

  it('routes through OpenRouter with DeepSeek reasoning disabled', async () => {
    vi.stubEnv('AI_PROVIDER', 'openrouter');
    vi.stubEnv('OPENROUTER_API_KEY', 'or-test-key');
    vi.stubEnv('OPENROUTER_MODEL', 'deepseek/deepseek-v4.1-flash-1017');
    mockFetchJson(DECISION_JSON);

    const decision = await generateDecision('919876543210', 'What are your timings?');

    expect(decision.reply).toBe('We are open Mon-Sat, 10am-8pm.');
    expect(decision.intent).toBe('faq');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer or-test-key');
    expect(calls[0].body.model).toBe('deepseek/deepseek-v4.1-flash-1017');
    expect(calls[0].body.response_format).toEqual({ type: 'json_object' });
    expect(calls[0].body.reasoning).toEqual({ enabled: false });
    const messages = calls[0].body.messages as Array<{ role: string; content: string }>;
    expect(messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(messages[0].content).toContain('Smile Dental');
    expect(messages[1].content).toBe('What are your timings?');
  });

  it('disables reasoning on the openrouter/free router too', async () => {
    // Free-router reasoning models can burn the whole token budget thinking
    // (finish_reason=length, empty content) unless reasoning is disabled.
    vi.stubEnv('AI_PROVIDER', 'openrouter');
    vi.stubEnv('OPENROUTER_MODEL', 'openrouter/free');
    mockFetchJson(DECISION_JSON);

    await generateDecision('919876543210', 'Hello');

    expect(calls[0].body.model).toBe('openrouter/free');
    expect(calls[0].body.reasoning).toEqual({ enabled: false });
  });

  it('retries once when the provider returns empty content', async () => {
    vi.stubEnv('AI_PROVIDER', 'openrouter');
    let attempts = 0;
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
      attempts += 1;
      const first = attempts === 1;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            model: 'some/free-model',
            choices: [
              {
                finish_reason: first ? 'length' : 'stop',
                message: { content: first ? null : DECISION_JSON },
              },
            ],
          }),
      } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    const decision = await generateDecision('919876543210', 'HI');

    expect(decision.reply).toBe('We are open Mon-Sat, 10am-8pm.');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('routes through DeepSeek direct with thinking disabled', async () => {
    vi.stubEnv('AI_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'ds-test-key');
    vi.stubEnv('DEEPSEEK_MODEL', 'deepseek-flash');
    mockFetchJson(DECISION_JSON);

    const decision = await generateDecision('919876543210', 'What are your timings?');

    expect(decision.reply).toContain('Mon-Sat');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.deepseek.com/chat/completions');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer ds-test-key');
    expect(calls[0].body.model).toBe('deepseek-flash');
    expect(calls[0].body.thinking).toEqual({ type: 'disabled' });
  });

  it('falls back to the holding reply when the provider returns HTTP error', async () => {
    vi.stubEnv('AI_PROVIDER', 'openrouter');
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 429,
      text: async () => '{"error":"rate limited"}',
    }) as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);

    const decision = await generateDecision('919876543210', 'Hello');

    expect(decision.needsHuman).toBe(true);
    expect(decision.intent).toBe('other');
    expect(decision.reply.toLowerCase()).toContain('staff');
  });

  it('short-circuits emergencies before any provider call', async () => {
    vi.stubEnv('AI_PROVIDER', 'openrouter');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const decision = await generateDecision('919876543210', 'I have severe pain and bleeding');

    expect(decision.needsHuman).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
