import { describe, expect, it } from 'vitest';
import {
  addMessage,
  countBotRepliesSince,
  getOfferedSlots,
  markMessageProcessed,
  saveOfferedSlots,
} from '../src/db';

describe('local guard state', () => {
  it('ignores a repeated WhatsApp message id', () => {
    const id = `wamid.test.${Date.now()}`;
    expect(markMessageProcessed(id, '919111111111')).toBe(false);
    expect(markMessageProcessed(id, '919111111111')).toBe(true);
  });

  it('stores offered slots per phone', () => {
    const phone = '919222222222';
    const slots = [{ date: '2027-01-10', time: '11:00' }];
    saveOfferedSlots(phone, slots);
    expect(getOfferedSlots(phone)).toEqual(slots);
  });

  it('counts recent bot replies', () => {
    const phone = '919333333333';
    addMessage(phone, 'assistant', 'hello');
    expect(countBotRepliesSince(phone, new Date(Date.now() - 60_000).toISOString())).toBe(1);
  });
});
