import { google } from 'googleapis';
import { botNiche, errorMessage, requireEnv } from './config';
import { clinicNow } from './time';

export type LeadStatus = 'new' | 'contacted' | 'booked' | 'needs_human' | 'quiet';

export type ClinicInfo = Record<string, string>;
export interface SlotSuggestion {
  date: string;
  time: string;
}
export interface SlotRow {
  date: string;
  time: string;
  status: string;
  bookedByPhone: string;
  bookedByName: string;
}
export interface LeadRow {
  timestamp: string;
  phone: string;
  name: string;
  firstMessage: string;
  lastMessage: string;
  status: LeadStatus;
  notes: string;
}
export interface LeadFields {
  name?: string;
  firstMessage?: string;
  lastMessage?: string;
  status?: LeadStatus;
  notes?: string;
}
export interface UpsertResult {
  isNew: boolean;
  previousStatus?: LeadStatus;
}

/** Persisted conversation state row in the `ChatState` tab. */
export interface RemoteStateRow {
  phone: string;
  messagesJson: string;
  stateJson: string;
  interactiveJson: string;
  draftJson: string;
  updatedAt: string;
}

/** Minimal shape of the Sheets v4 values API (also used by the tests). */
export interface SheetsApiLike {
  spreadsheets: {
    values: {
      get(params: { spreadsheetId: string; range: string }): Promise<{ data: { values?: unknown[][] | null } }>;
      update(params: {
        spreadsheetId: string;
        range: string;
        valueInputOption: string;
        requestBody: { values: unknown[][] };
      }): Promise<unknown>;
      append(params: {
        spreadsheetId: string;
        range: string;
        valueInputOption: string;
        insertDataOption?: string;
        requestBody: { values: unknown[][] };
      }): Promise<unknown>;
    };
  };
}

let realApi: SheetsApiLike | null = null;
let injectedApi: SheetsApiLike | null = null;
let clinicCache: { value: ClinicInfo; expiresAt: number } | null = null;
let petCache: { value: PetBusinessInfo; expiresAt: number } | null = null;

/** Test hook: replace the API client and clear caches. */
export function __setSheetsApiForTests(api: SheetsApiLike | null): void {
  injectedApi = api;
  clinicCache = null;
  petCache = null;
  if (api === null) realApi = null;
}

function api(): SheetsApiLike {
  if (injectedApi) return injectedApi;
  if (!realApi) {
    const auth = new google.auth.GoogleAuth({
      keyFile: requireEnv('GOOGLE_SERVICE_ACCOUNT_JSON'),
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });
    realApi = google.sheets({ version: 'v4', auth }) as unknown as SheetsApiLike;
  }
  return realApi;
}

function sheetId(): string {
  return requireEnv('SHEET_ID');
}

async function readRange(range: string): Promise<string[][]> {
  const response = await api().spreadsheets.values.get({ spreadsheetId: sheetId(), range });
  const values = response?.data?.values ?? [];
  return values.map((row) => (row ?? []).map((cell) => (cell == null ? '' : String(cell))));
}

async function writeRange(range: string, values: string[][]): Promise<void> {
  await api().spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values },
  });
}

async function appendRows(range: string, values: string[][]): Promise<void> {
  await api().spreadsheets.values.append({
    spreadsheetId: sheetId(),
    range,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values },
  });
}

/** Read all persisted conversation-state rows from `ChatState!A:F`. */
export async function getRemoteStates(): Promise<RemoteStateRow[]> {
  try {
    const rows = await readRange('ChatState!A:F');
    return rows
      .filter((row) => {
        const phone = (row[0] ?? '').trim();
        return phone !== '' && phone.toLowerCase() !== 'phone';
      })
      .map((row) => ({
        phone: (row[0] ?? '').trim(),
        messagesJson: row[1] ?? '',
        stateJson: row[2] ?? '',
        interactiveJson: row[3] ?? '',
        draftJson: row[4] ?? '',
        updatedAt: row[5] ?? '',
      }));
  } catch (err) {
    console.error(`[Sheets] getRemoteStates failed: ${errorMessage(err)}`);
    return [];
  }
}

