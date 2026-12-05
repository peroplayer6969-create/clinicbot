import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendText: vi.fn(),
  generateContent: vi.fn(),
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = { generateContent: mocks.generateContent };
  },
}));

vi.mock('../src/whatsapp', () => ({
  sendText: mocks.sendText,
  sendTemplate: vi.fn(async () => false),
  sendInteractiveButtons: vi.fn(async () => true),
  sendInteractiveList: vi.fn(async () => true),
}));

vi.mock('../src/sheets', () => ({
  getClinicInfo: vi.fn(async () => ({
    clinic_name: 'Smile Dental',
    address: '123 Main Street',
    phone: '912222222222',
  })),
  getFreeSlots: vi.fn(async () => [{ date: '2027-01-10', time: '10:00' }]),
  upsertLead: vi.fn(async () => ({ isNew: false, previousStatus: 'new' })),
  getLead: vi.fn(async () => ({ name: '', phone: '919876543210' })),
  bookSlot: vi.fn(async () => false),
  getBookedSlotsForDate: vi.fn(async () => []),
  getLeads: vi.fn(async () => []),
  getPetBusinessInfo: vi.fn(async () => ({ info: {}, branches: [], services: [] })),
  getFreeSlotsForDate: vi.fn(async () => []),
  appendPetBooking: vi.fn(async () => true),
  normalizeSlotDate: (value: string) => String(value ?? '').trim(),
  normalizeSlotTime: (value: string) => String(value ?? '').trim(),
}));

vi.mock('../src/db', () => ({
  addMessage: vi.fn(),
  getRecent: vi.fn(() => [{ role: 'user', content: 'I have severe pain and bleeding' }]),
  getState: vi.fn(() => ({ bot_paused: false })),
  setPaused: vi.fn(),
  getMessageCountSince: vi.fn(() => 0),
  countBotRepliesSince: vi.fn(() => 0),
  getOfferedSlots: vi.fn(() => []),
  incrementOfftopic: vi.fn(() => 0),
  resetOfftopic: vi.fn(),
  saveOfferedSlots: vi.fn(),
  isOptedOut: vi.fn(() => false),
  setOptedOut: vi.fn(),
  getInteractiveSession: vi.fn(() => null),
  saveInteractiveSession: vi.fn(),
  clearInteractiveSession: vi.fn(),
  getPetDraft: vi.fn(() => null),
  savePetDraft: vi.fn(),
  clearPetDraft: vi.fn(),
}));

import { generateDecision } from '../src/ai';
import { handleMessage } from '../src/handler';

const PATIENT = '919876543210';
const EMERGENCY = 'I have severe pain and bleeding';

describe('emergency escalation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sendText.mockResolvedValue(true);
  });

  it('short-circuits Gemini and forces a human handoff', async () => {
    const decision = await generateDecision(PATIENT, EMERGENCY);

    expect(decision.needsHuman).toBe(true);
    expect(decision.booking).toBeNull();
    expect(decision.reply.toLowerCase()).toContain('call');
    expect(decision.reply).toContain('912222222222');
    expect(mocks.generateContent).not.toHaveBeenCalled();
  });

  it('alerts the patient and sends a staff summary', async () => {
    await handleMessage({ from: PATIENT, text: EMERGENCY });

    expect(mocks.sendText).toHaveBeenCalledTimes(2);
    const patientReply = String(mocks.sendText.mock.calls[0][1]);
    expect(patientReply.toLowerCase()).toContain('call');

    const staffSummary = String(mocks.sendText.mock.calls[1][1]);
    expect(staffSummary).toContain(PATIENT);
    expect(staffSummary).toContain('Last 3 messages:');
    expect(staffSummary).toContain(EMERGENCY);
  });
});
