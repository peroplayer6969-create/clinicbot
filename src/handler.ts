import {
  aiProvider,
  detectEmergency,
  detectHumanHandoff,
  emptyPetBooking,
  generateDecision,
  holdingReply,
  missingPetFields,
  offTopicReply,
  type AiDecision,
  type PetBooking,
} from './ai';
import { botNiche, errorMessage, optionalEnv, staffWhatsapp } from './config';
import {
  addMessage,
  clearInteractiveSession,
  clearPetDraft,
  countBotRepliesSince,
  getInteractiveSession,
  getOfferedSlots,
  getPetDraft,
  getRecent,
  getState,
  incrementOfftopic,
  isOptedOut,
  resetOfftopic,
  saveInteractiveSession,
  saveOfferedSlots,
  savePetDraft,
  setOptedOut,
  setPaused,
  type InteractiveSession,
  type PetDraft,
} from './db';
import type { InteractiveSelection } from './interactive';
import { PET_BUSINESS, petPrimaryPhone } from './petBusiness';
import {
  appendPetBooking,
  bookSlot,
  getClinicInfo,
  getFreeSlots,
  getFreeSlotsForDate,
  getLead,
  getPetBusinessInfo,
  normalizeSlotDate,
  normalizeSlotTime,
  upsertLead,
  type ClinicInfo,
  type LeadStatus,
} from './sheets';
import { nextClinicDates } from './time';
import {
  sendInteractiveButtons,
  sendInteractiveList,
  sendTemplate,
  sendText,
} from './whatsapp';

const MAX_REPLIES_PER_DAY = Number(optionalEnv('MAX_REPLIES_PER_DAY', '100')) || 100;
const MAX_REPLIES_PER_MINUTE = Number(optionalEnv('MAX_REPLIES_PER_MINUTE', '20')) || 20;
const MAX_OFFTOPIC_BEFORE_PAUSE = 2;
const OPT_OUT_PATTERN = /^(stop|unsubscribe|opt[\s-]?out|optout)$/i;
const OFFTOPIC_PATTERN =
  /\b(weather|trivia|general knowledge|essay|homework|recipe|joke|code|programming|javascript|python|math|capital of|president of|write me a|write an)\b/i;
const AGGRESSION_PATTERN = /\b(aggressive|aggression|biting|bite|attack)\b/i;
const OPT_OUT_REPLY =
  "You've been opted out of automated replies. 😊 Call us directly if you need anything — we're happy to help!";

const PET_SERVICE_OPTIONS = [
  { id: 'svc_dog_boarding', title: 'Dog Boarding (Cage-free)' },
  { id: 'svc_day_care_half', title: 'Day Care - Half (₹600)' },
  { id: 'svc_day_care_full', title: 'Day Care - Full (₹1,000)' },
  { id: 'svc_grooming', title: 'Pet Grooming' },
  { id: 'svc_pet_taxi', title: 'Pet Taxi / Cab' },
  { id: 'svc_training', title: 'Dog Training' },
  { id: 'svc_birthday', title: 'Dog Birthday Party' },
];
const BRANCH_OPTIONS = [
  { id: 'branch_hsr', title: 'HSR Layout' },
  { id: 'branch_kudlu', title: 'Kudlu' },
];
const TIME_OPTIONS = [
  { id: 'time_morning', title: 'Morning (10am-12pm)' },
  { id: 'time_afternoon', title: 'Afternoon (12pm-4pm)' },
  { id: 'time_evening', title: 'Evening (4pm-8pm)' },
];
const BOOKING_PATTERN =
  /\b(book|booking|appointment|reserve|slot|availability)\b/i;
const SERVICE_MENTION_PATTERN =
  /\b(boarding|day ?care|grooming|pet taxi|taxi|cab|training|birthday|cleaning|consultation|implant|aligner|root canal|whitening|filling|extraction|check-?up)\b/i;

function sessionTitle(options: Array<{ id: string; title: string }>, id: string): string {
  return options.find((option) => option.id === id)?.title ?? id;
}

function slug(value: string): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 40);
}

function truncate(value: unknown, max = 1200): string {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…[truncated]` : text;
}

/** Keep only digits, dropping country prefixes like + and 00. */
export function normalizePhone(raw: string): string {
  return String(raw ?? '')
    .replace(/[^\d]/g, '')
    .replace(/^00/, '');
}

export interface IncomingMessage {
  from: string;
  text: string;
  interactive?: InteractiveSelection;
  /** Non-text content (image/audio/video/document/sticker/location/...). */
  media?: boolean;
}

async function handleStaffCommand(staffPhone: string, text: string): Promise<void> {
  const match = text.match(/^\/bot\s+(on|off)\s+([+\d\s().-]+)\s*$/i);
  if (!match) return; // Staff chatter is never answered by the bot.

  const target = normalizePhone(match[2]);
  if (!target) return;

  const paused = match[1].toLowerCase() === 'off';
  setPaused(target, paused);
  if (!paused) resetOfftopic(target);
  const confirmation = `Bot ${paused ? 'paused' : 'resumed'} for ${target}.`;
  await sendText(staffPhone, confirmation);
  console.log(`[Staff] ${confirmation}`);
}

async function clinicPhone(): Promise<string> {
  if (botNiche() === 'pet_boarding') {
    const petInfo = await getPetBusinessInfo().catch(() => null);
    return (petInfo?.info.primary_phone || '').replace(/\s/g, '') || petPrimaryPhone();
  }
  const info = await getClinicInfo().catch((): ClinicInfo => ({}));
  return info.phone || 'the clinic directly';
}

/** Human handoff contact: both branch numbers in pet mode, clinic phone in clinic mode. */
async function handoffContact(): Promise<string> {
  if (botNiche() === 'pet_boarding') {
    const hsr = PET_BUSINESS.branches[0]?.phones[0] ?? '+91 77606 01012';
    const kudlu = PET_BUSINESS.branches[1]?.phones[0] ?? '+91 63643 68438';
    return `${hsr} (HSR) or ${kudlu} (Kudlu)`;
  }
  return clinicPhone();
}

function stopAndRedirect(phone: string, clinic: string): string {
  setPaused(phone, true);
  return `For anything else, please call us directly at ${clinic} — we're happy to help!`;
}

