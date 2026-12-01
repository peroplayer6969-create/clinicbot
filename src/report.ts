import cron from 'node-cron';
import { clinicTimezone, errorMessage, staffWhatsapp } from './config';
import { getMessageCountSince } from './db';
import { getLeads } from './sheets';
import { clinicNow, shiftClinicDate } from './time';
import { sendText } from './whatsapp';

/** Weekly counts for the last seven calendar days, sent to the staff number. */
export async function sendWeeklyReport(now: Date = new Date()): Promise<void> {
  const staff = staffWhatsapp();
  if (!staff) {
    console.warn('[Report] STAFF_WHATSAPP is not set; skipping report');
    return;
  }

  const today = clinicNow(now).date;
  const since = shiftClinicDate(today, -7);

  try {
    const leads = await getLeads();
    const recent = leads.filter((lead) => (lead.timestamp ?? '').slice(0, 10) >= since);
    const messages = getMessageCountSince(`${since}T00:00:00.000Z`);

    const summary = [
      `Clinic report ${since} to ${today}`,
      `New leads: ${recent.length}`,
      `Messages handled: ${messages}`,
      `Needs-human handoffs: ${recent.filter((lead) => lead.status === 'needs_human').length}`,
      `Bookings: ${recent.filter((lead) => lead.status === 'booked').length}`,
    ].join('\n');

    const sent = await sendText(staff, summary);
    console.log(`[Report] weekly summary → staff: ${sent ? 'sent' : 'failed'}`);
  } catch (err) {
    console.error(`[Report] failed: ${errorMessage(err)}`);
  }
}

export function startReport(): void {
  try {
    cron.schedule('0 9 * * 1', () => void sendWeeklyReport(), {
      timezone: clinicTimezone(),
    });
    console.log(`[Report] scheduled Mondays at 09:00 ${clinicTimezone()}`);
  } catch (err) {
    console.error(`[Report] could not schedule: ${errorMessage(err)}`);
  }
}
