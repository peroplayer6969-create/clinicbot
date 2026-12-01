import { generateDecision, type AiDecision } from './ai';
import { errorMessage, staffWhatsapp } from './config';
import { addMessage, getRecent, getState, setPaused } from './db';
import {
  bookSlot,
  getClinicInfo,
  getFreeSlots,
  getLead,
  upsertLead,
  type ClinicInfo,
  type LeadStatus,
} from './sheets';
import { sendText } from './whatsapp';

const HOLDING_REPLY = 'Thanks for your message — our clinic staff will reply shortly.';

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
  const confirmation = `Bot ${paused ? 'paused' : 'resumed'} for ${target}.`;
  await sendText(staffPhone, confirmation);
  console.log(`[Staff] ${confirmation}`);
}

async function notifyStaff(phone: string, decision: AiDecision): Promise<void> {
  const staff = normalizePhone(staffWhatsapp());
  if (!staff) return;

  const lead = await getLead(phone);
  const history = getRecent(phone, 3)
    .map((message) => `${message.role}: ${message.content}`)
    .join('\n');

  const summary = [
    'New patient handoff',
    `Phone: ${phone}`,
    `Name: ${lead?.name || decision.booking?.name || '-'}`,
    `Intent: ${decision.intent}`,
    `Reason: ${decision.reply}`,
    '',
    'Last 3 messages:',
    history || '(none)',
  ].join('\n');

  const sent = await sendText(staff, summary.slice(0, 4000));
  console.log(`[Handoff] ${phone} → staff: ${sent ? 'sent' : 'failed'}`);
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
      decision = { reply: HOLDING_REPLY, needsHuman: true, intent: 'other', booking: null };
    }

    let reply = String(decision.reply || '').trim() || HOLDING_REPLY;
    // Once the bot has answered, the lead is no longer just "new"; keep a
    // confirmed booking intact unless this message changes it.
    let status: LeadStatus = leadInfo.previousStatus === 'booked' ? 'booked' : 'contacted';

    if (decision.booking) {
      const { date, time, name } = decision.booking;
      const booked = await bookSlot(date, time, phone, name);

      if (booked) {
        const info = await getClinicInfo().catch((): ClinicInfo => ({}));
        const confirmation = [`Your appointment is confirmed for ${date} at ${time}.`];
        if (info.clinic_name) confirmation.push(info.clinic_name);
        if (info.address) confirmation.push(info.address);
        reply = confirmation.join('\n');
        status = 'booked';
        await upsertLead(phone, { name, lastMessage: reply, status });
      } else {
        const slots = await getFreeSlots(3);
        reply = slots.length
          ? `Sorry, that slot was just taken. Other available slots: ${slots
              .map((slot) => `${slot.date} ${slot.time}`)
              .join(', ')}.`
          : 'Sorry, that slot was just taken. Our staff will help you find another time.';
      }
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
