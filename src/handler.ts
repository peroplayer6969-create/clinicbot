import {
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
  clearPetDraft,
  countBotRepliesSince,
  getOfferedSlots,
  getPetDraft,
  getRecent,
  getState,
  incrementOfftopic,
  isOptedOut,
  resetOfftopic,
  saveOfferedSlots,
  savePetDraft,
  setOptedOut,
  setPaused,
  type PetDraft,
} from './db';
import { PET_BUSINESS, petPrimaryPhone } from './petBusiness';
import {
  appendPetBooking,
  bookSlot,
  getClinicInfo,
  getFreeSlots,
  getLead,
  getPetBusinessInfo,
  normalizeSlotDate,
  normalizeSlotTime,
  upsertLead,
  type ClinicInfo,
  type LeadStatus,
} from './sheets';
import { sendTemplate, sendText } from './whatsapp';

const MAX_REPLIES_PER_DAY = Number(optionalEnv('MAX_REPLIES_PER_DAY', '100')) || 100;
const MAX_REPLIES_PER_MINUTE = Number(optionalEnv('MAX_REPLIES_PER_MINUTE', '20')) || 20;
const MAX_OFFTOPIC_BEFORE_PAUSE = 2;
const OPT_OUT_PATTERN = /^(stop|unsubscribe|opt[\s-]?out|optout)$/i;
const OFFTOPIC_PATTERN =
  /\b(weather|trivia|general knowledge|essay|homework|recipe|joke|code|programming|javascript|python|math|capital of|president of|write me a|write an)\b/i;
const AGGRESSION_PATTERN = /\b(aggressive|aggression|biting|bite|attack)\b/i;
const OPT_OUT_REPLY =
  'You have been opted out of automated replies. Call us directly if you need anything.';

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
  return `For further questions, please call us directly at ${clinic}.`;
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

const PET_QUESTION_GROUPS: Array<{ fields: string[]; question: string }> = [
  {
    fields: ['petParentName', 'dogNameBreed'],
    question: "Great! What's your name, and your dog's name & breed?",
  },
  {
    fields: ['service', 'branch'],
    question:
      'Which service — day care, boarding, grooming, pet taxi, training or a birthday celebration? And which branch, HSR Layout or Kudlu?',
  },
  {
    fields: ['checkInDate', 'checkOutDate', 'notes'],
    question:
      'What check-in date, and check-out date if it is boarding? Any special requests like Pet Taxi pickup, diet or medications?',
  },
];

function petQuestionFor(missing: string[]): string {
  const group = PET_QUESTION_GROUPS.find((candidate) =>
    candidate.fields.some((field) => missing.includes(field)),
  );
  return group?.question ?? 'Could you tell me a bit more?';
}

