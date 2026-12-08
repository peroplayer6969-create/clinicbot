import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPetSystemPrompt, buildSystemPrompt, parseAiResponse } from '../src/ai';
import { isOptedOut, setOptedOut } from '../src/db';
import { PET_HANDOFF_RULE, PET_OFFTOPIC_REPLY, PET_SCOPE_RULE } from '../src/petBusiness';
import {
  __setSheetsApiForTests,
  appendPetBooking,
  getPetBusinessInfo,
  type SheetsApiLike,
} from '../src/sheets';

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
    expect(prompt).toContain('AED 600');
    expect(prompt).not.toContain('₹');
    expect(prompt).toContain('cage-free');
    expect(prompt).not.toContain('dental clinic');
  });

  it('uses Sheet-backed business facts in the prompt', async () => {
    const values: Record<string, string[][]> = {
      'PetInfo!A:B': [
        ['business_name', 'Edited Boarding Home'],
        ['primary_phone', '+91 99999 99999'],
      ],
      'PetBranches!A:E': [
        ['branch_name', 'address', 'hours', 'phones', 'highlights'],
        ['Edited Branch', '1 Test Road', '8 AM - 8 PM', '+91 99999 99999', 'Test highlight'],
      ],
      'PetServices!A:D': [
        ['service_name', 'details', 'price', 'quote_note'],
        ['Pet Day Care', 'Test details', '₹999', 'Exact from sheet'],
      ],
    };
    const api: SheetsApiLike = {
      spreadsheets: {
        values: {
          get: vi.fn(async ({ range }) => ({ data: { values: values[range] ?? [] } })),
          update: vi.fn(async () => ({})),
          append: vi.fn(async () => ({})),
        },
      },
    };
    __setSheetsApiForTests(api);
    const info = await getPetBusinessInfo();

    process.env.BOT_NICHE = 'pet_boarding';
    const prompt = buildSystemPrompt({}, [], [], info);
    expect(prompt).toContain('Edited Boarding Home');
    expect(prompt).toContain('Edited Branch');
    // Sheet price entered in rupees is restamped to AED for display.
    expect(prompt).toContain('AED 999');
    expect(prompt).not.toContain('₹999');
    expect(prompt).toContain('+91 99999 99999');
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

  it('hard-scopes the pet prompt with off-topic refusal and branch handoff phones', () => {
    const prompt = buildPetSystemPrompt([], null);
    expect(prompt).toContain(PET_SCOPE_RULE);
    expect(prompt).toContain(PET_OFFTOPIC_REPLY);
    expect(prompt).toContain(PET_HANDOFF_RULE);
    expect(prompt).toContain('+91 77606 01012');
    expect(prompt).toContain('+91 63643 68438');
    expect(prompt).toContain('NEVER answer general-knowledge questions');
  });

  it('opts a phone out of automated replies in pet mode', () => {
    process.env.BOT_NICHE = 'pet_boarding';
    const phone = '919555555552';
    setOptedOut(phone, true);
    expect(isOptedOut(phone)).toBe(true);
    setOptedOut(phone, false);
    expect(isOptedOut(phone)).toBe(false);
  });
});