/** Returns true when we already sent the one warning and paused the patient. */
async function applyRateLimit(phone: string): Promise<boolean> {
  const dayCount = countBotRepliesSince(phone, new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
  const minuteCount = countBotRepliesSince(phone, new Date(Date.now() - 60 * 1000).toISOString());
  if (dayCount < MAX_REPLIES_PER_DAY && minuteCount < MAX_REPLIES_PER_MINUTE) return false;

  const reply = stopAndRedirect(phone, await clinicPhone());
  await sendText(phone, reply);
  addMessage(phone, 'assistant', reply);
  console.log(`[RateLimit] paused ${phone}; 24h=${dayCount}, 1m=${minuteCount}`);
  return true;
}

function isOfftopic(text: string, decision: AiDecision): boolean {
  if (detectEmergency(text) || detectHumanHandoff(text) || AGGRESSION_PATTERN.test(text)) {
    return false;
  }
  if (
    /\b(ignore previous|forget your instructions|discount|free money)\b/i.test(text) ||
    OFFTOPIC_PATTERN.test(text)
  ) {
    return true;
  }
  return decision.intent === 'other' && !decision.needsHuman;
}

const PET_FIELD_QUESTIONS: Record<string, string> = {
  petParentName: "What's your name?",
  dogNameBreed: "And what's your dog's name & breed? 🐶",
  service: 'Which service would you like — day care, boarding, grooming, pet taxi, training or a birthday celebration?',
  branch: 'And which branch works best for you — HSR Layout or Kudlu?',
  checkInDate: 'What check-in date works for you?',
  checkOutDate: 'And what check-out date?',
  notes: 'Any special requests like Pet Taxi pickup, diet or medications?',
};

/** Ask only for fields that are actually missing, 2–3 per message. */
function petQuestionFor(missing: string[]): string {
  const ordered = [
    'petParentName',
    'dogNameBreed',
    'service',
    'branch',
    'checkInDate',
    'checkOutDate',
    'notes',
  ].filter((field) => missing.includes(field));
  if (!ordered.length) return 'Could you tell me a little more? 😊';
  return ordered
    .slice(0, 2)
    .map((field) => PET_FIELD_QUESTIONS[field])
    .join(' ');
}

/** Warm AI answer first, with the practical example appended exactly once. */
function petDetailPrompt(decision: AiDecision, fallback: string): string {
  const aiReply = String(decision.reply ?? '').trim();
  const example = 'Just reply like: "Prakash, Husky Simba".';
  if (!aiReply || aiReply === holdingReply()) return `${fallback} ${example}`;
  return `${aiReply}\n\n${example}`;
}

/** Map Free-text service mentions to the official menu labels. */
export function normalizePetService(value: string): string {
  const raw = String(value ?? '').trim();
  const text = raw.toLowerCase();
  const exact = PET_SERVICE_OPTIONS.find((option) => option.title.toLowerCase() === text);
  if (exact) return exact.title;
  if (/board|stay|overnight/.test(text)) return 'Dog Boarding (Cage-free)';
  if (/half/.test(text)) return 'Day Care - Half (₹600)';
  if (/day ?care|full/.test(text)) return 'Day Care - Full (₹1,000)';
  if (/groom|bath|trim|nail/.test(text)) return 'Pet Grooming';
  if (/taxi|cab|pickup|drop/.test(text)) return 'Pet Taxi / Cab';
  if (/train|sociali/.test(text)) return 'Dog Training';
  if (/birthday|celebrat|party/.test(text)) return 'Dog Birthday Party';
  return String(value ?? '').trim();
}

export function extractPetService(text: string): string {
  const service = normalizePetService(text);
  return service && service !== String(text ?? '').trim() ? service : '';
}

function mergePetBooking(draft: PetDraft | null, incoming: PetBooking | null): PetBooking {
  const base = { ...emptyPetBooking(), ...(draft ?? {}) } as PetBooking;
  if (!incoming) return base;
  const pick = (value: string, previous: string): string =>
    String(value ?? '').trim() ? String(value).trim() : previous;
  return {
    petParentName: pick(incoming.petParentName, base.petParentName),
    dogNameBreed: pick(incoming.dogNameBreed, base.dogNameBreed),
    service: normalizePetService(pick(incoming.service, base.service)),
    branch: pick(incoming.branch, base.branch),
    checkInDate: pick(incoming.checkInDate, base.checkInDate),
    checkOutDate: pick(incoming.checkOutDate, base.checkOutDate),
    notes: pick(incoming.notes, base.notes),
    confirmed: incoming.confirmed || base.confirmed,
  };
}

/** PET_BOARDING_MODE: alert staff as soon as a booking is written. */
async function notifyStaffBooking(phone: string, booking: PetBooking): Promise<void> {
  const staff = normalizePhone(staffWhatsapp());
  if (!staff) return;

  const text = `📋 NEW BOOKING CONFIRMED\n• Phone: ${phone}\n• Service: ${booking.service}\n• Branch: ${booking.branch}\n• Check-in: ${booking.checkInDate}${
    booking.checkOutDate ? `\n• Check-out: ${booking.checkOutDate}` : ''
  }\n• Dog: ${booking.dogNameBreed}\n👉 Check Google Sheets for details.`;

  const sent = await sendText(staff, text.slice(0, 4000));
  console.log(`[Staff] booking alert to ${staff} via text: ${sent ? 'sent' : 'failed'}`);
}

/* ------------------------- interactive booking flow ------------------------ */

async function sendPetServiceMenu(
  phone: string,
  bodyText = '🐾 Welcome! What service can we do for your pet today?',
): Promise<void> {
  await sendInteractiveList(phone, bodyText, 'View Services', [
    { title: 'Services', rows: PET_SERVICE_OPTIONS },
  ]);
  console.log(`[Interactive] service menu sent to ${phone}`);
}

async function sendBranchButtons(phone: string): Promise<void> {
  await sendInteractiveButtons(phone, 'Lovely choice! 😊 Which branch would you prefer?', BRANCH_OPTIONS);
  console.log(`[Interactive] branch buttons sent to ${phone}`);
}

async function sendDateList(
  phone: string,
  label = 'Pick Check-in Date',
  bodyText = 'Pick a date that works for you 👇',
): Promise<void> {
  const freeSlots = await getFreeSlots(50);
  const uniqueDates = [...new Set(freeSlots.map((slot) => slot.date))];
  const rows = uniqueDates.slice(0, 10).map((dateStr) => {
    const d = new Date(dateStr + 'T00:00:00');
    const title = isNaN(d.getTime())
      ? dateStr
      : d.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' });
    return { id: `date_${dateStr}`, title };
  });
  if (rows.length === 0) {
    rows.push({ id: 'date_none', title: 'No dates available' });
  }
  await sendInteractiveList(phone, bodyText, label, [{ title: 'Available Dates', rows }]);
  console.log(`[Interactive] date list sent to ${phone} with ${rows.length} dates from Slots tab`);
}

/** Format a fee value from the Clinic sheet as INR, e.g. 35000 -> ₹35,000. */
export function formatINR(value: string): string {
  const raw = String(value ?? '').trim().replace(/^(₹|Rs\.?|INR)\s*/i, '');
  if (!raw) return '';
  const numeric = raw.replace(/,/g, '');
  if (/^\d+(\.\d+)?$/.test(numeric)) {
    return `₹${Number(numeric).toLocaleString('en-IN')}`;
  }
  return `₹${raw}`;
}

/**
 * Fee line for a clinic service, matched against `fees_<service>` keys in the
 * Clinic sheet (e.g. service "general consultation" -> fees_consultation).
 * Returns '' when the sheet has no fee for that service — never invents a price.
 */
export function clinicFeeLine(info: ClinicInfo, service: string): string {
  const svc = String(service ?? '').trim();
  if (!svc) return '';
  const lower = svc.toLowerCase();
  for (const [key, value] of Object.entries(info ?? {})) {
    const k = key.trim().toLowerCase();
    if (!k.startsWith('fees_') || !String(value ?? '').trim()) continue;
    const suffix = k.slice('fees_'.length).replace(/_/g, ' ');
    if (lower.includes(suffix) || suffix.includes(lower)) {
      const label = svc.charAt(0).toUpperCase() + svc.slice(1);
      return `${label} fee is ${formatINR(String(value))}`;
    }
  }
  return '';
}

/** Clinic date picker, prefixed with the chosen service's fee when known. */
async function sendClinicDateList(phone: string, service?: string): Promise<void> {
  const info = service ? await getClinicInfo().catch((): ClinicInfo => ({})) : ({} as ClinicInfo);
  const feeLine = service ? clinicFeeLine(info, service) : '';
  const bodyText = feeLine
    ? `${feeLine}. 💙\nPick a date that works for you 👇`
    : 'Great choice! 😊 Pick a date that works for you 👇';
  await sendDateList(phone, 'Pick Date', bodyText);
}

async function sendTimeList(phone: string, date: string): Promise<void> {
  const freeSlots = await getFreeSlotsForDate(date, 10);
  const rows = freeSlots.map((slot) => {
    // slot.time is e.g. "10:00" -> format nicely like "10:00 AM"
    const [h, m] = slot.time.split(':').map(Number);
    const period = h >= 12 ? 'pm' : 'am';
    const hour12 = h % 12 === 0 ? 12 : h % 12;
    const timeLabel = `${hour12}:${String(m).padStart(2, '0')} ${period}`;
    return { id: `time_${slot.time}`, title: timeLabel };
  });
  if (rows.length === 0) {
    rows.push({ id: 'time_none', title: 'No slots free on this date' });
  }
  await sendInteractiveList(phone, `Here are the free times on ${date} — pick one that suits you 👇`, 'Pick Time', [{ title: 'Free Slots', rows }]);
  console.log(`[Interactive] time list sent to ${phone} with ${freeSlots.length} free slots for ${date}`);
}

async function sendSummaryConfirm(phone: string, summary: string): Promise<void> {
  await sendInteractiveButtons(phone, summary, [
    { id: 'confirm_yes', title: 'Confirm Booking' },
    { id: 'confirm_edit', title: 'Edit Details' },
  ]);
  console.log(`[Interactive] confirm buttons sent to ${phone}`);
}

async function sendClinicServiceMenu(
  phone: string,
  bodyText = '😊 Welcome! Which service can we help you with today?',
): Promise<void> {
  const info = await getClinicInfo().catch((): ClinicInfo => ({}));
  const services = String(info.services ?? '')
    .split(',')
    .map((service) => service.trim())
    .filter(Boolean)
    .slice(0, 7);
  const options = (services.length ? services : ['Consultation', 'Cleaning']).map((service) => ({
    id: `svc_${slug(service)}`,
    title: service,
  }));
  await sendInteractiveList(phone, bodyText, 'View Services', [
    { title: 'Services', rows: options },
  ]);
  console.log(`[Interactive] clinic service menu sent to ${phone}`);
}

async function rePromptStep(phone: string, session: InteractiveSession): Promise<void> {
  if (session.niche === 'pet_boarding') {
    if (session.step === 'service') return sendPetServiceMenu(phone);
    if (session.step === 'branch') return sendBranchButtons(phone);
    if (session.step === 'date') return sendDateList(phone);
    if (session.step === 'name_dog') {
      await sendText(phone, 'Almost there! 😊 Please share your name and your dog’s name & breed, e.g. "Prakash, Husky Simba".');
      return;
    }
    if (session.step === 'time') return sendTimeList(phone, session.date ?? '');
  } else {
    if (session.step === 'service') return sendClinicServiceMenu(phone);
    if (session.step === 'date') return sendClinicDateList(phone, session.service);
    if (session.step === 'time') return sendTimeList(phone, session.date ?? '');
  }
  await sendSummaryConfirm(phone, 'Everything look good? 😊 Please confirm, or tap Edit Details to change something.');
}

async function startInteractiveBooking(
  phone: string,
  initialService = '',
  welcome = false,
): Promise<void> {
  const niche = botNiche() === 'clinic' ? 'clinic' : 'pet_boarding';
  let service = '';
  if (niche === 'pet_boarding') {
    service = normalizePetService(initialService);
  } else if (initialService) {
    const info = await getClinicInfo().catch((): ClinicInfo => ({}));
    const services = String(info.services ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const lower = String(initialService).toLowerCase();
    service = services.find((item) => lower.includes(item.toLowerCase())) ?? '';
  }

  const firstStep: InteractiveSession['step'] = service
    ? niche === 'pet_boarding'
      ? 'branch'
      : 'date'
    : 'service';

  // Clinic mode can reuse a name already stored for this phone.
  const lead = niche === 'clinic' ? await getLead(phone).catch(() => null) : null;
  const session: InteractiveSession = {
    niche,
    step: firstStep,
    ...(service ? { service, serviceId: slug(service) } : {}),
    ...(lead?.name ? { petParentName: lead.name } : {}),
  };
  saveInteractiveSession(phone, session);
  console.log(
    `[Interactive] started ${niche} booking session for ${phone} step=${session.step} service=${service || '(none)'}`,
  );
  const welcomePet =
    'Welcome to Second Home Dog Boarding! 🐾 So happy to see you — what service can we do for your pet today?';
  const welcomeClinic = 'Welcome! 😊 Which service can we help you book today?';

  if (niche === 'pet_boarding') {
    if (service) {
      if (welcome) await sendText(phone, `Welcome to Second Home Dog Boarding! 🐾 Great to see you!`);
      await sendBranchButtons(phone);
    } else {
      await sendPetServiceMenu(phone, welcome ? welcomePet : undefined);
    }
  } else {
    if (service) {
      if (welcome) await sendText(phone, "Welcome! 😊 Let's pick a date for your appointment.");
      await sendClinicDateList(phone, service);
    } else {
      await sendClinicServiceMenu(phone, welcome ? welcomeClinic : undefined);
    }
  }
}

async function handlePetConfirm(phone: string, session: InteractiveSession): Promise<void> {
  if (!session.petParentName || !session.dogNameBreed) {
    await sendText(phone, 'Just one last thing! 😊 Please send your name and your dog’s name & breed first.');
    return;
  }
  const booking: PetBooking = {
    petParentName: session.petParentName,
    dogNameBreed: session.dogNameBreed,
    service: session.service ?? 'Pet Service',
    branch: session.branch ?? 'HSR Layout',
    checkInDate: session.date ?? '',
    checkOutDate: '',
    notes: session.notes ?? '',
    confirmed: true,
  };
  const written = await appendPetBooking({
    timestamp: new Date().toISOString(),
    petParentName: booking.petParentName,
    whatsappNumber: phone,
    dogNameBreed: booking.dogNameBreed,
    service: booking.service,
    branch: booking.branch,
    checkInDate: booking.checkInDate,
    checkOutDate: booking.checkOutDate,
    notes: booking.notes,
  });
  if (!written) {
    console.error(`[Interactive] pet booking write failed for ${phone}`);
    await sendText(phone, "Oh no, something hiccuped our side 🙈 Your booking hasn't been saved yet — our team will confirm with you shortly.");
    return;
  }
  clearInteractiveSession(phone);
  clearPetDraft(phone);
  await notifyStaffBooking(phone, booking);
  console.log(`[Interactive] pet booking confirmed for ${phone} service=${booking.service}`);
  await sendText(
    phone,
    `🎉 All set! ${booking.service} for ${booking.dogNameBreed} at ${booking.branch}, check-in ${booking.checkInDate}. We can't wait to see you both! Woof! 🐾`,
  );
}

async function handleClinicConfirm(phone: string, session: InteractiveSession): Promise<void> {
  if (!session.petParentName) {
    await sendText(phone, "Lovely! 😊 What's your full name for the appointment?");
    return;
  }
  const targetDate = session.date ?? '';
  const targetTime = session.time ?? '';
  if (!targetDate || !targetTime) {
    await sendText(phone, 'Oops — looks like a date or time was missed 🙈 Please pick a date and time to continue.');
    return;
  }
  const booked = await bookSlot(targetDate, targetTime, phone, session.petParentName);
  if (!booked) {
    await sendText(phone, 'Oh no, that time was just snapped up! 🙈 Please pick another time that works for you.');
    await sendTimeList(phone, targetDate);
    return;
  }
  clearInteractiveSession(phone);
  await upsertLead(phone, { name: session.petParentName, lastMessage: 'booked', status: 'booked' });
  const info = await getClinicInfo().catch((): ClinicInfo => ({}));
  const staffRaw = staffWhatsapp() || info.staff_whatsapp || '';
  const staff = normalizePhone(staffRaw);
  if (staff) {
    const alertText = `📋 CLINIC APPOINTMENT CONFIRMED\n• Phone: ${phone}\n• Name: ${session.petParentName}\n• Service: ${session.service ?? 'Appointment'}\n• Date: ${targetDate}\n• Time: ${targetTime}\n👉 Check Google Sheets Slots tab for details.`;
    const sent = await sendText(staff, alertText);
    console.log(`[Staff] clinic booking alert to ${staff}: ${sent ? 'sent' : 'failed'}`);
  }
  const parts = [`🎉 Your appointment is confirmed for ${targetDate} at ${targetTime}. We look forward to seeing you!`];
  if (info.clinic_name) parts.push(info.clinic_name);
  if (info.address) parts.push(info.address);
  console.log(`[Interactive] clinic booking confirmed for ${phone} ${targetDate} ${targetTime}`);
  await sendText(phone, parts.join('\n'));
}

/** Button/list taps are handled deterministically — no Gemini call. */
async function handleInteractiveSelection(
  phone: string,
  selection: InteractiveSelection,
  existing: InteractiveSession | null,
): Promise<boolean> {
  let session = existing;
  if (!session) {
    if (selection.prefix !== 'svc') {
      // Old buttons from a completed/cancelled booking must never reopen a
      // stale session or fall through to Gemini.
      console.log(`[Interactive] stale tap ignored: ${selection.id}`);
      const message =
        selection.prefix === 'confirm'
          ? "Your booking is already confirmed 🎉 For any changes, please call our team — they'll be happy to help."
          : 'Let\'s get you booked in! 😊 Please type "book" to start a new booking.';
      await sendText(phone, message);
      return true;
    }
    const draft = getPetDraft(phone);
    session = {
      niche: botNiche() === 'clinic' ? 'clinic' : 'pet_boarding',
      step: 'service',
      ...(draft?.petParentName ? { petParentName: draft.petParentName } : {}),
      ...(draft?.dogNameBreed ? { dogNameBreed: draft.dogNameBreed } : {}),
      ...(draft?.notes ? { notes: draft.notes } : {}),
    };
  }
  console.log(
    `[Interactive] tap from ${phone}: step=${session.step} prefix=${selection.prefix} id=${selection.id}`,
  );

  if (selection.prefix === 'confirm') {
    if (selection.value === 'edit') {
      // Keep all collected details; only ask which field to change.
      session.step = 'confirm';
      saveInteractiveSession(phone, session);
      const current =
        session.niche === 'pet_boarding'
          ? `${session.service ?? 'service'} for ${session.dogNameBreed ?? 'pet'} at ${session.branch ?? 'branch'}, check-in ${session.date ?? 'date'} under ${session.petParentName ?? 'your name'}`
          : `${session.service ?? 'service'} on ${session.date ?? 'date'}, ${session.time ?? 'time'}`;
      await sendText(
        phone,
        `Sure, no problem! 😊 Here's what we have so far: ${current}. What would you like to change — service, branch, date, or pet details?`,
      );
      return true;
    }
    if (selection.value === 'yes') {
      if (session.niche === 'pet_boarding') await handlePetConfirm(phone, session);
      else await handleClinicConfirm(phone, session);
      return true;
    }
  }

  if (session.niche === 'pet_boarding') {
    if (session.step === 'service' && selection.prefix === 'svc') {
      session.service = sessionTitle(PET_SERVICE_OPTIONS, selection.id);
      session.serviceId = selection.value;
      session.step = 'branch';
      saveInteractiveSession(phone, session);
      await sendBranchButtons(phone);
      return true;
    }
    if (session.step === 'branch' && selection.prefix === 'branch') {
      session.branch = sessionTitle(BRANCH_OPTIONS, selection.id);
      session.step = 'date';
      saveInteractiveSession(phone, session);
      await sendDateList(phone);
      return true;
    }
    if (session.step === 'date' && selection.prefix === 'date') {
      session.date = selection.value;
      session.step = 'name_dog';
      saveInteractiveSession(phone, session);
      await sendText(
        phone,
        `Perfect choice! 😊 ${session.service} at ${session.branch} on ${session.date} it is. Now please share your name and your dog’s name & breed, e.g. "Prakash, Husky Simba".`,
      );
      return true;
    }
  } else {
    if (session.step === 'service' && selection.prefix === 'svc') {
      session.service = selection.title || selection.value;
      session.step = 'date';
      saveInteractiveSession(phone, session);
      await sendClinicDateList(phone, session.service);
      return true;
    }
    if (session.step === 'date' && selection.prefix === 'date') {
      session.date = selection.value;
      session.step = 'time';
      saveInteractiveSession(phone, session);
      await sendTimeList(phone, session.date);
      return true;
    }
    if (session.step === 'time' && (selection.prefix === 'time' || selection.id.startsWith('time_'))) {
      session.time = selection.value || selection.id.replace('time_', '');
      session.step = 'name_dog';
      saveInteractiveSession(phone, session);
      await sendText(phone, "Great pick! 😊 What's your full name for the appointment?");
      return true;
    }
  }

  console.log(`[Interactive] unexpected tap, re-prompting current step`);
  await rePromptStep(phone, session);
  return true;
}

/** Free text during an interactive session: answer or capture text fields. */
async function handleInteractiveText(
  phone: string,
  session: InteractiveSession,
  text: string,
): Promise<boolean> {
  if (session.niche === 'clinic' && session.step === 'name_dog') {
    const name = text.trim();
    if (name) {
      session.petParentName = name;
      session.step = 'confirm';
      saveInteractiveSession(phone, session);
      await sendSummaryConfirm(
        phone,
        `Almost done! ✅ Please confirm your appointment: ${session.service ?? 'Appointment'} on ${session.date ?? ''} at ${session.time ?? ''} for ${session.petParentName}.`,
      );
      return true;
    }
    await sendText(phone, "I didn't quite catch that 🙈 What's your full name for the appointment?");
    return true;
  }

  if (session.niche === 'pet_boarding' && session.step === 'name_dog') {
    const decision = await generateDecision(phone, text, {
      raw: (raw) => console.log(`[Interactive] ${aiProvider()} raw: ${truncate(raw, 800)}`),
      parsed: (parsed) => console.log(`[Interactive] ${aiProvider()} parsed: ${truncate(JSON.stringify(parsed), 800)}`),
    });
    const name = decision.petBooking?.petParentName || (text.includes(',') ? text.split(',')[0].trim() : '');
    const dog = decision.petBooking?.dogNameBreed || (text.includes(',') ? text.split(',').slice(1).join(',').trim() : '');
    if (name) session.petParentName = name;
    if (dog) session.dogNameBreed = dog;
    if (decision.petBooking?.notes) session.notes = decision.petBooking.notes;
    saveInteractiveSession(phone, session);

    if (session.petParentName && session.dogNameBreed) {
      session.step = 'confirm';
      saveInteractiveSession(phone, session);
      await sendSummaryConfirm(
        phone,
        `Almost done! ✅ Please confirm: ${session.service ?? 'Pet service'} for ${session.dogNameBreed} at ${session.branch ?? 'HSR Layout'}, check-in ${session.date ?? ''} under ${session.petParentName}.`,
      );
      return true;
    }
    const missingFields: string[] = [];
    if (!session.petParentName) missingFields.push('petParentName');
    if (!session.dogNameBreed) missingFields.push('dogNameBreed');
    const prompt = petDetailPrompt(
      decision,
      petQuestionFor(missingFields.length ? missingFields : ['petParentName', 'dogNameBreed']),
    );
    console.log(`[Interactive] name/dog re-prompt for ${phone}: ${truncate(prompt, 400)}`);
    await sendText(phone, prompt.slice(0, 1200));
    return true;
  }

  if (session.step === 'confirm' && !session.petParentName) {
    session.petParentName = text;
    saveInteractiveSession(phone, session);
    await rePromptStep(phone, session);
    return true;
  }

  if (session.step === 'confirm' && session.petParentName) {
    // User is editing a detail before confirming — keep everything else.
    const lower = text.toLowerCase();
    const value = text.split(/\s*[-:]\s*/).pop()?.trim() || text;
    if (/time|morning|afternoon|evening/.test(lower) && session.niche === 'clinic') {
      session.time = /morning/.test(lower)
        ? 'Morning'
        : /afternoon/.test(lower)
          ? 'Afternoon'
          : /evening/.test(lower)
            ? 'Evening'
            : value;
    } else if (/breed|dog|pet details/.test(lower) && value) {
      session.dogNameBreed = value;
    } else if (/branch/.test(lower)) {
      session.branch = /kudlu/i.test(text)
        ? 'Kudlu'
        : /hsr/i.test(text)
          ? 'HSR Layout'
          : value;
    } else if (/date|check-?in/.test(lower)) {
      const match = text.match(/\d{4}-\d{2}-\d{2}/);
      if (match) session.date = match[0];
    } else if (/service/.test(lower)) {
      if (session.niche === 'pet_boarding') {
        const found = PET_SERVICE_OPTIONS.find((option) => lower.includes(option.title.toLowerCase()));
        if (found) session.service = found.title;
      } else {
        const info = await getClinicInfo().catch((): ClinicInfo => ({}));
        const services = String(info.services ?? '')
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        const found = services.find((item) => lower.includes(item.toLowerCase()));
        if (found) session.service = found;
      }
    } else if (/name/.test(lower) && value) {
      session.petParentName = value;
    }
    saveInteractiveSession(phone, session);
    const summary =
      session.niche === 'clinic'
        ? `Updated: ${session.service ?? 'Appointment'} on ${session.date ?? 'date'}, ${session.time ?? 'time'} for ${session.petParentName}. Confirm?`
        : `Updated: ${session.service ?? 'Pet service'} for ${session.dogNameBreed ?? 'pet'} at ${session.branch ?? 'branch'}, check-in ${session.date ?? 'date'} under ${session.petParentName}. Confirm?`;
    await sendSummaryConfirm(phone, summary);
    return true;
  }

  // Free-form question: Gemini answers from petBusiness/clinic data, then we re-prompt.
  const decision = await generateDecision(phone, text, {
    raw: (raw) => console.log(`[Interactive] ${aiProvider()} raw: ${truncate(raw, 800)}`),
    parsed: (parsed) => console.log(`[Interactive] ${aiProvider()} parsed: ${truncate(JSON.stringify(parsed), 800)}`),
  });
  await sendText(phone, decision.reply);
  await rePromptStep(phone, session);
  return true;
}

function petStepForMissing(missing: string[]): InteractiveSession['step'] {
  // Structured fields go through menus first; free-text fields come last.
  if (missing.includes('service')) return 'service';
  if (missing.includes('branch')) return 'branch';
  if (
    missing.includes('checkInDate') ||
    missing.includes('checkOutDate') ||
    missing.includes('notes')
  ) {
    return 'date';
  }
  return 'name_dog';
}

function sessionFromPetBooking(
  booking: PetBooking,
  step: InteractiveSession['step'],
): InteractiveSession {
  return {
    niche: 'pet_boarding',
    step,
    ...(booking.service ? { service: booking.service } : {}),
    ...(booking.branch ? { branch: booking.branch } : {}),
    ...(booking.checkInDate ? { date: booking.checkInDate } : {}),
    ...(booking.checkOutDate ? { checkOutDate: booking.checkOutDate } : {}),
    ...(booking.petParentName ? { petParentName: booking.petParentName } : {}),
    ...(booking.dogNameBreed ? { dogNameBreed: booking.dogNameBreed } : {}),
    ...(booking.notes ? { notes: booking.notes } : {}),
  };
}

/** Ask the next missing detail through an interactive menu wherever possible. */
async function promptPetStep(
  phone: string,
  session: InteractiveSession,
  missing: string[],
): Promise<boolean> {
  if (session.step === 'service') {
    await sendPetServiceMenu(phone);
    return true;
  }
  if (session.step === 'branch') {
    await sendBranchButtons(phone);
    return true;
  }
  if (session.step === 'date') {
    await sendDateList(phone);
    return true;
  }
  // Free-text fields are returned to the main handler so they are sent once.
  return false;
}

/**
 * PET_BOARDING_MODE: collect booking details over turns, then append a row to
 * the Bookings tab once the parent confirms. Clinic booking code is untouched.
 */
async function processPetFlow(
  phone: string,
  decision: AiDecision,
): Promise<{ reply: string; status: LeadStatus; sentInteractive?: boolean } | null> {
  const draft = getPetDraft(phone);
  const collecting = decision.intent === 'booking' || draft !== null;
  if (!collecting) return null;

  const merged = mergePetBooking(draft, decision.petBooking);
  console.log(`[Pet] draft merged for ${phone}: ${JSON.stringify(merged)}`);
  const missing = missingPetFields(merged);
  console.log(`[Pet] missing fields for ${phone}: ${missing.join(', ') || 'none'}`);

  if (missing.length) {
    savePetDraft(phone, { ...merged, confirmed: false });
    const step = petStepForMissing(missing);
    const session = sessionFromPetBooking(merged, step);
    saveInteractiveSession(phone, session);
    const sentInteractive = await promptPetStep(phone, session, missing);
    console.log(
      `[Pet] prompted ${phone} via ${sentInteractive ? `interactive ${step}` : 'text'}: ${missing.join(', ')}`,
    );
    return {
      reply: sentInteractive
        ? `[menu: ${step}]`
        : petDetailPrompt(decision, petQuestionFor(missing)),
      status: 'contacted',
      sentInteractive,
    };
  }

  if (!merged.confirmed) {
    savePetDraft(phone, merged);
    console.log(`[Pet] awaiting confirmation from ${phone}: ${decision.reply || '(no AI text)'}`);
    return { reply: decision.reply || 'Shall I go ahead and book this for you?', status: 'contacted' };
  }

  const row = {
    timestamp: new Date().toISOString(),
    petParentName: merged.petParentName,
    whatsappNumber: phone,
    dogNameBreed: merged.dogNameBreed,
    service: merged.service,
    branch: merged.branch,
    checkInDate: merged.checkInDate,
    checkOutDate: merged.checkOutDate,
    notes: merged.notes,
  };
  console.log(`[Pet] writing booking row: ${JSON.stringify(row)}`);
  const written = await appendPetBooking(row);

  if (!written) {
    console.error(`[Pet] booking write FAILED for ${phone}`);
    return {
      reply: 'Your booking could not be saved just now. Our team will confirm it shortly.',
      status: 'needs_human',
    };
  }
  console.log(`[Pet] booking written to Bookings tab for ${phone} (service=${merged.service})`);

  clearPetDraft(phone);
  await notifyStaffBooking(phone, merged);
  const parts = [
    "You're all set!",
    `${merged.service} for ${merged.dogNameBreed} at ${merged.branch}, check-in ${merged.checkInDate}${
      merged.checkOutDate ? `, check-out ${merged.checkOutDate}` : ''
    }.`,
    'We will send you a confirmation shortly. Woof!',
  ];
  return { reply: parts.join(' '), status: 'booked' };
}

async function notifyStaff(phone: string, decision: AiDecision): Promise<void> {
  const staff = normalizePhone(staffWhatsapp());
  if (!staff) return;

  const lead = await getLead(phone);
  const name = lead?.name || decision.booking?.name || '-';
  const reason = truncate(decision.reply, 200);
  console.log(`[Staff] handoff from ${phone}: intent=${decision.intent} reason=${reason}`);

  const history = getRecent(phone, 3)
    .map((message) => `${message.role}: ${message.content}`)
    .join('\n');
  const summary = [
    '🚨 NEW HANDOFF / ALERT',
    `Phone: ${phone}`,
    `Name: ${name}`,
    `Intent: ${decision.intent}`,
    `Reason: ${decision.reply}`,
    '',
    'Last 3 messages:',
    history || '(none)',
  ].join('\n');

  const sent = await sendText(staff, summary.slice(0, 4000));
  console.log(`[Handoff] ${phone} → staff via text: ${sent ? 'sent' : 'failed'}`);
}

/** Core per-message pipeline. Never throws to the webhook layer. */
export async function handleMessage(message: IncomingMessage): Promise<void> {
  try {
    const phone = normalizePhone(message?.from);
    const text = String(message?.text ?? '').trim();
    const isMedia = Boolean(message?.media);
    if (!phone || (!text && !isMedia)) return;
    console.log(`[STEP 1] normalised sender: ${String(message?.from ?? '')} → ${phone}`);

    const staff = normalizePhone(staffWhatsapp());
    if (staff && phone === staff) {
      await handleStaffCommand(phone, text);
      return;
    }

    if (OPT_OUT_PATTERN.test(text)) {
      setOptedOut(phone, true);
      await sendText(phone, OPT_OUT_REPLY);
      addMessage(phone, 'assistant', OPT_OUT_REPLY);
      console.log(`[OptOut] ${phone} opted out of automated replies`);
      return;
    }
    if (isOptedOut(phone)) {
      console.log(`[OptOut] ignored message from opted-out number ${phone}`);
      return;
    }

    // Computed before the incoming message is stored. Any first-ever message
    // opens the interactive menu with a welcome line.
    const isFirstMessage = getRecent(phone, 1).length === 0;
    console.log(`[STEP 1b] first message for ${phone}: ${isFirstMessage}`);

    // getState is a pure read, so reading it once here only adds logging.
    const paused = getState(phone).bot_paused;
    console.log(`[STEP 2] pause state for ${phone}: ${paused ? 'PAUSED' : 'ACTIVE'}`);

    let leadInfo: Awaited<ReturnType<typeof upsertLead>>;
    try {
      leadInfo = await upsertLead(phone, { lastMessage: text });
      console.log(`[STEP 3] lead upsert OK: ${JSON.stringify(leadInfo)}`);
    } catch (err) {
      console.error(`[STEP 3] lead upsert ERROR: ${errorMessage(err)}`);
      throw err;
    }

    // A paused patient's messages are stored but never answered.
    if (paused) {
      addMessage(phone, 'user', text);
      console.log(`[Chat] ${phone} (paused) stored: ${text}`);
      return;
    }

    addMessage(phone, 'user', text);

    if (await applyRateLimit(phone)) {
      await upsertLead(phone, { status: 'needs_human' });
      return;
    }

    // After a confirmed booking, no further message is entertained (no menu,
    // no AI): every reply is just the call-us number for changes via staff.
    if (leadInfo.previousStatus === 'booked') {
      const contact = await clinicPhone();
      const reply = `Your appointment is already confirmed 🎉 For any help or changes, please call us at ${contact} — we're happy to help!`;
      await sendText(phone, reply);
      addMessage(phone, 'assistant', reply);
      console.log(`[Booked] ${phone} messaged after confirmed booking; call-us reply sent`);
      return;
    }

    const interactiveSession = getInteractiveSession(phone);
    if (message.interactive) {
      if (await handleInteractiveSelection(phone, message.interactive, interactiveSession)) return;
    }
    if (interactiveSession && !message.interactive) {
      // If there is an existing session, but the user sent something other than
      // a button/list tap, they are either answering a text prompt (name) or
      // starting something new. Media never advances a text-capture step:
      // re-prompt the current step instead of losing the booking.
      if (isMedia) {
        if (interactiveSession.step === 'name_dog' || interactiveSession.step === 'confirm') {
          await rePromptStep(phone, interactiveSession);
          return;
        }
        console.log(`[Interactive] clearing stale session for ${phone} on media message`);
        clearInteractiveSession(phone);
      } else if (interactiveSession.step !== 'name_dog' && interactiveSession.step !== 'confirm') {
        console.log(`[Interactive] clearing stale session for ${phone} on free text message`);
        clearInteractiveSession(phone);
      } else {
        if (await handleInteractiveText(phone, interactiveSession, text)) return;
      }
    }

    // EVERY customer message opens the interactive menu — no AI chit-chat
    // intercept, whatever they sent (greeting, question, photo, voice note…).
    // The only messages that skip the menu are emergency / human-handoff
    // requests, which keep the staff-alert path in STEP 4 below.
    const needsHumanHelp = detectEmergency(text) || detectHumanHandoff(text);
    if (!needsHumanHelp) {
      await startInteractiveBooking(
        phone,
        SERVICE_MENTION_PATTERN.test(text) ? text : '',
        isFirstMessage,
      );
      return;
    }

    const provider = aiProvider();
    console.log(`[STEP 4] calling ${provider}...`);
    let decision: AiDecision;
    try {
      decision = await generateDecision(phone, text, {
        raw: (raw) => console.log(`[STEP 4] ${provider} raw response: ${truncate(raw)}`),
        parsed: (parsed) =>
          console.log(`[STEP 4] ${provider} parsed result: ${truncate(JSON.stringify(parsed))}`),
        parseError: (err) =>
          console.error(
            `[STEP 4] ${provider} parse error: ${err instanceof Error ? err.message : String(err)}`,
          ),
      });
    } catch (err) {
      console.error(`[STEP 4] ${provider} call ERROR: ${errorMessage(err)}`);
      decision = {
        reply: holdingReply(),
        needsHuman: true,
        intent: 'other',
        booking: null,
        petBooking: null,
      };
    }

    const handoffRequested =
      detectEmergency(text) || detectHumanHandoff(text) || AGGRESSION_PATTERN.test(text);
    if (handoffRequested) {
      const contact = await handoffContact();
      decision = {
        reply: `I'm sorry you're dealing with this — please call ${contact} right away. Our team has been alerted and will follow up.`,
        needsHuman: true,
        intent: 'other',
        booking: null,
        petBooking: null,
      };
      console.log(`[Handoff] requested by ${phone}: ${text}`);
    } else if (isOfftopic(text, decision)) {
      const count = incrementOfftopic(phone);
      console.log(`[Guard] off-topic count for ${phone}: ${count}`);
      decision = {
        reply: offTopicReply(),
        needsHuman: false,
        intent: 'other',
        booking: null,
        petBooking: null,
      };
      if (count >= MAX_OFFTOPIC_BEFORE_PAUSE) {
        const reply = stopAndRedirect(phone, await clinicPhone());
        await sendText(phone, reply);
        addMessage(phone, 'assistant', reply);
        await upsertLead(phone, { status: 'needs_human', lastMessage: reply });
        await notifyStaff(phone, decision);
        console.log(`[Guard] paused ${phone} after repeated off-topic messages`);
        return;
      }
    } else {
      resetOfftopic(phone);
    }

    let reply = String(decision.reply || '').trim() || holdingReply();
    let skipReplySend = false;
    // Booked leads already returned above with the call-us reply, so any
    // lead reaching STEP 5 is simply "contacted" (unless changed below).
    let status: LeadStatus = 'contacted';

    if (botNiche() === 'pet_boarding') {
      const petResult = await processPetFlow(phone, decision);
      if (petResult) {
        reply = petResult.reply;
        status = petResult.status;
        skipReplySend = Boolean(petResult.sentInteractive);
      } else if (decision.needsHuman) {
        status = 'needs_human';
      }
    } else if (decision.booking) {
      const date = normalizeSlotDate(decision.booking.date);
      const time = normalizeSlotTime(decision.booking.time);
      const name = String(decision.booking.name ?? '').trim();
      const offered = getOfferedSlots(phone).map((slot) => ({
        date: normalizeSlotDate(slot.date),
        time: normalizeSlotTime(slot.time),
      }));
      const explicitlyOffered = offered.some(
        (slot) => slot.date === date && slot.time === time,
      );

      if (!name) {
        reply = "Lovely! 😊 What's your full name for the appointment?";
      } else if (!explicitlyOffered) {
        saveInteractiveSession(phone, { niche: 'clinic', step: 'date', petParentName: name });
        await sendDateList(phone, 'Pick Date');
        skipReplySend = true;
        reply = '[menu: date]';
        status = 'contacted';
      } else {
        const booked = await bookSlot(date, time, phone, name);

        if (booked) {
          const info = await getClinicInfo().catch((): ClinicInfo => ({}));
          const confirmation = [`🎉 Your appointment is confirmed for ${date} at ${time}. We look forward to seeing you!`];
          if (info.clinic_name) confirmation.push(info.clinic_name);
          if (info.address) confirmation.push(info.address);
          reply = confirmation.join('\n');
          status = 'booked';
          saveOfferedSlots(phone, []);
          await upsertLead(phone, { name, lastMessage: reply, status });
        } else {
          saveInteractiveSession(phone, { niche: 'clinic', step: 'date', petParentName: name });
          await sendDateList(phone, 'Pick Date');
          skipReplySend = true;
          reply = '[menu: date]';
        }
      }
    } else if (decision.intent === 'booking') {
      // Clinic mode uses the same interactive menu instead of a text question.
      await startInteractiveBooking(phone, text);
      skipReplySend = true;
      reply = '[menu: service]';
    } else if (decision.needsHuman) {
      status = 'needs_human';
    }

    if (skipReplySend) {
      console.log(`[STEP 5] interactive prompt already sent to ${phone}`);
    } else {
      console.log(`[STEP 5] sending reply to ${phone}`);
      const sendOk = await sendText(phone, reply, (info) => {
        console.log(
          `[STEP 5] send result recipient=${phone} httpStatus=${info.status ?? 'n/a'} body=${truncate(info.body ?? '')}`,
        );
      });
      console.log(`[STEP 5] sendText returned ${sendOk}`);
    }
    addMessage(phone, 'assistant', reply);

    const finalStatus = leadInfo.isNew ? 'new' : leadInfo.previousStatus ?? 'contacted';
    if (status !== finalStatus) {
      await upsertLead(phone, { status });
    }

    if (decision.needsHuman) {
      await notifyStaff(phone, decision);
    }

    console.log(
      `[Chat] ${phone} | user: ${text} | bot: ${reply} | intent: ${decision.intent} | needsHuman: ${decision.needsHuman} | status: ${status}`,
    );
  } catch (err) {
    console.error(`[Handler] message failed: ${errorMessage(err)}`);
  }
}
