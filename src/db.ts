import { botNiche, errorMessage, optionalEnv } from './config';
import { getRemoteStates, upsertRemoteState } from './sheets';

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
  checkOutDate?: string;
  time?: string;
  petParentName?: string;
  dogNameBreed?: string;
  notes?: string;
  updatedAt?: string;
}

interface MemoryRecord {
  messages: Array<{ role: MessageRole; content: string; created_at: string }>;
  state: {
    bot_paused: boolean;
    offtopic_count: number;
    opted_out: boolean;
    offers?: SlotSuggestion[];
    processedMessages?: string[];
  };
  interactive: InteractiveSession | null;
  draft: PetDraft | null;
  updatedAt: string;
}

const store = new Map<string, MemoryRecord>();

/** Optional Sheet-backed persistence so state survives Render redeploys. */
let persistQueue: Promise<void> = Promise.resolve();
const pendingPersist = new Map<string, NodeJS.Timeout>();

function stateSyncEnabled(): boolean {
  return optionalEnv('STATE_SYNC_ENABLED', 'false') === 'true';
}

function getRecord(phone: string): MemoryRecord {
  let rec = store.get(phone);
  if (!rec) {
    rec = {
      messages: [],
      state: { bot_paused: false, offtopic_count: 0, opted_out: false, offers: [], processedMessages: [] },
      interactive: null,
      draft: null,
      updatedAt: new Date().toISOString(),
    };
    store.set(phone, rec);
  }
  return rec;
}

async function persistOne(phone: string): Promise<void> {
  const rec = store.get(phone);
  if (!rec) return;

  const messages = rec.messages.slice(-10);
  const statePayload = {
    bot_paused: rec.state.bot_paused ? 1 : 0,
    offtopic_count: Number(rec.state.offtopic_count ?? 0),
    opted_out: rec.state.opted_out ? 1 : 0,
    offers: rec.state.offers ?? [],
    processedMessages: rec.state.processedMessages ?? [],
  };

  await upsertRemoteState({
    phone,
    messagesJson: JSON.stringify(messages),
    stateJson: JSON.stringify(statePayload),
    interactiveJson: JSON.stringify(rec.interactive ?? {}),
    draftJson: JSON.stringify(rec.draft ?? {}),
    updatedAt: rec.updatedAt || new Date().toISOString(),
  });
}

function schedulePersist(phone: string): void {
  if (!stateSyncEnabled()) return;
  const existing = pendingPersist.get(phone);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    pendingPersist.delete(phone);
    persistQueue = persistQueue
      .then(() => persistOne(phone))
      .catch((err) => console.error(`[StateSync] persist failed for ${phone}: ${errorMessage(err)}`));
  }, 400);
  pendingPersist.set(phone, timer);
}

/** Wait for all queued Sheet writes (used by tests and shutdown). */
export async function flushStatePersistence(): Promise<void> {
  const phones = [...pendingPersist.keys()];
  for (const phone of phones) {
    const timer = pendingPersist.get(phone);
    if (timer) clearTimeout(timer);
    pendingPersist.delete(phone);
    persistQueue = persistQueue
      .then(() => persistOne(phone))
      .catch((err) => console.error(`[StateSync] persist failed for ${phone}: ${errorMessage(err)}`));
  }
  await persistQueue;
}

