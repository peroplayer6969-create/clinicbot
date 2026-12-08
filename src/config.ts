import 'dotenv/config';

/** Read a required setting. Values are read lazily so tests can stub them. */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (value == null || String(value).trim() === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return String(value).trim();
}

/** Read a setting with a safe default. */
export function optionalEnv(name: string, fallback: string): string {
  const value = process.env[name];
  return value == null || String(value).trim() === '' ? fallback : String(value).trim();
}

export function clinicTimezone(): string {
  return optionalEnv('CLINIC_TIMEZONE', 'Asia/Kolkata');
}

export function staffWhatsapp(): string {
  return optionalEnv('STAFF_WHATSAPP', '');
}

/** Which persona to run. `clinic` is the original dental bot, kept intact. */
export function botNiche(): 'clinic' | 'pet_boarding' {
  const value = optionalEnv('BOT_NICHE', 'pet_boarding').toLowerCase();
  return value === 'clinic' ? 'clinic' : 'pet_boarding';
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Format a price for customers in UAE dirhams, e.g. 35000 -> AED 35,000.
 * Any existing currency prefix (₹, Rs, INR, AED, Dh…) is stripped first,
 * so stale values in the Sheets still display in AED.
 */
export function formatAED(value: string): string {
  const raw = String(value ?? '')
    .trim()
    .replace(/^(₹|Rs\.?|INR|AED|د\.?إ|Dh|Dhs)\s*/i, '');
  if (!raw) return '';
  const numeric = raw.replace(/,/g, '');
  if (/^\d+(\.\d+)?$/.test(numeric)) {
    return `AED ${Number(numeric).toLocaleString('en-US')}`;
  }
  return `AED ${raw}`;
}
