import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  setPaused: vi.fn(),
  sendText: vi.fn(),
  getState: vi.fn(),
  upsertLead: vi.fn(),
  generateDecision: vi.fn(),
  addMessage: vi.fn(),
}));

vi.mock('../src/db', () => ({
  addMessage: mocks.addMessage,
  getRecent: vi.fn(() => []),
  getState: mocks.getState,
  setPaused: mocks.setPaused,
  getMessageCountSince: vi.fn(() => 0),
}));

vi.mock('../src/whatsapp', () => ({
  sendText: mocks.sendText,
  sendTemplate: vi.fn(),
}));

vi.mock('../src/sheets', () => ({
  upsertLead: mocks.upsertLead,
  getLead: vi.fn(() => null),
  bookSlot: vi.fn(),
  getFreeSlots: vi.fn(() => []),
  getClinicInfo: vi.fn(() => ({})),
  getBookedSlotsForDate: vi.fn(() => []),
  getLeads: vi.fn(() => []),
}));

vi.mock('../src/ai', () => ({ generateDecision: mocks.generateDecision }));

import { handleMessage } from '../src/handler';

const STAFF = '919900000001';

describe('staff pause/resume commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sendText.mockResolvedValue(true);
    mocks.getState.mockReturnValue({ bot_paused: false });
    mocks.upsertLead.mockResolvedValue({ isNew: false, previousStatus: 'contacted' });
    mocks.generateDecision.mockResolvedValue({
      reply: 'Hello!',
      needsHuman: false,
      intent: 'faq',
      booking: null,
    });
  });

  it('pauses a patient on /bot off and never runs the AI', async () => {
    await handleMessage({ from: STAFF, text: `/bot off +91 98765 43210` });

    expect(mocks.setPaused).toHaveBeenCalledWith('919876543210', true);
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    expect(mocks.sendText).toHaveBeenCalledWith(STAFF, expect.stringContaining('paused'));
  });

  it('resumes a patient on /bot on', async () => {
    await handleMessage({ from: STAFF, text: '/bot on 919876543210' });

    expect(mocks.setPaused).toHaveBeenCalledWith('919876543210', false);
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    expect(mocks.sendText).toHaveBeenCalledWith(STAFF, expect.stringContaining('resumed'));
  });

  it('ignores other staff messages', async () => {
    await handleMessage({ from: STAFF, text: 'Hi team' });

    expect(mocks.setPaused).not.toHaveBeenCalled();
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.upsertLead).not.toHaveBeenCalled();
  });

  it('stores but does not answer messages from a paused patient', async () => {
    mocks.getState.mockReturnValue({ bot_paused: true });

    await handleMessage({ from: '919876543210', text: 'Is cleaning painful?' });

    expect(mocks.addMessage).toHaveBeenCalledWith('919876543210', 'user', 'Is cleaning painful?');
    expect(mocks.generateDecision).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
  });
});
