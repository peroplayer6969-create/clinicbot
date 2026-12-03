import { beforeEach, describe, expect, it } from 'vitest';
import {
  __setSheetsApiForTests,
  bookSlot,
  getFreeSlots,
  getPetBusinessInfo,
  upsertLead,
  type SheetsApiLike,
} from '../src/sheets';

type Store = Record<string, string[][]>;

function col(letters: string): number {
  return letters.split('').reduce((total, char) => total * 26 + (char.charCodeAt(0) - 64), 0) - 1;
}

function parseRange(range: string) {
  const bang = range.indexOf('!');
  const match = /^([A-Z]+)(\d*)(?::([A-Z]+)(\d*))?$/.exec(range.slice(bang + 1));
  if (!match) throw new Error(`Unsupported test range: ${range}`);
  return {
    tab: range.slice(0, bang),
    c1: col(match[1]),
    r1: match[2] ? Number(match[2]) : undefined,
    c2: match[3] ? col(match[3]) : col(match[1]),
    r2: match[4] ? Number(match[4]) : undefined,
  };
}

function makeApi(initial: Store): { api: SheetsApiLike; store: Store } {
  const store: Store = structuredClone(initial);
  const rowsFor = (tab: string, upTo: number): string[][] => {
    const rows = (store[tab] ??= []);
    while (rows.length < upTo) rows.push([]);
    return rows;
  };

  const api: SheetsApiLike = {
    spreadsheets: {
      values: {
        async get({ range }) {
          const { tab, c1, r1, c2, r2 } = parseRange(range);
          const startRow = r1 ?? 1;
          const rows = rowsFor(tab, r2 ?? startRow);
          const endRow = r2 ?? rows.length;
          return {
            data: {
              values: rows
                .slice(startRow - 1, endRow)
                .map((row) => Array.from({ length: c2 - c1 + 1 }, (_, i) => row[c1 + i] ?? '')),
            },
          };
        },
        async update({ range, requestBody }) {
          const { tab, c1, r1, c2 } = parseRange(range);
          const startRow = r1 ?? 1;
          const rows = rowsFor(tab, startRow + requestBody.values.length - 1);
          requestBody.values.forEach((values, rowOffset) => {
            const row = rows[startRow - 1 + rowOffset];
            for (let i = 0; i <= c2 - c1 && i < values.length; i++) {
              row[c1 + i] = String(values[i] ?? '');
            }
          });
          return {};
        },
        async append({ range, requestBody }) {
          const { tab } = parseRange(range);
          (store[tab] ??= []).push(
            ...requestBody.values.map((row) => row.map((cell) => String(cell ?? ''))),
          );
          return {};
        },
      },
    },
  };
  return { api, store };
}

const baseSheet: Store = {
  Clinic: [
    ['key', 'value'],
    ['clinic_name', 'Smile Dental'],
    ['address', '123 Main Street'],
    ['phone', '912222222222'],
  ],
  Slots: [
    ['date', 'time', 'status', 'booked_by_phone', 'booked_by_name'],
    ['2027-01-10', '10:00', 'free', '', ''],
    ['2027-01-10', '11:00', 'booked', '919999999999', 'Existing Patient'],
  ],
  Leads: [['timestamp', 'phone', 'name', 'first_message', 'last_message', 'status', 'notes']],
};

