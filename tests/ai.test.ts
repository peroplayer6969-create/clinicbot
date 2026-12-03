import { describe, expect, it } from 'vitest';
import { buildSystemPrompt, detectEmergency, parseAiResponse } from '../src/ai';

describe('AI JSON parsing', () => {
  it('parses a clean JSON decision', () => {
    const decision = parseAiResponse(
      JSON.stringify({
        reply: 'Sure, which slot works?',
        needsHuman: false,
        intent: 'booking',
        booking: { date: '2027-01-10', time: '10:00', name: 'Riya' },
      }),
    );

    expect(decision).toEqual({
      reply: 'Sure, which slot works?',
      needsHuman: false,
      intent: 'booking',
      booking: { date: '2027-01-10', time: '10:00', name: 'Riya' },
      petBooking: null,
    });
  });

  it('strips markdown fences before parsing', () => {
    const decision = parseAiResponse(
      '```json\n{"reply":"Hi","needsHuman":false,"intent":"faq","booking":null}\n```',
    );
    expect(decision.reply).toBe('Hi');
    expect(decision.booking).toBeNull();
  });

  it.each(['', 'not json at all', '{ broken', '[]'])(
    'falls back to a holding message for invalid output %j',
    (raw) => {
      const decision = parseAiResponse(raw);
      expect(decision.needsHuman).toBe(true);
      expect(decision.intent).toBe('other');
      expect(decision.booking).toBeNull();
      expect(decision.reply.toLowerCase()).toContain('staff');
    },
  );
});

describe('safety helpers', () => {
  it('detects emergency keywords case-insensitively', () => {
    for (const text of ['pain', 'BLEEDING', 'swelling', 'fever', 'an accident', 'emergency']) {
      expect(detectEmergency(text)).toBe(true);
    }
    expect(detectEmergency('What are your fees for cleaning?')).toBe(false);
  });

  it('puts clinic data, slots and chat into the system prompt', () => {
    const prompt = buildSystemPrompt(
      { clinic_name: 'Smile Dental', address: '123 Main Street' },
      [{ date: '2027-01-10', time: '10:00' }],
      [{ role: 'user', content: 'Hello' }],
    );
    expect(prompt).toContain('clinic_name: Smile Dental');
    expect(prompt).toContain('123 Main Street');
    expect(prompt).toContain('2027-01-10 10:00');
    expect(prompt).toContain('user: Hello');
    expect(prompt).toContain('Never give medical advice');
  });
});
