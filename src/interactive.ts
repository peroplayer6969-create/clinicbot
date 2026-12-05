/** Shared interactive-reply types for webhook parsing and handler state. */

export type InteractiveSource = 'button' | 'list';
export type InteractivePrefix = 'svc' | 'branch' | 'date' | 'confirm' | 'time' | 'unknown';

export interface InteractiveSelection {
  id: string;
  title: string;
  source: InteractiveSource;
  prefix: InteractivePrefix;
  value: string;
}

const PREFIXES: InteractivePrefix[] = ['svc', 'branch', 'date', 'confirm', 'time'];

/** Map `svc_day_care` → prefix `svc`, value `day_care`. */
export function parseInteractiveId(
  id: string,
  title: string,
  source: InteractiveSource,
): InteractiveSelection {
  const cleanId = String(id ?? '').trim();
  const separator = cleanId.indexOf('_');
  const rawPrefix = separator > 0 ? cleanId.slice(0, separator) : '';
  const prefix = PREFIXES.includes(rawPrefix as InteractivePrefix)
    ? (rawPrefix as InteractivePrefix)
    : 'unknown';

  return {
    id: cleanId,
    title: String(title ?? '').trim(),
    source,
    prefix,
    value: prefix === 'unknown' ? cleanId : cleanId.slice(separator + 1),
  };
}
