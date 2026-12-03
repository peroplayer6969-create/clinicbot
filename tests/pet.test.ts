import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSystemPrompt, parseAiResponse } from '../src/ai';
import { __setSheetsApiForTests, appendPetBooking, type SheetsApiLike } from '../src/sheets';

describe('pet_boarding mode', () => {
  afterEach(() => {
    process.env.BOT_NICHE = 'clinic';
    __setSheetsApiForTests(null);
  });

  it('uses the pet persona and business facts in the system prompt', () => {
    process.env.BOT_NICHE = 'pet_boarding';
    const prompt = buildSystemPrompt({}, [], [{ role: 'user', content: 'Hello' }]);
    expect(prompt).toContain('Second Home Dog Boarding And Grooming');
    expect(prompt).toContain('HSR Layout');
    expect(prompt).toContain('Kudlu');
    expect(prompt).toContain('₹600');
    expect(prompt).toContain('cage-free');
    expect(prompt).not.toContain('dental clinic');
  });

  it('keeps the original clinic persona available', () => {
    process.env.BOT_NICHE = 'clinic';
    const prompt = buildSystemPrompt({ clinic_name: 'Smile Dental' }, [], []);
    expect(prompt).toContain('dental clinic');
    expect(prompt).toContain('Smile Dental');
  });

  it('parses pet booking details out of Gemini JSON', () => {
    process.env.BOT_NICHE = 'pet_boarding';
    const decision = parseAiResponse(
      JSON.stringify({
        reply: 'Great, almost there!',
        needsHuman: false,
        intent: 'booking',
        booking: null,
        petBooking: {
          petParentName: 'Prakash',
          dogNameBreed: 'Husky, Simba',
          service: 'Overnight Dog Boarding',
          branch: 'HSR Layout',
          checkInDate: '2026-12-10',
          checkOutDate: '2026-12-12',
          notes: 'Pet Taxi pickup',
          confirmed: false,
        },
      }),
    );

    expect(decision.booking).toBeNull();
    expect(decision.petBooking).toMatchObject({
      petParentName: 'Prakash',
      dogNameBreed: 'Husky, Simba',
      service: 'Overnight Dog Boarding',
      branch: 'HSR Layout',
      checkInDate: '2026-12-10',
      checkOutDate: '2026-12-12',
      notes: 'Pet Taxi pickup',
      confirmed: false,
    });
  });

  it('writes a pet booking to Bookings!A:I in the exact column order', async () => {
    const append = vi.fn(async () => ({}));
    const api: SheetsApiLike = {
      spreadsheets: {
        values: {
          get: vi.fn(async () => ({ data: { values: [] } })),
          update: vi.fn(async () => ({})),
          append,
        },
      },
    };
    __setSheetsApiForTests(api);

    const ok = await appendPetBooking({
      timestamp: '2026-12-03T10:00:00.000Z',
      petParentName: 'Prakash',
      whatsappNumber: '918310569703',
      dogNameBreed: 'Husky Simba',
      service: 'Overnight Dog Boarding',
      branch: 'HSR Layout (Primary)',
      checkInDate: '2026-12-10',
      checkOutDate: '2026-12-12',
      notes: 'Pet Taxi pickup',
    });

    expect(ok).toBe(true);
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        range: 'Bookings!A:I',
        requestBody: {
          values: [
            [
              '2026-12-03T10:00:00.000Z',
              'Prakash',
              '918310569703',
              'Husky Simba',
              'Overnight Dog Boarding',
              'HSR Layout (Primary)',
              '2026-12-10',
              '2026-12-12',
              'Pet Taxi pickup',
            ],
          ],
        },
      }),
    );
  });
});