function mergePetBooking(draft: PetDraft | null, incoming: PetBooking | null): PetBooking {
  const base = { ...emptyPetBooking(), ...(draft ?? {}) } as PetBooking;
  if (!incoming) return base;
  const pick = (value: string, previous: string): string =>
    String(value ?? '').trim() ? String(value).trim() : previous;
  return {
    petParentName: pick(incoming.petParentName, base.petParentName),
    dogNameBreed: pick(incoming.dogNameBreed, base.dogNameBreed),
    service: pick(incoming.service, base.service),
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

  const template = optionalEnv('STAFF_BOOKING_TEMPLATE', 'staff_booking_alert');
  const detail = `${booking.branch} | in ${booking.checkInDate}${
    booking.checkOutDate ? ` out ${booking.checkOutDate}` : ''
  } | ${booking.dogNameBreed}`;

  const sent = await sendTemplate(staff, template, [phone, booking.service, detail]);
  if (sent) {
    console.log(`[Staff] booking alert to ${staff} via template: sent`);
    return;
  }

  const text = `${phone} booked ${booking.service} at ${booking.branch}, check-in ${booking.checkInDate}${
    booking.checkOutDate ? `, check-out ${booking.checkOutDate}` : ''
  }. Check Google Sheets.`;
  const fallback = await sendText(staff, text.slice(0, 4000));
  console.log(`[Staff] booking alert to ${staff} via text: ${fallback ? 'sent' : 'failed'}`);
}

/**
 * PET_BOARDING_MODE: collect booking details over turns, then append a row to
 * the Bookings tab once the parent confirms. Clinic booking code is untouched.
 */
async function processPetFlow(
  phone: string,
  decision: AiDecision,
): Promise<{ reply: string; status: LeadStatus } | null> {
  const draft = getPetDraft(phone);
  const collecting = decision.intent === 'booking' || draft !== null;
  if (!collecting) return null;

  const merged = mergePetBooking(draft, decision.petBooking);
  console.log(`[Pet] draft merged for ${phone}: ${JSON.stringify(merged)}`);
  const missing = missingPetFields(merged);
  console.log(`[Pet] missing fields for ${phone}: ${missing.join(', ') || 'none'}`);

  if (missing.length) {
    savePetDraft(phone, { ...merged, confirmed: false });
    const question = petQuestionFor(missing);
    console.log(`[Pet] grouped question for ${phone}: ${question}`);
    return { reply: question, status: 'contacted' };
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
  const template = optionalEnv('STAFF_HANDOFF_TEMPLATE', 'staff_handoff_alert');

  // Utility template works even outside Meta's 24-hour window.
  const sent = await sendTemplate(staff, template, [phone, name, reason]);
  if (sent) {
    console.log(`[Handoff] ${phone} → staff via template: sent`);
    return;
  }

  const history = getRecent(phone, 3)
    .map((message) => `${message.role}: ${message.content}`)
    .join('\n');
  const summary = [
    'New patient handoff',
    `Phone: ${phone}`,
    `Name: ${name}`,
    `Intent: ${decision.intent}`,
    `Reason: ${decision.reply}`,
    '',
    'Last 3 messages:',
    history || '(none)',
  ].join('\n');

  const fallbackSent = await sendText(staff, summary.slice(0, 4000));
  console.log(`[Handoff] ${phone} → staff via text: ${fallbackSent ? 'sent' : 'failed'}`);
}

/** Core per-message pipeline. Never throws to the webhook layer. */
export async function handleMessage(message: IncomingMessage): Promise<void> {
  try {
    const phone = normalizePhone(message?.from);
    const text = String(message?.text ?? '').trim();
    if (!phone || !text) return;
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

    console.log('[STEP 4] calling Gemini...');
    let decision: AiDecision;
    try {
      decision = await generateDecision(phone, text, {
        raw: (raw) => console.log(`[STEP 4] Gemini raw response: ${truncate(raw)}`),
        parsed: (parsed) =>
          console.log(`[STEP 4] Gemini parsed result: ${truncate(JSON.stringify(parsed))}`),
        parseError: (err) =>
          console.error(
            `[STEP 4] Gemini parse error: ${err instanceof Error ? err.message : String(err)}`,
          ),
      });
    } catch (err) {
      console.error(`[STEP 4] Gemini call ERROR: ${errorMessage(err)}`);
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
        reply: `Please call ${contact}. Our team has been alerted and will follow up.`,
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
    // Once the bot has answered, the lead is no longer just "new"; keep a
    // confirmed booking intact unless this message changes it.
    let status: LeadStatus = leadInfo.previousStatus === 'booked' ? 'booked' : 'contacted';

    if (botNiche() === 'pet_boarding') {
      const petResult = await processPetFlow(phone, decision);
      if (petResult) {
        reply = petResult.reply;
        status = petResult.status;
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
        reply = 'What is your name for the appointment?';
      } else if (!explicitlyOffered) {
        reply = offered.length
          ? `Which time works better — ${offered
              .slice(0, 2)
              .map((slot) => `${slot.date} ${slot.time}`)
              .join(' or ')}? Please pick one.`
          : 'Please tell me which date and time you want, and our staff will confirm.';
        status = 'contacted';
      } else {
        const booked = await bookSlot(date, time, phone, name);

        if (booked) {
          const info = await getClinicInfo().catch((): ClinicInfo => ({}));
          const confirmation = [`Your appointment is confirmed for ${date} at ${time}.`];
          if (info.clinic_name) confirmation.push(info.clinic_name);
          if (info.address) confirmation.push(info.address);
          reply = confirmation.join('\n');
          status = 'booked';
          saveOfferedSlots(phone, []);
          await upsertLead(phone, { name, lastMessage: reply, status });
        } else {
          const slots = await getFreeSlots(3);
          reply = slots.length
            ? `Sorry, that slot was just taken. Other available slots: ${slots
                .map((slot) => `${slot.date} ${slot.time}`)
                .join(', ')}.`
            : 'Sorry, that slot was just taken. Our staff will help you find another time.';
        }
      }
    } else if (decision.intent === 'booking') {
      // Remember exactly what we offered so "yes"/"first one" cannot book.
      saveOfferedSlots(phone, await getFreeSlots(3));
    } else if (decision.needsHuman) {
      status = 'needs_human';
    }

    console.log(`[STEP 5] sending reply to ${phone}`);
    const sendOk = await sendText(phone, reply, (info) => {
      console.log(
        `[STEP 5] send result recipient=${phone} httpStatus=${info.status ?? 'n/a'} body=${truncate(info.body ?? '')}`,
      );
    });
    console.log(`[STEP 5] sendText returned ${sendOk}`);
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
