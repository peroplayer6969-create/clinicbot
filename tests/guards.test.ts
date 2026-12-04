import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendText: vi.fn(),
  sendTemplate: vi.fn(),
  setPaused: vi.fn(),
  countBotRepliesSince: vi.fn(),
  getOfferedSlots: vi.fn(),
  generateDecision: vi.fn(),
  handleMessage: vi.fn(),
  markMessageProcessed: vi.fn(),
  bookSlot: vi.fn(),
  getPetDraft: vi.fn(),
  clearPetDraft: vi.fn(),
  appendPetBooking: vi.fn(),
}));

vi.mock('../src/db', () => ({
  addMessage: vi.fn(),
  getRecent: vi.fn(() => []),
  getState: vi.fn(() => ({ bot_paused: false })),
  setPaused: mocks.setPaused,
  getMessageCountSince: vi.fn(() => 0),
  countBotRepliesSince: mocks.countBotRepliesSince,
  getOfferedSlots: mocks.getOfferedSlots,
  incrementOfftopic: vi.fn(() => 0),
  resetOfftopic: vi.fn(),
  saveOfferedSlots: vi.fn(),
  isOptedOut: vi.fn(() => false),
  setOptedOut: vi.fn(),
  markMessageProcessed: mocks.markMessageProcessed,
  getPetDraft: mocks.getPetDraft,
  savePetDraft: vi.fn(),
  clearPetDraft: mocks.clearPetDraft,
}));

vi.mock('../src/whatsapp', () => ({
  sendText: mocks.sendText,
  sendTemplate: mocks.sendTemplate,
}));

vi.mock('../src/sheets', () => ({
  upsertLead: vi.fn(async () => ({ isNew: false, previousStatus: 'contacted' })),
  getLead: vi.fn(async () => null),
  bookSlot: mocks.bookSlot,
  getFreeSlots: vi.fn(async () => []),
  getClinicInfo: vi.fn(async () => ({ phone: '912222222222' })),
  getBookedSlotsForDate: vi.fn(async () => []),
  getLeads: vi.fn(async () => []),
  getPetBusinessInfo: vi.fn(async () => ({ info: {}, branches: [], services: [] })),
  appendPetBooking: mocks.appendPetBooking,
  normalizeSlotDate: (value: string) => String(value ?? '').trim(),
  normalizeSlotTime: (value: string) => String(value ?? '').trim(),
}));

vi.mock('../src/ai', () => ({
  detectEmergency: (value: string) => /\b(pain|bleeding|swelling|fever|accident|emergency)\b/i.test(value),
  detectHumanHandoff: (value: string) => /\b(human|staff|agent|manager|real person|someone else)\b/i.test(value),
  offTopicReply: () => 'I can only help with Second Home Dog Boarding, Daycare, Grooming, Training, and Pet Taxi enquiries. Would you like to check availability or book a slot?',
  generateDecision: mocks.generateDecision,
  holdingReply: () => 'Thanks for your message — our clinic staff will reply shortly.',
  emptyPetBooking: () => ({
    petParentName: '', dogNameBreed: '', service: '', branch: '',
    checkInDate: '', checkOutDate: '', notes: '', confirmed: false,
  }),
  missingPetFields: (booking: { service: string }) => {
    const fields: string[] = ['petParentName', 'dogNameBreed', 'service', 'branch', 'checkInDate'];
    if (/board|overnight|stay/i.test(booking.service)) fields.push('checkOutDate');
    return fields.filter((field) => !(booking as Record<string, unknown>)[field]);
  },
}));

import * as handler from '../src/handler';
import { processWebhook } from '../src/index';

const handleMessage = handler.handleMessage;

const PHONE = '919876543210';