/** Upsert one phone's conversation state into `ChatState`. */
export async function upsertRemoteState(row: RemoteStateRow): Promise<boolean> {
  return withWriteLock(async () => {
    try {
      const rows = await readRange('ChatState!A:F');
      const index = rows.findIndex((candidate) => (candidate[0] ?? '').trim() === row.phone);
      const values = [
        row.messagesJson,
        row.stateJson,
        row.interactiveJson,
        row.draftJson,
        row.updatedAt,
      ];
      if (index === -1) {
        await appendRows('ChatState!A:F', [[row.phone, ...values]]);
      } else {
        await writeRange(`ChatState!B${index + 1}:F${index + 1}`, [values]);
      }
      return true;
    } catch (err) {
      console.error(`[Sheets] upsertRemoteState failed: ${errorMessage(err)}`);
      return false;
    }
  });
}

/** Serializes all sheet writes so two messages cannot double-book a slot. */
let writeChain: Promise<unknown> = Promise.resolve();
function withWriteLock<T>(task: () => Promise<T>): Promise<T> {
  const result = writeChain.then(task, task);
  writeChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/**
 * Per-slot mutex: bookings for different slots never block each other, while
 * two check-and-book attempts for the SAME slot are strictly serialized.
 */
const slotLocks = new Map<string, Promise<unknown>>();
function withSlotLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = slotLocks.get(key) ?? Promise.resolve();
  const result = previous.then(task, task);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  slotLocks.set(key, settled);
  void settled.then(() => {
    if (slotLocks.get(key) === settled) slotLocks.delete(key);
  });
  return result;
}

function asStatus(value: string | undefined): LeadStatus {
  const allowed: LeadStatus[] = ['new', 'contacted', 'booked', 'needs_human', 'quiet'];
  const status = String(value ?? '').trim() as LeadStatus;
  return allowed.includes(status) ? status : 'new';
}