/** Load all Sheet-backed state into the in-memory cache at startup. */
export async function hydrateRemoteState(): Promise<void> {
  if (!stateSyncEnabled()) return;
  const rows = await getRemoteStates();
  store.clear();

  const parse = (value: string, fallback: unknown): unknown => {
    try {
      return value ? JSON.parse(value) : fallback;
    } catch {
      return fallback;
    }
  };

  for (const row of rows) {
    const messages = (parse(row.messagesJson, []) as Array<{
      role: string;
      content: string;
      created_at: string;
    }>).map((m) => ({
      role: m.role === 'assistant' ? ('assistant' as MessageRole) : ('user' as MessageRole),
      content: String(m.content ?? ''),
      created_at: String(m.created_at ?? new Date().toISOString()),
    }));

    const stateObj = parse(row.stateJson, {}) as {
      bot_paused?: number;
      offtopic_count?: number;
      opted_out?: number;
      offers?: SlotSuggestion[];
      processedMessages?: string[];
    };

    const interactive = parse(row.interactiveJson, null) as InteractiveSession | null;
    const interactiveMatchesNiche =
      interactive && typeof interactive === 'object' && !Array.isArray(interactive)
        ? !interactive.niche || interactive.niche === botNiche()
        : false;

    const draft = parse(row.draftJson, null) as PetDraft | null;
    const validDraft =
      draft && typeof draft === 'object' && !Array.isArray(draft) && botNiche() === 'pet_boarding'
        ? draft
        : null;

    store.set(row.phone, {
      messages,
      state: {
        bot_paused: Boolean(stateObj.bot_paused),
        offtopic_count: Number(stateObj.offtopic_count ?? 0),
        opted_out: Boolean(stateObj.opted_out),
        offers: Array.isArray(stateObj.offers) ? stateObj.offers : [],
        processedMessages: Array.isArray(stateObj.processedMessages) ? stateObj.processedMessages : [],
      },
      interactive: interactiveMatchesNiche ? interactive : null,
      draft: validDraft,
      updatedAt: row.updatedAt || new Date().toISOString(),
    });
  }
  console.log(`[StateSync] hydrated ${rows.length} phone(s) from ChatState`);
}

/** Test hook to reset the in-memory store and timers. */
export function __resetDbForTests(): void {
  store.clear();
  pendingPersist.clear();
  persistQueue = Promise.resolve();
}

export function addMessage(phone: string, role: MessageRole, content: string): void {
  try {
    const rec = getRecord(phone);
    rec.messages.push({
      role,
      content: String(content ?? ''),
      created_at: new Date().toISOString(),
    });
    rec.updatedAt = new Date().toISOString();
    schedulePersist(phone);
  } catch (err) {
    console.error(`[DB] addMessage failed: ${errorMessage(err)}`);
  }
}

