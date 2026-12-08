import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseInteractiveId } from '../src/interactive';
import { sendInteractiveButtons, sendInteractiveList } from '../src/whatsapp';

function stubFetch(): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async () => ({ ok: true, status: 200, text: async () => '{}' }));
  vi.stubGlobal('fetch', mock);
  return mock;
}

function sentBody(mock: ReturnType<typeof vi.fn>): any {
  const init = mock.mock.calls[0][1] as RequestInit;
  return JSON.parse(String(init.body));
}

describe('interactive webhook parsing', () => {
  it('maps id prefixes cleanly', () => {
    expect(parseInteractiveId('svc_day_care_full', 'Daycare Full (AED 1,000)', 'list')).toMatchObject({
      prefix: 'svc',
      value: 'day_care_full',
      source: 'list',
    });
    expect(parseInteractiveId('branch_hsr', 'HSR Layout', 'button')).toMatchObject({
      prefix: 'branch',
      value: 'hsr',
    });
    expect(parseInteractiveId('confirm_yes', 'Confirm Booking', 'button')).toMatchObject({
      prefix: 'confirm',
      value: 'yes',
    });
    expect(parseInteractiveId('date_2026-12-06', 'Sat, 6 Dec', 'list')).toMatchObject({
      prefix: 'date',
      value: '2026-12-06',
    });
    expect(parseInteractiveId('weird', 'Weird', 'button').prefix).toBe('unknown');
  });
});

describe('interactive payload limits', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('caps buttons at 3 and titles at 20 characters', async () => {
    const fetchMock = stubFetch();
    const ok = await sendInteractiveButtons('919876543210', 'Pick one', [
      { id: 'svc_1', title: 'A very long button title that is too long' },
      { id: 'svc_2', title: 'Two' },
      { id: 'svc_3', title: 'Three' },
      { id: 'svc_4', title: 'Four' },
    ]);

    expect(ok).toBe(true);
    const body = sentBody(fetchMock);
    const buttons = body.interactive.action.buttons;
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect(button.reply.title.length).toBeLessThanOrEqual(20);
    }
  });

  it('caps list rows at 10, button label at 20 and row titles at 24', async () => {
    const fetchMock = stubFetch();
    const rows = Array.from({ length: 12 }, (_, index) => ({
      id: `date_2026-12-${index + 1}`,
      title: 'A very long row title that is definitely too long',
    }));
    const ok = await sendInteractiveList(
      '919876543210',
      'Pick a date',
      'A very long button label that is too long',
      [{ title: 'Days', rows }],
    );

    expect(ok).toBe(true);
    const body = sentBody(fetchMock);
    expect(body.interactive.action.button.length).toBeLessThanOrEqual(20);
    const allRows = body.interactive.action.sections.flatMap(
      (section: { rows: unknown[] }) => section.rows,
    );
    expect(allRows).toHaveLength(10);
    for (const row of allRows) {
      expect(row.title.length).toBeLessThanOrEqual(24);
    }
  });
});
