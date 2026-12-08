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
  getInteractiveSession: vi.fn(),
  saveInteractiveSession: vi.fn(),
  clearInteractiveSession: vi.fn(),
  sendInteractiveButtons: vi.fn(),
  sendInteractiveList: vi.fn(),
  upsertLead: vi.fn(),
  getClinicInfo: vi.fn(),
  getRecent: vi.fn(),
}));

vi.mock('../src/db', () => ({
  addMessage: vi.fn(),
  getRecent: mocks.getRecent,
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
  getInteractiveSession: mocks.getInteractiveSession,
  saveInteractiveSession: mocks.saveInteractiveSession,
  clearInteractiveSession: mocks.clearInteractiveSession,
  markMessageProcessed: mocks.markMessageProcessed,
  getPetDraft: mocks.getPetDraft,
  savePetDraft: vi.fn(),
  clearPetDraft: mocks.clearPetDraft,
}));

vi.mock('../src/whatsapp', () => ({
  sendText: mocks.sendText,
  sendTemplate: mocks.sendTemplate,
  sendInteractiveButtons: mocks.sendInteractiveButtons,
  sendInteractiveList: mocks.sendInteractiveList,
}));

vi.mock('../src/sheets', () => ({
  upsertLead: mocks.upsertLead,
  getLead: vi.fn(async () => null),
  bookSlot: mocks.bookSlot,
  getFreeSlots: vi.fn(async () => []),
  getClinicInfo: mocks.getClinicInfo,
  getBookedSlotsForDate: vi.fn(async () => []),
  getLeads: vi.fn(async () => []),
  getPetBusinessInfo: vi.fn(async () => ({ info: {}, branches: [], services: [] })),
  getFreeSlotsForDate: vi.fn(async () => []),
  appendPetBooking: mocks.appendPetBooking,
  normalizeSlotDate: (value: string) => String(value ?? '').trim(),
  normalizeSlotTime: (value: string) => String(value ?? '').trim(),
}));