/** Last `n` messages for a phone, oldest first (defaults to 10 for context). */
export function getRecent(phone: string, n = 10): RecentMessage[] {
  try {
    const rec = store.get(phone);
    if (!rec || !rec.messages.length) return [];
    const slice = rec.messages.slice(-Math.max(0, n));
    return slice.map((row) => ({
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
    let count = 0;
    for (const rec of store.values()) {
      for (const m of rec.messages) {
        if (m.created_at >= iso) count++;
      }
    }
    return count;
  } catch (err) {
    console.error(`[DB] getMessageCountSince failed: ${errorMessage(err)}`);
    return 0;
  }
}

export function getState(phone: string): BotState {
  try {
    const rec = store.get(phone);
    return {
      bot_paused: Boolean(rec?.state.bot_paused),
      opted_out: Boolean(rec?.state.opted_out),
    };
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
    const rec = getRecord(phone);
    rec.state.opted_out = optedOut;
    rec.updatedAt = new Date().toISOString();
    schedulePersist(phone);
  } catch (err) {
    console.error(`[DB] setOptedOut failed: ${errorMessage(err)}`);
  }
}

export function setPaused(phone: string, paused: boolean): void {
  try {
    const rec = getRecord(phone);
    rec.state.bot_paused = paused;
    rec.updatedAt = new Date().toISOString();
    schedulePersist(phone);
  } catch (err) {
    console.error(`[DB] setPaused failed: ${errorMessage(err)}`);
  }
}

/** Returns true when this WhatsApp message id has already been processed. */
export function markMessageProcessed(id: string, phone: string): boolean {
  try {
    const rec = getRecord(phone);
    if (!rec.state.processedMessages) {
      rec.state.processedMessages = [];
    }
    if (rec.state.processedMessages.includes(id)) {
      return true;
    }
    rec.state.processedMessages.push(id);
    rec.updatedAt = new Date().toISOString();
    schedulePersist(phone);
    return false;
  } catch (err) {
    console.error(`[DB] markMessageProcessed failed: ${errorMessage(err)}`);
    return false;
  }
}

export function countBotRepliesSince(phone: string, iso: string): number {
  try {
    const rec = store.get(phone);
    if (!rec) return 0;
    let count = 0;
    for (const m of rec.messages) {
      if (m.role === 'assistant' && m.created_at >= iso) {
        count++;
      }
    }
    return count;
  } catch (err) {
    console.error(`[DB] countBotRepliesSince failed: ${errorMessage(err)}`);
    return 0;
  }
}

/** Clear recent assistant replies so the per-minute rate limit can reset. */
export function clearRecentBotReplies(phone: string, sinceIso: string): void {
  try {
    const rec = store.get(phone);
    if (!rec) return;
    rec.messages = rec.messages.filter(
      (m) => !(m.role === 'assistant' && m.created_at >= sinceIso)
    );
    rec.updatedAt = new Date().toISOString();
    schedulePersist(phone);
  } catch (err) {
    console.error(`[DB] clearRecentBotReplies failed: ${errorMessage(err)}`);
  }
}

export function getOfftropicCount(phone: string): number {
  try {
    const rec = store.get(phone);
    return Number(rec?.state.offtopic_count ?? 0);
  } catch (err) {
    console.error(`[DB] getOfftopicCount failed: ${errorMessage(err)}`);
    return 0;
  }
}

export function incrementOfftopic(phone: string): number {
  try {
    const rec = getRecord(phone);
    rec.state.offtopic_count = Number(rec.state.offtopic_count ?? 0) + 1;
    rec.updatedAt = new Date().toISOString();
    schedulePersist(phone);
    return rec.state.offtopic_count;
  } catch (err) {
    console.error(`[DB] incrementOfftopic failed: ${errorMessage(err)}`);
    return 0;
  }
}

export function resetOfftopic(phone: string): void {
  try {
    const rec = store.get(phone);
    if (rec) {
      rec.state.offtopic_count = 0;
      rec.updatedAt = new Date().toISOString();
      schedulePersist(phone);
    }
  } catch (err) {
    console.error(`[DB] resetOfftopic failed: ${errorMessage(err)}`);
  }
}

export function saveOfferedSlots(phone: string, slots: SlotSuggestion[]): void {
  try {
    const rec = getRecord(phone);
    rec.state.offers = slots;
    rec.updatedAt = new Date().toISOString();
    schedulePersist(phone);
  } catch (err) {
    console.error(`[DB] saveOfferedSlots failed: ${errorMessage(err)}`);
  }
}

export function getOfferedSlots(phone: string): SlotSuggestion[] {
  try {
    const rec = store.get(phone);
    const parsed = rec?.state.offers ?? [];
    return Array.isArray(parsed)
      ? parsed.filter(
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
  if (botNiche() !== 'pet_boarding') return null;
  try {
    const rec = store.get(phone);
    if (!rec?.draft) return null;
    return rec.draft;
  } catch (err) {
    console.error(`[DB] getPetDraft failed: ${errorMessage(err)}`);
    return null;
  }
}

export function savePetDraft(phone: string, draft: PetDraft): void {
  try {
    const rec = getRecord(phone);
    rec.draft = draft;
    rec.updatedAt = new Date().toISOString();
    schedulePersist(phone);
  } catch (err) {
    console.error(`[DB] savePetDraft failed: ${errorMessage(err)}`);
  }
}

export function clearPetDraft(phone: string): void {
  try {
    const rec = store.get(phone);
    if (rec) {
      rec.draft = null;
      rec.updatedAt = new Date().toISOString();
      schedulePersist(phone);
    }
  } catch (err) {
    console.error(`[DB] clearPetDraft failed: ${errorMessage(err)}`);
  }
}

export function getInteractiveSession(phone: string): InteractiveSession | null {
  try {
    const rec = store.get(phone);
    if (!rec?.interactive) return null;
    const session = rec.interactive;
    if (session.niche && session.niche !== botNiche()) return null;
    return session;
  } catch (err) {
    console.error(`[DB] getInteractiveSession failed: ${errorMessage(err)}`);
    return null;
  }
}

export function saveInteractiveSession(phone: string, session: InteractiveSession): void {
  try {
    const stamped = { ...session, updatedAt: new Date().toISOString() };
    const rec = getRecord(phone);
    rec.interactive = stamped;
    rec.updatedAt = stamped.updatedAt;
    schedulePersist(phone);
  } catch (err) {
    console.error(`[DB] saveInteractiveSession failed: ${errorMessage(err)}`);
  }
}

export function clearInteractiveSession(phone: string): void {
  try {
    const rec = store.get(phone);
    if (rec) {
      rec.interactive = null;
      rec.updatedAt = new Date().toISOString();
      schedulePersist(phone);
    }
  } catch (err) {
    console.error(`[DB] clearInteractiveSession failed: ${errorMessage(err)}`);
  }
}
