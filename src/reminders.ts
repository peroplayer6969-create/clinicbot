import cron from 'node-cron';
import { clinicTimezone, errorMessage } from './config';
import { getBookedSlotsForDate } from './sheets';
import { clinicNow, shiftClinicDate } from './time';
import { sendTemplate } from './whatsapp';

/** Send the approved utility template to everyone booked for tomorrow. */
export async function sendReminders(now: Date = new Date()): Promise<void> {
  const date = shiftClinicDate(clinicNow(now).date, 1);
  try {
    const slots = await getBookedSlotsForDate(date);
    if (slots.length === 0) {
      console.log(`[Reminders] no bookings for ${date}`);
      return;
    }
    for (const slot of slots) {
      await sendTemplate(slot.bookedByPhone, 'appointment_reminder', [date, slot.time]);
    }
    console.log(`[Reminders] sent ${slots.length} reminder(s) for ${date}`);
  } catch (err) {
    console.error(`[Reminders] failed: ${errorMessage(err)}`);
  }
}

export function startReminders(): void {
  try {
    cron.schedule('0 8 * * *', () => void sendReminders(), {
      timezone: clinicTimezone(),
    });
    console.log(`[Reminders] scheduled daily at 08:00 ${clinicTimezone()}`);
  } catch (err) {
    console.error(`[Reminders] could not schedule: ${errorMessage(err)}`);
  }
}
