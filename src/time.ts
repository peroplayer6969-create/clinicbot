import { clinicTimezone } from './config';

export interface ClinicClock {
  /** YYYY-MM-DD in the clinic timezone. */
  date: string;
  /** HH:mm in the clinic timezone (24h). */
  time: string;
  /** Local ISO-like stamp, used only for display/logging. */
  iso: string;
}

/** Current date and time expressed in CLINIC_TIMEZONE. */
export function clinicNow(now: Date = new Date()): ClinicClock {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: clinicTimezone(),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);

  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  const time = `${part('hour')}:${part('minute')}`;

  return { date, time, iso: `${date}T${time}:${part('second')}` };
}

/** Add (or subtract) whole days from a YYYY-MM-DD date string. */
export function shiftClinicDate(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  if (!year || !month || !day) return date;
  // Use UTC noon so timezone offsets can never roll the calendar day.
  const shifted = new Date(Date.UTC(year, month - 1, day + days, 12));
  return shifted.toISOString().slice(0, 10);
}
