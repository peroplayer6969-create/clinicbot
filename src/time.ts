import { clinicTimezone } from './config';

export interface ClinicDateOption {
  /** YYYY-MM-DD for the interactive row id. */
  value: string;
  /** Short display label, e.g. "Sat, 6 Dec". */
  label: string;
}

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

/** Next `count` clinic dates, formatted for interactive list rows. */
export function nextClinicDates(count = 7, fromDate?: string): ClinicDateOption[] {
  const start = fromDate || clinicNow().date;
  const formatter = new Intl.DateTimeFormat('en-IN', {
    timeZone: clinicTimezone(),
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
  const options: ClinicDateOption[] = [];
  for (let offset = 1; offset <= count; offset++) {
    const value = shiftClinicDate(start, offset);
    const [year, month, day] = value.split('-').map(Number);
    options.push({
      value,
      label: formatter.format(new Date(Date.UTC(year, month - 1, day, 12))),
    });
  }
  return options;
}
