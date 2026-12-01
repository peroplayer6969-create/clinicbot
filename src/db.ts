import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { errorMessage } from './config';

export type MessageRole = 'user' | 'assistant';
export interface RecentMessage {
  role: MessageRole;
  content: string;
}
export interface BotState {
  bot_paused: boolean;
}

let instance: Database.Database | null = null;

function getDb(): Database.Database {
  if (instance) return instance;
  const file = process.env.BOT_DB_PATH || './data/bot.db';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      phone      TEXT NOT NULL,
      role       TEXT NOT NULL,
      content    TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_phone ON messages(phone, id);
    CREATE TABLE IF NOT EXISTS state (
      phone      TEXT PRIMARY KEY,
      bot_paused INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);
  instance = db;
  return db;
}

/** Test hook to close and forget the current connection. */
export function __resetDbForTests(): void {
  instance?.close();
  instance = null;
}

export function addMessage(phone: string, role: MessageRole, content: string): void {
  try {
    getDb()
      .prepare('INSERT INTO messages (phone, role, content, created_at) VALUES (?, ?, ?, ?)')
      .run(phone, role, String(content ?? ''), new Date().toISOString());
  } catch (err) {
    console.error(`[DB] addMessage failed: ${errorMessage(err)}`);
  }
}

/** Last `n` messages for a phone, oldest first (defaults to 10 for context). */
export function getRecent(phone: string, n = 10): RecentMessage[] {
  try {
    const rows = getDb()
      .prepare('SELECT role, content FROM messages WHERE phone = ? ORDER BY id DESC LIMIT ?')
      .all(phone, Math.max(0, n)) as Array<{ role: string; content: string }>;
    return rows.reverse().map((row) => ({
      role: row.role === 'assistant' ? 'assistant' : 'user',
      content: row.content,
    }));
  } catch (err) {
    console.error(`[DB] getRecent failed: ${errorMessage(err)}`);
    return [];
  }
}

export function getMessageCountSince(iso: string): number {
  try {
    const row = getDb()
      .prepare('SELECT COUNT(*) AS count FROM messages WHERE created_at >= ?')
      .get(iso) as { count: number };
    return Number(row?.count ?? 0);
  } catch (err) {
    console.error(`[DB] getMessageCountSince failed: ${errorMessage(err)}`);
    return 0;
  }
}

export function getState(phone: string): BotState {
  try {
    const row = getDb()
      .prepare('SELECT bot_paused FROM state WHERE phone = ?')
      .get(phone) as { bot_paused: number } | undefined;
    return { bot_paused: row?.bot_paused === 1 };
  } catch (err) {
    console.error(`[DB] getState failed: ${errorMessage(err)}`);
    return { bot_paused: false };
  }
}

export function setPaused(phone: string, paused: boolean): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO state (phone, bot_paused, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(phone) DO UPDATE SET bot_paused = excluded.bot_paused, updated_at = excluded.updated_at`,
      )
      .run(phone, paused ? 1 : 0, new Date().toISOString());
  } catch (err) {
    console.error(`[DB] setPaused failed: ${errorMessage(err)}`);
  }
}
