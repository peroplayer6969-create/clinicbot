import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  __resetDbForTests,
  addMessage,
  flushStatePersistence,
  getRecent,
  getState,
  hydrateRemoteState,
  setPaused,
} from '../src/db';
import { __setSheetsApiForTests, type SheetsApiLike } from '../src/sheets';

type Store = Record<string, string[][]>;

function fakeApi(store: Store): SheetsApiLike {
  return {
    spreadsheets: {
      values: {
        get: async () => ({ data: { values: store.ChatState ?? [] } }),
        update: async ({ range, requestBody }) => {
          const match = /B(\d+):F/.exec(range);
          const rowIndex = Number(match?.[1] ?? '0') - 1;
          const row = store.ChatState[rowIndex];
          if (!row) throw new Error(`No row ${rowIndex}`);
          requestBody.values[0].forEach((value, offset) => {
            row[offset + 1] = String(value ?? '');
          });
          return {};
        },
        append: async ({ requestBody }) => {
          store.ChatState.push(requestBody.values[0].map((value) => String(value ?? '')));
          return {};
        },
      },
    },
  };
}

function emptyStore(): Store {
  return {
    ChatState: [
      ['phone', 'messagesJson', 'stateJson', 'interactiveJson', 'draftJson', 'updatedAt'],
    ],
  };
}

describe('Sheet-backed state persistence', () => {
  beforeEach(() => {
    process.env.STATE_SYNC_ENABLED = 'true';
    __resetDbForTests();
  });

  afterEach(async () => {
    await flushStatePersistence();
    process.env.STATE_SYNC_ENABLED = 'false';
    __setSheetsApiForTests(null);
    __resetDbForTests();
  });

  it('hydrates messages and pause state from ChatState', async () => {
    const phone = '919777777777';
    const store = emptyStore();
    store.ChatState.push([
      phone,
      JSON.stringify([
        { role: 'user', content: 'hello', created_at: '2026-12-05T00:00:00.000Z' },
      ]),
      JSON.stringify({ bot_paused: 1, offtopic_count: 0, opted_out: 0 }),
      '{}',
      '{}',
      '2026-12-05T00:00:00.000Z',
    ]);
    __setSheetsApiForTests(fakeApi(store));

    await hydrateRemoteState();

    expect(getRecent(phone)).toMatchObject([{ role: 'user', content: 'hello' }]);
    expect(getState(phone).bot_paused).toBe(true);
  });

  it('persists local state changes back to ChatState', async () => {
    const phone = '919888888888';
    const store = emptyStore();
    __setSheetsApiForTests(fakeApi(store));

    addMessage(phone, 'assistant', 'hi there');
    setPaused(phone, true);
    await flushStatePersistence();

    const row = store.ChatState.find((candidate) => candidate[0] === phone);
    expect(row).toBeDefined();
    expect(JSON.parse(row![1])).toMatchObject([{ role: 'assistant', content: 'hi there' }]);
    expect(JSON.parse(row![2]).bot_paused).toBe(1);
  });
});