describe('sheet booking logic', () => {
  beforeEach(() => {
    __setSheetsApiForTests(null);
  });

  it('books a free slot and writes phone and name', async () => {
    const { api, store } = makeApi(baseSheet);
    __setSheetsApiForTests(api);

    expect(await bookSlot('2027-01-10', '10:00', '919876543210', 'Riya')).toBe(true);
    expect(store.Slots[1]).toEqual(['2027-01-10', '10:00', 'booked', '919876543210', 'Riya']);
  });

  it('refuses a slot that is already booked', async () => {
    const { api, store } = makeApi(baseSheet);
    __setSheetsApiForTests(api);
    const before = structuredClone(store.Slots[2]);

    expect(await bookSlot('2027-01-10', '11:00', '919876543210', 'Riya')).toBe(false);
    expect(store.Slots[2]).toEqual(before);
  });

  it('only lets one of two concurrent bookings win', async () => {
    const { api } = makeApi(baseSheet);
    __setSheetsApiForTests(api);

    const results = await Promise.all([
      bookSlot('2027-01-10', '10:00', '919111111111', 'A'),
      bookSlot('2027-01-10', '10:00', '919222222222', 'B'),
    ]);

    expect(results.filter((result) => result === true)).toHaveLength(1);
    expect(results.filter((result) => result === false)).toHaveLength(1);
  });

  it('returns only upcoming free slots', async () => {
    const { api } = makeApi(baseSheet);
    __setSheetsApiForTests(api);
    expect(await getFreeSlots(3)).toEqual([{ date: '2027-01-10', time: '10:00' }]);
  });

  it('normalizes non-padded dates so newly added slots are offered', async () => {
    const store = structuredClone(baseSheet);
    store.Slots.push(['2027-1-3', '10:00', 'free', '', '']);
    const { api } = makeApi(store);
    __setSheetsApiForTests(api);

    const slots = await getFreeSlots(10);
    expect(slots).toContainEqual({ date: '2027-01-03', time: '10:00' });
    expect(slots.slice(0, 2)).toEqual([
      { date: '2027-01-03', time: '10:00' },
      { date: '2027-01-10', time: '10:00' },
    ]);
  });

  it('does not cache Slots — a booking is visible on the next read', async () => {
    const { api } = makeApi(baseSheet);
    __setSheetsApiForTests(api);

    const slot = { date: '2027-01-10', time: '10:00' };
    expect(await getFreeSlots(3)).toContainEqual(slot);
    expect(await bookSlot(slot.date, slot.time, '919876543210', 'A')).toBe(true);
    expect(await getFreeSlots(3)).not.toContainEqual(slot);
  });

  it('creates a new lead and then updates the existing row', async () => {
    const { api, store } = makeApi(baseSheet);
    __setSheetsApiForTests(api);

    const first = await upsertLead('919876543210', { lastMessage: 'Hello' });
    expect(first.isNew).toBe(true);
    expect(store.Leads[1][1]).toBe('919876543210');
    expect(store.Leads[1][3]).toBe('Hello');
    expect(store.Leads[1][5]).toBe('new');

    const second = await upsertLead('919876543210', {
      lastMessage: 'Hi again',
      status: 'contacted',
    });
    expect(second.isNew).toBe(false);
    expect(second.previousStatus).toBe('new');
    expect(store.Leads[1][4]).toBe('Hi again');
    expect(store.Leads[1][5]).toBe('contacted');
    expect(store.Leads).toHaveLength(2);
  });

  it('reads editable pet business facts from the Sheet', async () => {
    const store = {
      ...structuredClone(baseSheet),
      PetInfo: [
        ['business_name', 'Second Home Dog Boarding'],
        ['primary_phone', '+91 77606 01012'],
      ],
      PetBranches: [
        ['branch_name', 'address', 'hours', 'phones', 'highlights'],
        ['HSR Layout', '136 MG Road', '7 AM - 9 PM', '+91 77606 01012', 'AC home'],
      ],
      PetServices: [
        ['service_name', 'details', 'price', 'quote_note'],
        ['Pet Day Care', 'Playtime', '600', 'Exact from sheet'],
      ],
    };
    const { api } = makeApi(store);
    __setSheetsApiForTests(api);

    const info = await getPetBusinessInfo();
    expect(info.info.business_name).toBe('Second Home Dog Boarding');
    expect(info.branches[0]).toMatchObject({ branchName: 'HSR Layout', highlights: 'AC home' });
    expect(info.services[0]).toMatchObject({ serviceName: 'Pet Day Care', price: '600' });
  });
});
