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
  opted_out: boolean;
}
export interface SlotSuggestion {
  date: string;
  time: string;
}
/** Partially collected pet-booking details, kept across WhatsApp turns. */
export interface PetDraft {
  petParentName: string;
  dogNameBreed: string;
  service: string;
  branch: string;
  checkInDate: string;
  checkOutDate: string;
  notes: string;
  confirmed: boolean;
}
/** Deterministic state for button/list driven bookings. */
export interface InteractiveSession {
  niche: 'pet_boarding' | 'clinic';
  step: 'service' | 'branch' | 'date' | 'name_dog' | 'time' | 'confirm' | 'done';
  service?: string;
  serviceId?: string;
  branch?: string;
  date?: string;
  time?: string;
  petParentName?: string;
  dogNameBreed?: string;
  notes?: string;
  updatedAt?: string;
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
      phone         TEXT PRIMARY KEY,
      bot_paused    INTEGER NOT NULL DEFAULT 0,
      offtopic_count INTEGER NOT NULL DEFAULT 0,
      opted_out     INTEGER NOT NULL DEFAULT 0,
      updated_at    TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS processed_messages (
      message_id TEXT PRIMARY KEY,
      phone      TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS offers (
      phone      TEXT PRIMARY KEY,
      slots      TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pet_drafts (
      phone      TEXT PRIMARY KEY,
      data       TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS interactive_state (
      phone      TEXT PRIMARY KEY,
      data       TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  try {
    db.exec('ALTER TABLE state ADD COLUMN offtopic_count INTEGER NOT NULL DEFAULT 0');
  } catch {
    // Column already exists on fresh databases.
  }
  try {
    db.exec('ALTER TABLE state ADD COLUMN opted_out INTEGER NOT NULL DEFAULT 0');
  } catch {
    // Column already exists on fresh databases.
  }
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
      .prepare('SELECT bot_paused, opted_out FROM state WHERE phone = ?')
      .get(phone) as { bot_paused: number; opted_out: number } | undefined;
    return { bot_paused: row?.bot_paused === 1, opted_out: row?.opted_out === 1 };
  } catch (err) {
    console.error(`[DB] getState failed: ${errorMessage(err)}`);
    return { bot_paused: false, opted_out: false };
  }
}

export function isOptedOut(phone: string): boolean {
  return getState(phone).opted_out;
}

export function setOptedOut(phone: string, optedOut: boolean): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO state (phone, bot_paused, opted_out, updated_at) VALUES (?, 0, ?, ?)
         ON CONFLICT(phone) DO UPDATE SET opted_out = excluded.opted_out, updated_at = excluded.updated_at`,
      )
      .run(phone, optedOut ? 1 : 0, new Date().toISOString());
  } catch (err) {
    console.error(`[DB] setOptedOut failed: ${errorMessage(err)}`);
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

/** Returns true when this WhatsApp message id has already been processed. */
export function markMessageProcessed(id: string, phone: string): boolean {
  try {
    const result = getDb()
      .prepare(
        'INSERT OR IGNORE INTO processed_messages (message_id, phone, created_at) VALUES (?, ?, ?)',
      )
      .run(id, phone, new Date().toISOString());
    return result.changes === 0;
  } catch (err) {
    console.error(`[DB] markMessageProcessed failed: ${errorMessage(err)}`);
    return false;
  }
}

export function countBotRepliesSince(phone: string, iso: string): number {
  try {
    const row = getDb()
      .prepare(
        "SELECT COUNT(*) AS count FROM messages WHERE phone = ? AND role = 'assistant' AND created_at >= ?",
      )
      .get(phone, iso) as { count: number };
    return Number(row?.count ?? 0);
  } catch (err) {
    console.error(`[DB] countBotRepliesSince failed: ${errorMessage(err)}`);
    return 0;
  }
}

/** Clear recent assistant replies so the per-minute rate limit can reset. */
export function clearRecentBotReplies(phone: string, sinceIso: string): void {
  try {
    getDb()
      .prepare("DELETE FROM messages WHERE phone = ? AND role = 'assistant' AND created_at >= ?")
      .run(phone, sinceIso);
  } catch (err) {
    console.error(`[DB] clearRecentBotReplies failed: ${errorMessage(err)}`);
  }
}

export function getOfftopicCount(phone: string): number {
  try {
    const row = getDb()
      .prepare('SELECT offtopic_count FROM state WHERE phone = ?')
      .get(phone) as { offtopic_count: number } | undefined;
    return Number(row?.offtopic_count ?? 0);
  } catch (err) {
    console.error(`[DB] getOfftopicCount failed: ${errorMessage(err)}`);
    return 0;
  }
}

export function incrementOfftopic(phone: string): number {
  try {
    getDb()
      .prepare(
        `INSERT INTO state (phone, bot_paused, offtopic_count, updated_at) VALUES (?, 0, 1, ?)
         ON CONFLICT(phone) DO UPDATE SET offtopic_count = state.offtopic_count + 1, updated_at = excluded.updated_at`,
      )
      .run(phone, new Date().toISOString());
    return getOfftopicCount(phone);
  } catch (err) {
    console.error(`[DB] incrementOfftopic failed: ${errorMessage(err)}`);
    return 0;
  }
}

export function resetOfftopic(phone: string): void {
  try {
    getDb()
      .prepare('UPDATE state SET offtopic_count = 0, updated_at = ? WHERE phone = ?')
      .run(new Date().toISOString(), phone);
  } catch (err) {
    console.error(`[DB] resetOfftopic failed: ${errorMessage(err)}`);
  }
}

export function saveOfferedSlots(phone: string, slots: SlotSuggestion[]): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO offers (phone, slots, created_at) VALUES (?, ?, ?)
         ON CONFLICT(phone) DO UPDATE SET slots = excluded.slots, created_at = excluded.created_at`,
      )
      .run(phone, JSON.stringify(slots), new Date().toISOString());
  } catch (err) {
    console.error(`[DB] saveOfferedSlots failed: ${errorMessage(err)}`);
  }
}

