import { describe, expect, it } from 'vitest';
import {
  buildClinicSystemPrompt,
  buildSystemPrompt,
  CLINIC_HANDOFF_RULE,
  CLINIC_OFFTOPIC_REPLY,
  CLINIC_SCOPE_RULE,
  detectEmergency,
  parseAiResponse,
} from '../src/ai';
import { isOptedOut, setOptedOut } from '../src/db';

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

  it('hard-scopes the clinic prompt and includes the off-topic refusal', () => {
    const prompt = buildClinicSystemPrompt({ clinic_name: 'Smile Dental' }, [], []);
    expect(prompt).toContain(CLINIC_SCOPE_RULE);
    expect(prompt).toContain(CLINIC_OFFTOPIC_REPLY);
    expect(prompt).toContain(CLINIC_HANDOFF_RULE);
  });

  it('opts a phone out of automated replies', () => {
    const phone = '919555555551';
    setOptedOut(phone, true);
    expect(isOptedOut(phone)).toBe(true);
    setOptedOut(phone, false);
    expect(isOptedOut(phone)).toBe(false);
  });
});