vi.mock('../src/ai', () => ({
  aiProvider: () => 'gemini',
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
    mocks.getClinicInfo.mockResolvedValue({ phone: '912222222222', services: 'Cleaning, Implant' });
    // Most tests exercise a returning customer; first-message tests override this.
    mocks.getRecent.mockReturnValue([{ role: 'user', content: 'hello' }]);
    mocks.getPetDraft.mockReturnValue(null);
    mocks.getInteractiveSession.mockReturnValue(null);
    mocks.sendInteractiveButtons.mockResolvedValue(true);
    mocks.sendInteractiveList.mockResolvedValue(true);
    mocks.upsertLead.mockResolvedValue({ isNew: false, previousStatus: 'contacted' });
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

  it('does not book an ambiguous confirmation; opens the service menu instead', async () => {
    mocks.getOfferedSlots.mockReturnValue([{ date: '2027-01-10', time: '11:00' }]);

    await handleMessage({ from: PHONE, text: 'yes' });

    expect(mocks.bookSlot).not.toHaveBeenCalled();
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    expect(mocks.sendInteractiveList).toHaveBeenCalled();
    expect(mocks.saveInteractiveSession).toHaveBeenCalledWith(
      PHONE,
      expect.objectContaining({ niche: 'clinic', step: 'service' }),
    );
  });

  it('opens the pet service menu for any returning-user message instead of an AI FAQ answer', async () => {
    process.env.BOT_NICHE = 'pet_boarding';

    await handleMessage({ from: PHONE, text: 'What services do you offer?' });

    expect(mocks.sendInteractiveList).toHaveBeenCalled();
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
    process.env.BOT_NICHE = 'clinic';
  });

  it('starts the interactive service menu on a booking request', async () => {
    process.env.BOT_NICHE = 'pet_boarding';

    await handleMessage({ from: PHONE, text: 'I want to book' });

    expect(mocks.sendInteractiveList).toHaveBeenCalled();
    expect(mocks.saveInteractiveSession).toHaveBeenCalledWith(
      PHONE,
      expect.objectContaining({ step: 'service' }),
    );
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    process.env.BOT_NICHE = 'clinic';
  });

  it('alerts staff with the customer number after a successful booking', async () => {
    process.env.BOT_NICHE = 'pet_boarding';
    mocks.getInteractiveSession.mockReturnValue({
      niche: 'pet_boarding',
      step: 'confirm',
      service: 'Pet Day Care',
      branch: 'HSR Layout',
      date: '2026-12-10',
      petParentName: 'Prakash',
      dogNameBreed: 'Husky Simba',
    });

    await handleMessage({
      from: PHONE,
      text: 'Confirm Booking',
      interactive: {
        id: 'confirm_yes',
        title: 'Confirm Booking',
        source: 'button',
        prefix: 'confirm',
        value: 'yes',
      },
    });

    expect(mocks.appendPetBooking).toHaveBeenCalled();
    expect(mocks.sendText).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(PHONE),
    );
    process.env.BOT_NICHE = 'clinic';
  });

  it('handles a service button tap without calling Gemini', async () => {
    process.env.BOT_NICHE = 'pet_boarding';
    mocks.getInteractiveSession.mockReturnValue({ niche: 'pet_boarding', step: 'service' });

    await handleMessage({
      from: PHONE,
      text: 'Dog Boarding (Cage-free)',
      interactive: {
        id: 'svc_dog_boarding',
        title: 'Dog Boarding (Cage-free)',
        source: 'button',
        prefix: 'svc',
        value: 'dog_boarding',
      },
    });

    expect(mocks.sendInteractiveButtons).toHaveBeenCalled();
    expect(mocks.saveInteractiveSession).toHaveBeenCalledWith(
      PHONE,
      expect.objectContaining({ step: 'branch' }),
    );
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    process.env.BOT_NICHE = 'clinic';
  });

  it('opens the pet service menu for any text instead of AI field extraction', async () => {
    process.env.BOT_NICHE = 'pet_boarding';

    await handleMessage({ from: PHONE, text: 'which branch' });

    expect(mocks.sendInteractiveList).toHaveBeenCalled();
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    expect(mocks.saveInteractiveSession).toHaveBeenCalledWith(
      PHONE,
      expect.objectContaining({
        niche: 'pet_boarding',
        step: 'service',
      }),
    );
    expect(mocks.sendText).not.toHaveBeenCalled();
    process.env.BOT_NICHE = 'clinic';
  });

  it('opens the pet service menu instead of AI for an enquiry text', async () => {
    process.env.BOT_NICHE = 'pet_boarding';

    await handleMessage({ from: PHONE, text: 'Hello, tell me about your pet services' });

    expect(mocks.sendInteractiveList).toHaveBeenCalled();
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.sendInteractiveButtons).not.toHaveBeenCalled();
    process.env.BOT_NICHE = 'clinic';
  });

  it('opens a welcome service menu on the very first message', async () => {
    process.env.BOT_NICHE = 'pet_boarding';
    mocks.getRecent.mockReturnValue([]);

    await handleMessage({ from: PHONE, text: 'hello' });

    expect(mocks.sendInteractiveList).toHaveBeenCalledWith(
      PHONE,
      expect.any(String),
      'View Services',
      expect.anything(),
    );
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    process.env.BOT_NICHE = 'clinic';
  });

  it('opens the service menu on any later message instead of AI chit-chat', async () => {
    mocks.getRecent.mockReturnValue([{ role: 'user', content: 'hello' }]);

    await handleMessage({ from: PHONE, text: 'how are you?' });

    expect(mocks.sendInteractiveList).toHaveBeenCalled();
    expect(mocks.generateDecision).not.toHaveBeenCalled();
  });

  it('opens the service menu for media messages from returning users', async () => {
    process.env.BOT_NICHE = 'clinic';
    mocks.getRecent.mockReturnValue([{ role: 'user', content: 'hello' }]);

    await handleMessage({ from: PHONE, text: '', media: true });

    expect(mocks.sendInteractiveList).toHaveBeenCalled();
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
    process.env.BOT_NICHE = 'clinic';
  });

  it('re-prompts the current step for media during name capture', async () => {
    process.env.BOT_NICHE = 'clinic';
    mocks.getRecent.mockReturnValue([{ role: 'user', content: 'hello' }]);
    mocks.getInteractiveSession.mockReturnValue({
      niche: 'clinic',
      step: 'name_dog',
      service: 'Cleaning',
      date: '2026-12-24',
      time: '10:00',
    });

    await handleMessage({ from: PHONE, text: '', media: true });

    // Re-prompt = summary confirm buttons again, not a fresh service menu.
    expect(mocks.sendInteractiveButtons).toHaveBeenCalled();
    expect(mocks.sendInteractiveList).not.toHaveBeenCalled();
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    process.env.BOT_NICHE = 'clinic';
  });

  it('after a confirmed booking, replies only with the call-us number', async () => {
    process.env.BOT_NICHE = 'clinic';
    mocks.upsertLead.mockResolvedValue({ isNew: false, previousStatus: 'booked' });
    mocks.getClinicInfo.mockResolvedValue({ phone: '+91 91222 22222', services: 'Cleaning' });

    await handleMessage({ from: PHONE, text: 'Thank you' });
    await handleMessage({ from: PHONE, text: '', media: true });

    expect(mocks.sendInteractiveList).not.toHaveBeenCalled();
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    expect(mocks.bookSlot).not.toHaveBeenCalled();
    expect(mocks.sendText).toHaveBeenCalledTimes(2);
    expect(String(mocks.sendText.mock.calls[0][1])).toContain('already confirmed');
    expect(String(mocks.sendText.mock.calls[0][1])).toContain('+91 91222 22222');
    expect(String(mocks.sendText.mock.calls[1][1])).toContain('already confirmed');
    process.env.BOT_NICHE = 'clinic';
  });

  it('opens the service menu on a pure greeting from a returning user', async () => {
    process.env.BOT_NICHE = 'clinic';
    mocks.getRecent.mockReturnValue([{ role: 'user', content: 'hello' }]);

    await handleMessage({ from: PHONE, text: 'Hi' });

    expect(mocks.sendInteractiveList).toHaveBeenCalled();
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    process.env.BOT_NICHE = 'clinic';
  });

  it('opens the service menu for a vague enquiry without asking a name first', async () => {
    process.env.BOT_NICHE = 'pet_boarding';
    mocks.getRecent.mockReturnValue([]);

    await handleMessage({ from: PHONE, text: 'Hi. Kaise ho? I called to enquire' });

    expect(mocks.sendInteractiveList).toHaveBeenCalled();
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
    process.env.BOT_NICHE = 'clinic';
  });

  it('prefills service from a free-text request and skips the service menu', async () => {
    process.env.BOT_NICHE = 'pet_boarding';

    await handleMessage({ from: PHONE, text: 'Hi I called regarding pet grooming' });

    expect(mocks.saveInteractiveSession).toHaveBeenCalledWith(
      PHONE,
      expect.objectContaining({ step: 'branch', service: 'Pet Grooming' }),
    );
    expect(mocks.sendInteractiveButtons).toHaveBeenCalled();
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    process.env.BOT_NICHE = 'clinic';
  });

  it('prefills clinic service from text and opens the date list', async () => {
    process.env.BOT_NICHE = 'clinic';

    await handleMessage({ from: PHONE, text: 'I want a cleaning appointment' });

    expect(mocks.saveInteractiveSession).toHaveBeenCalledWith(
      PHONE,
      expect.objectContaining({ niche: 'clinic', step: 'date', service: 'Cleaning' }),
    );
    expect(mocks.sendInteractiveList).toHaveBeenCalled();
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    process.env.BOT_NICHE = 'clinic';
  });

  it('shows the service fee in AED (UAE dirhams) with the date picker', async () => {
    process.env.BOT_NICHE = 'clinic';
    mocks.getClinicInfo.mockResolvedValue({
      phone: '912222222222',
      services: 'Cleaning, implants, general consultation',
      fees_consultation: '300',
      fees_implant: '35000',
    });
    mocks.getInteractiveSession.mockReturnValue({ niche: 'clinic', step: 'service' });

    await handleMessage({
      from: PHONE,
      text: 'general consultation',
      interactive: {
        id: 'svc_general_consultation',
        title: 'general consultation',
        source: 'list',
        prefix: 'svc',
        value: 'general_consultation',
      },
    });

    expect(mocks.sendInteractiveList).toHaveBeenCalledWith(
      PHONE,
      expect.stringContaining('General consultation fee is AED 300'),
      'Pick Date',
      expect.anything(),
    );
    expect(handler.formatAED('35000')).toBe('AED 35,000');
    // Stale rupee values in the Sheet are restamped as AED, never shown as ₹.
    expect(handler.formatAED('₹800')).toBe('AED 800');
    expect(handler.formatAED('Rs. 1,00,000')).toBe('AED 100,000');
    expect(
      handler.clinicFeeLine({ fees_implant: '35000' }, 'implants'),
    ).toBe('Implants fee is AED 35,000');
    expect(handler.clinicFeeLine({ fees_implant: '35000' }, 'whitening')).toBe('');
    process.env.BOT_NICHE = 'clinic';
  });

  it('ignores stale confirm buttons after a booking is already confirmed', async () => {
    process.env.BOT_NICHE = 'pet_boarding';

    await handleMessage({
      from: PHONE,
      text: 'Edit Details',
      interactive: {
        id: 'confirm_edit',
        title: 'Edit Details',
        source: 'button',
        prefix: 'confirm',
        value: 'edit',
      },
    });

    expect(String(mocks.sendText.mock.calls[0][1])).toContain('already confirmed');
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    process.env.BOT_NICHE = 'clinic';
  });

  it('keeps existing details when editing before confirmation', async () => {
    process.env.BOT_NICHE = 'pet_boarding';
    mocks.getInteractiveSession.mockReturnValue({
      niche: 'pet_boarding',
      step: 'confirm',
      service: 'Dog Boarding (Cage-free)',
      branch: 'Kudlu',
      date: '2026-12-08',
      petParentName: 'Kabir',
      dogNameBreed: 'Kulfi Indie',
    });

    await handleMessage({
      from: PHONE,
      text: 'Edit Details',
      interactive: {
        id: 'confirm_edit',
        title: 'Edit Details',
        source: 'button',
        prefix: 'confirm',
        value: 'edit',
      },
    });

    const reply = String(mocks.sendText.mock.calls[0][1]);
    expect(reply).toContain('Kabir');
    expect(reply).toContain('Kulfi Indie');
    expect(mocks.saveInteractiveSession).toHaveBeenCalledWith(
      PHONE,
      expect.objectContaining({ step: 'confirm', petParentName: 'Kabir' }),
    );
    process.env.BOT_NICHE = 'clinic';
  });

  it('ignores reactions but opens the menu for stickers', async () => {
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

    // Reactions are emoji taps (ignored); stickers are composed content and
    // go through handleMessage with media=true like any other message.
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.handleMessage).toHaveBeenCalledTimes(1);
    expect(mocks.handleMessage).toHaveBeenCalledWith(
      expect.objectContaining({ from: PHONE, media: true }),
    );
  });
});