describe('production guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(handler, 'handleMessage').mockImplementation(mocks.handleMessage as never);
    mocks.sendText.mockResolvedValue(true);
    mocks.sendTemplate.mockResolvedValue(false);
    mocks.countBotRepliesSince.mockReturnValue(0);
    mocks.getOfferedSlots.mockReturnValue([]);
    mocks.markMessageProcessed.mockReturnValue(false);
    mocks.getPetDraft.mockReturnValue(null);
    mocks.appendPetBooking.mockResolvedValue(true);
    mocks.generateDecision.mockResolvedValue({
      reply: 'Hello!',
      needsHuman: false,
      intent: 'faq',
      booking: null,
    });
  });

  it('pauses a chatterbox after too many replies', async () => {
    mocks.countBotRepliesSince.mockReturnValue(100);

    await handleMessage({ from: PHONE, text: 'again' });

    expect(mocks.setPaused).toHaveBeenCalledWith(PHONE, true);
    expect(mocks.sendText).toHaveBeenCalledWith(
      PHONE,
      expect.stringContaining('call us directly'),
    );
    expect(mocks.generateDecision).not.toHaveBeenCalled();
  });

  it('does not book an ambiguous confirmation', async () => {
    mocks.getOfferedSlots.mockReturnValue([{ date: '2027-01-10', time: '11:00' }]);
    mocks.generateDecision.mockResolvedValue({
      reply: 'OK',
      needsHuman: false,
      intent: 'booking',
      booking: { date: '2027-01-10', time: '10:00', name: 'A' },
    });

    await handleMessage({ from: PHONE, text: 'yes' });

    expect(mocks.bookSlot).not.toHaveBeenCalled();
    expect(String(mocks.sendText.mock.calls[0][1])).toContain('Which time');
  });

  it('does not replace a normal pet FAQ answer with a booking question', async () => {
    process.env.BOT_NICHE = 'pet_boarding';
    mocks.generateDecision.mockResolvedValue({
      reply: 'We offer day care, boarding, grooming and more!',
      needsHuman: false,
      intent: 'faq',
      booking: null,
      petBooking: {
        petParentName: '', dogNameBreed: '', service: '', branch: '',
        checkInDate: '', checkOutDate: '', notes: '', confirmed: false,
      },
    });

    await handleMessage({ from: PHONE, text: 'What services do you offer?' });

    expect(String(mocks.sendText.mock.calls[0][1])).toBe(
      'We offer day care, boarding, grooming and more!',
    );
    process.env.BOT_NICHE = 'clinic';
  });

  it('groups missing pet booking questions into one message', async () => {
    process.env.BOT_NICHE = 'pet_boarding';
    mocks.generateDecision.mockResolvedValue({
      reply: 'Sure, let us get the details.',
      needsHuman: false,
      intent: 'booking',
      booking: null,
      petBooking: {
        petParentName: 'Prakash',
        dogNameBreed: '',
        service: '',
        branch: '',
        checkInDate: '',
        checkOutDate: '',
        notes: '',
        confirmed: false,
      },
    });

    await handleMessage({ from: PHONE, text: 'I want to book' });

    const reply = String(mocks.sendText.mock.calls[0][1]);
    expect(reply).toContain("dog's name & breed");
    expect(reply).not.toContain('Which branch');
    process.env.BOT_NICHE = 'clinic';
  });

  it('alerts staff with the customer number after a successful booking', async () => {
    process.env.BOT_NICHE = 'pet_boarding';
    mocks.getPetDraft.mockReturnValue({
      petParentName: 'Prakash',
      dogNameBreed: 'Husky Simba',
      service: 'Pet Day Care',
      branch: 'HSR Layout',
      checkInDate: '2026-12-10',
      checkOutDate: '',
      notes: '',
      confirmed: true,
    });
    mocks.generateDecision.mockResolvedValue({
      reply: 'Confirm?',
      needsHuman: false,
      intent: 'booking',
      booking: null,
      petBooking: null,
    });

    await handleMessage({ from: PHONE, text: 'confirm' });

    expect(mocks.appendPetBooking).toHaveBeenCalled();
    expect(mocks.sendTemplate).toHaveBeenCalledWith(
      expect.any(String),
      'staff_booking_alert',
      expect.arrayContaining([PHONE, 'Pet Day Care']),
    );
    process.env.BOT_NICHE = 'clinic';
  });

  it('silently ignores reactions and stickers', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  { id: 'wamid.reaction', from: PHONE, type: 'reaction' },
                  { id: 'wamid.sticker', from: PHONE, type: 'sticker' },
                ],
              },
            },
          ],
        },
      ],
    };

    await processWebhook(payload);

    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.handleMessage).not.toHaveBeenCalled();
  });
});