/** Normalise YYYY-M-D to zero-padded YYYY-MM-DD so sorting and matching work. */
export function normalizeSlotDate(value: string): string {
  const date = String(value ?? '').trim();
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(date);
  if (match) return `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  return date;
}

/** Normalise H:mm to zero-padded HH:mm. */
export function normalizeSlotTime(value: string): string {
  const time = String(value ?? '').trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (match) return `${match[1].padStart(2, '0')}:${match[2]}`;
  return time;
}

/** Clinic facts, cached for five minutes. Nothing about the clinic is hard-coded here. */
export async function getClinicInfo(): Promise<ClinicInfo> {
  if (clinicCache && clinicCache.expiresAt > Date.now()) return clinicCache.value;
  try {
    const rows = await readRange('Clinic!A:B');
    const value: ClinicInfo = {};
    for (const row of rows) {
      const key = (row[0] ?? '').trim();
      if (!key || key.toLowerCase() === 'key') continue;
      value[key] = (row[1] ?? '').trim();
    }
    clinicCache = { value, expiresAt: Date.now() + 5 * 60 * 1000 };
    return value;
  } catch (err) {
    console.error(`[Sheets] getClinicInfo failed: ${errorMessage(err)}`);
    return clinicCache?.value ?? {};
  }
}

/** Pet business facts from the Sheet, cached for five minutes. */
export async function getPetBusinessInfo(): Promise<PetBusinessInfo> {
  if (petCache && petCache.expiresAt > Date.now()) return petCache.value;
  try {
    const [infoRows, branchRows, serviceRows] = await Promise.all([
      readRange('PetInfo!A:B'),
      readRange('PetBranches!A:E'),
      readRange('PetServices!A:D'),
    ]);

    const info: Record<string, string> = {};
    for (const row of infoRows) {
      const key = (row[0] ?? '').trim();
      if (key && key.toLowerCase() !== 'key') info[key] = (row[1] ?? '').trim();
    }

    const branches: PetBranchRow[] = branchRows
      .filter((row) => {
        const name = (row[0] ?? '').trim();
        return name !== '' && name.toLowerCase() !== 'branch_name';
      })
      .map((row) => ({
        branchName: (row[0] ?? '').trim(),
        address: (row[1] ?? '').trim(),
        hours: (row[2] ?? '').trim(),
        phones: (row[3] ?? '').trim(),
        highlights: (row[4] ?? '').trim(),
      }));

    const services: PetServiceRow[] = serviceRows
      .filter((row) => {
        const name = (row[0] ?? '').trim();
        return name !== '' && name.toLowerCase() !== 'service_name';
      })
      .map((row) => ({
        serviceName: (row[0] ?? '').trim(),
        details: (row[1] ?? '').trim(),
        price: (row[2] ?? '').trim(),
        quoteNote: (row[3] ?? '').trim(),
      }));

    const value: PetBusinessInfo = { info, branches, services };
    petCache = { value, expiresAt: Date.now() + 5 * 60 * 1000 };
    return value;
  } catch (err) {
    console.error(`[Sheets] getPetBusinessInfo failed: ${errorMessage(err)}`);
    return petCache?.value ?? { info: {}, branches: [], services: [] };
  }
}

/** Insert a lead if the phone is new, otherwise merge the supplied columns. */
export async function upsertLead(
  phone: string,
  fields: LeadFields = {},
): Promise<UpsertResult> {
  // Pet-boarding mode only uses the Bookings tab; there is no Leads tab.
  if (botNiche() === 'pet_boarding') return { isNew: false };
  return withWriteLock(async () => {
    try {
      const rows = await readRange('Leads!A:G');
      const index = rows.findIndex((row) => (row[1] ?? '').trim() === phone);

      if (index === -1) {
        await appendRows('Leads!A:G', [
          [
            new Date().toISOString(),
            phone,
            fields.name ?? '',
            fields.firstMessage ?? fields.lastMessage ?? '',
            fields.lastMessage ?? '',
            fields.status ?? 'new',
            fields.notes ?? '',
          ],
        ]);
        return { isNew: true };
      }

      const existing: LeadRow = {
        timestamp: rows[index][0] ?? '',
        phone,
        name: rows[index][2] ?? '',
        firstMessage: rows[index][3] ?? '',
        lastMessage: rows[index][4] ?? '',
        status: asStatus(rows[index][5]),
        notes: rows[index][6] ?? '',
      };

      await writeRange(`Leads!B${index + 1}:G${index + 1}`, [
        [
          phone,
          fields.name !== undefined ? fields.name : existing.name,
          fields.firstMessage !== undefined ? fields.firstMessage : existing.firstMessage,
          fields.lastMessage !== undefined ? fields.lastMessage : existing.lastMessage,
          fields.status !== undefined ? fields.status : existing.status,
          fields.notes !== undefined ? fields.notes : existing.notes,
        ],
      ]);
      return { isNew: false, previousStatus: existing.status };
    } catch (err) {
      console.error(`[Sheets] upsertLead failed: ${errorMessage(err)}`);
      return { isNew: false };
    }
  });
}

export async function getLead(phone: string): Promise<LeadRow | null> {
  if (botNiche() === 'pet_boarding') return null;
  try {
    const rows = await readRange('Leads!A:G');
    const row = rows.find((candidate) => (candidate[1] ?? '').trim() === phone);
    if (!row) return null;
    return {
      timestamp: row[0] ?? '',
      phone,
      name: row[2] ?? '',
      firstMessage: row[3] ?? '',
      lastMessage: row[4] ?? '',
      status: asStatus(row[5]),
      notes: row[6] ?? '',
    };
  } catch (err) {
    console.error(`[Sheets] getLead failed: ${errorMessage(err)}`);
    return null;
  }
}

export async function getLeads(): Promise<LeadRow[]> {
  if (botNiche() === 'pet_boarding') return [];
  try {
    const rows = await readRange('Leads!A:G');
    return rows
      .filter((row) => (row[1] ?? '').trim() !== '' && (row[1] ?? '').trim() !== 'phone')
      .map((row) => ({
        timestamp: row[0] ?? '',
        phone: (row[1] ?? '').trim(),
        name: row[2] ?? '',
        firstMessage: row[3] ?? '',
        lastMessage: row[4] ?? '',
        status: asStatus(row[5]),
        notes: row[6] ?? '',
      }));
  } catch (err) {
    console.error(`[Sheets] getLeads failed: ${errorMessage(err)}`);
    return [];
  }
}

/** Up to `limit` upcoming free slots, sorted by date then time. */
export async function getFreeSlots(limit = 3): Promise<SlotSuggestion[]> {
  try {
    const rows = await readRange('Slots!A:E');
    // Ignore anything starting within the next 30 minutes.
    const cutoff = clinicNow(new Date(Date.now() + 30 * 60 * 1000));
    const free: SlotSuggestion[] = [];

    for (const row of rows) {
      const date = normalizeSlotDate(row[0] ?? '');
      const time = normalizeSlotTime(row[1] ?? '');
      const status = (row[2] ?? '').trim().toLowerCase();
      if (status !== 'free' || !date || !time) continue;
      if (date < cutoff.date || (date === cutoff.date && time <= cutoff.time)) continue;
      free.push({ date, time });
    }

    free.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
    return free.slice(0, Math.max(0, limit));
  } catch (err) {
    console.error(`[Sheets] getFreeSlots failed: ${errorMessage(err)}`);
    return [];
  }
}

/** Upcoming free slots on one date, sorted by time. */
export async function getFreeSlotsForDate(date: string, limit = 10): Promise<SlotSuggestion[]> {
  try {
    const slots = await getFreeSlots(200);
    return slots.filter((slot) => slot.date === normalizeSlotDate(date)).slice(0, limit);
  } catch (err) {
    console.error(`[Sheets] getFreeSlotsForDate failed: ${errorMessage(err)}`);
    return [];
  }
}

export async function getBookedSlotsForDate(date: string): Promise<SlotRow[]> {
  try {
    const wanted = normalizeSlotDate(date);
    const rows = await readRange('Slots!A:E');
    return rows
      .filter(
        (row) =>
          normalizeSlotDate(row[0] ?? '') === wanted &&
          (row[2] ?? '').trim().toLowerCase() === 'booked',
      )
      .map((row) => ({
        date: normalizeSlotDate(row[0] ?? ''),
        time: normalizeSlotTime(row[1] ?? ''),
        status: (row[2] ?? '').trim(),
        bookedByPhone: (row[3] ?? '').trim(),
        bookedByName: (row[4] ?? '').trim(),
      }));
  } catch (err) {
    console.error(`[Sheets] getBookedSlotsForDate failed: ${errorMessage(err)}`);
    return [];
  }
}

/**
 * "Atomic-ish" booking: under the write lock, re-read the row, confirm it is
 * still free, write booked, then re-read to verify. Returns true only on a
 * verified booking.
 */
/** Pet-boarding booking row, written to the `Bookings` tab. */
export interface PetBookingRow {
  timestamp: string;
  petParentName: string;
  whatsappNumber: string;
  dogNameBreed: string;
  service: string;
  branch: string;
  checkInDate: string;
  checkOutDate: string;
  notes: string;
}

export interface PetBranchRow {
  branchName: string;
  address: string;
  hours: string;
  phones: string;
  highlights: string;
}
export interface PetServiceRow {
  serviceName: string;
  details: string;
  price: string;
  quoteNote: string;
}
export interface PetBusinessInfo {
  info: Record<string, string>;
  branches: PetBranchRow[];
  services: PetServiceRow[];
}

/**
 * PET_BOARDING_MODE: append one confirmed booking to `Bookings!A:I`.
 * Column order is fixed: Timestamp, Pet Parent Name, WhatsApp Number,
 * Dog Name & Breed, Service, Branch, Check-in Date, Check-out Date,
 * Notes / Special Requests. The clinic `Slots` code above is untouched.
 */
export async function appendPetBooking(booking: PetBookingRow): Promise<boolean> {
  return withWriteLock(async () => {
    try {
      await appendRows('Bookings!A:I', [
        [
          booking.timestamp,
          booking.petParentName,
          booking.whatsappNumber,
          booking.dogNameBreed,
          booking.service,
          booking.branch,
          booking.checkInDate,
          booking.checkOutDate,
          booking.notes,
        ],
      ]);
      return true;
    } catch (err) {
      console.error(`[Sheets] appendPetBooking failed: ${errorMessage(err)}`);
      return false;
    }
  });
}

export async function bookSlot(
  date: string,
  time: string,
  phone: string,
  name: string,
): Promise<boolean> {
  const wantedDate = normalizeSlotDate(date);
  const wantedTime = normalizeSlotTime(time);
  return withSlotLock(`${wantedDate}|${wantedTime}`, () =>
    withWriteLock(async () => {
      try {
        const rows = await readRange('Slots!A:E');
        const index = rows.findIndex(
          (row) =>
            normalizeSlotDate(row[0] ?? '') === wantedDate &&
            normalizeSlotTime(row[1] ?? '') === wantedTime,
        );
        if (index === -1) return false;
        if ((rows[index][2] ?? '').trim().toLowerCase() !== 'free') return false;

        const rowNumber = index + 1;
        await writeRange(`Slots!C${rowNumber}:E${rowNumber}`, [['booked', phone, name]]);

        const verification = await readRange(`Slots!A${rowNumber}:E${rowNumber}`);
        const row = verification[0] ?? [];
        return (
          (row[2] ?? '').trim().toLowerCase() === 'booked' &&
          (row[3] ?? '').trim() === phone
        );
      } catch (err) {
        console.error(`[Sheets] bookSlot failed: ${errorMessage(err)}`);
        return false;
      }
    }),
  );
}