export function getOfferedSlots(phone: string): SlotSuggestion[] {
  try {
    const row = getDb()
      .prepare('SELECT slots FROM offers WHERE phone = ?')
      .get(phone) as { slots: string } | undefined;
    const parsed: unknown = JSON.parse(row?.slots ?? '[]');
    return Array.isArray(parsed)
      ? (parsed as SlotSuggestion[]).filter(
          (slot) => slot && typeof slot.date === 'string' && typeof slot.time === 'string',
        )
      : [];
  } catch (err) {
    console.error(`[DB] getOfferedSlots failed: ${errorMessage(err)}`);
    return [];
  }
}

/** Read the partially collected pet-booking details for a phone number. */
export function getPetDraft(phone: string): PetDraft | null {
  try {
    const row = getDb()
      .prepare('SELECT data FROM pet_drafts WHERE phone = ?')
      .get(phone) as { data: string } | undefined;
    if (!row?.data) return null;
    const parsed: unknown = JSON.parse(row.data);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as PetDraft;
  } catch (err) {
    console.error(`[DB] getPetDraft failed: ${errorMessage(err)}`);
    return null;
  }
}

export function savePetDraft(phone: string, draft: PetDraft): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO pet_drafts (phone, data, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(phone) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(phone, JSON.stringify(draft), new Date().toISOString());
  } catch (err) {
    console.error(`[DB] savePetDraft failed: ${errorMessage(err)}`);
  }
}

export function clearPetDraft(phone: string): void {
  try {
    getDb().prepare('DELETE FROM pet_drafts WHERE phone = ?').run(phone);
  } catch (err) {
    console.error(`[DB] clearPetDraft failed: ${errorMessage(err)}`);
  }
}

export function getInteractiveSession(phone: string): InteractiveSession | null {
  try {
    const row = getDb()
      .prepare('SELECT data FROM interactive_state WHERE phone = ?')
      .get(phone) as { data: string } | undefined;
    if (!row?.data) return null;
    const parsed: unknown = JSON.parse(row.data);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as InteractiveSession;
  } catch (err) {
    console.error(`[DB] getInteractiveSession failed: ${errorMessage(err)}`);
    return null;
  }
}

export function saveInteractiveSession(phone: string, session: InteractiveSession): void {
  try {
    const stamped = { ...session, updatedAt: new Date().toISOString() };
    getDb()
      .prepare(
        `INSERT INTO interactive_state (phone, data, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(phone) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(phone, JSON.stringify(stamped), stamped.updatedAt);
  } catch (err) {
    console.error(`[DB] saveInteractiveSession failed: ${errorMessage(err)}`);
  }
}

export function clearInteractiveSession(phone: string): void {
  try {
    getDb().prepare('DELETE FROM interactive_state WHERE phone = ?').run(phone);
  } catch (err) {
    console.error(`[DB] clearInteractiveSession failed: ${errorMessage(err)}`);
  }
}
