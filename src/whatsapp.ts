import { errorMessage, requireEnv } from './config';

const GRAPH_API_VERSION = 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;

export interface SendTrace {
  url?: string;
  status?: number | null;
  body?: string;
}
export interface InteractiveButton {
  id: string;
  title: string;
}
export interface InteractiveListRow {
  id: string;
  title: string;
  description?: string;
}
export interface InteractiveListSection {
  title?: string;
  rows: InteractiveListRow[];
}

function truncate(value: string, max = 2000): string {
  return value.length > max ? `${value.slice(0, max)}…[truncated]` : value;
}

function fit(value: string, max: number): string {
  const text = String(value ?? '').trim();
  if (text.length <= max) return text;
  return max <= 1 ? text.slice(0, max) : `${text.slice(0, max - 1)}…`;
}

/**
 * Low-level call to the WhatsApp Cloud API. Never logs the access token.
 * Returns false (and logs a safe message) instead of throwing on failure.
 */
async function postMessages(body: unknown, trace?: (info: SendTrace) => void): Promise<boolean> {
  let url = '(url not built)';
  let status: number | null = null;
  let responseBody = '';

  try {
    const phoneNumberId = requireEnv('WA_PHONE_NUMBER_ID');
    const token = requireEnv('WA_TOKEN');
    url = `${GRAPH_BASE}/${encodeURIComponent(phoneNumberId)}/messages`;
    // The URL contains only the phone-number ID, never the access token.
    console.log(`[WhatsApp] POST ${url}`);

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    status = response.status;
    responseBody = await response.text().catch(() => '');
    trace?.({ url, status, body: responseBody });

    if (!response.ok) {
      console.error(
        `[WhatsApp] send failed with HTTP ${status}: ${truncate(responseBody)}`,
      );
      return false;
    }
    // Meta can embed an error object in a 200 body; surface the message id so
    // "sent" in the logs is provable (and checkable in the Meta dashboard).
    let messageId = '';
    try {
      const parsed = JSON.parse(responseBody) as {
        error?: unknown;
        messages?: Array<{ id?: string }>;
      };
      if (parsed?.error) {
        console.error(
          `[WhatsApp] send failed (embedded error): ${truncate(responseBody)}`,
        );
        return false;
      }
      messageId = parsed?.messages?.[0]?.id ?? '';
    } catch {
      // Non-JSON success body — still treat HTTP 2xx as sent.
    }
    const recipient =
      body && typeof body === 'object' && 'to' in body ? String((body as { to?: unknown }).to ?? '') : '';
    console.log(
      `[WhatsApp] send ok: HTTP ${status}${recipient ? ` to=${recipient}` : ''}${messageId ? ` id=${messageId}` : ''}`,
    );
    return true;
  } catch (err) {
    trace?.({ url, status, body: responseBody });
    console.error(`[WhatsApp] send error: ${errorMessage(err)}`);
    return false;
  }
}

export async function sendText(
  to: string,
  body: string,
  trace?: (info: SendTrace) => void,
): Promise<boolean> {
  const text = String(body ?? '').slice(0, 4000);
  if (!to || !text) return false;
  return postMessages(
    {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body: text },
    },
    trace,
  );
}

/**
 * Send up to 3 reply buttons. Titles are capped at 20 characters as required
 * by Meta Cloud API and ChatMitra's WhatsApp implementation.
 */
export async function sendInteractiveButtons(
  to: string,
  bodyText: string,
  buttons: InteractiveButton[],
): Promise<boolean> {
  if (!to || !bodyText || !buttons?.length) return false;

  const clean = buttons.slice(0, 3).map((button) => ({
    id: fit(button.id, 256),
    title: fit(button.title, 20),
  }));
  console.log(`[WhatsApp] interactive buttons to=${to} count=${clean.length}`);

  return postMessages({
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: fit(bodyText, 1024) },
      action: {
        buttons: clean.map((button) => ({
          type: 'reply',
          reply: { id: button.id, title: button.title },
        })),
      },
    },
  });
}

/**
 * Send a list menu. Meta allows at most 10 rows across all sections; row
 * titles are capped at 24 characters and the button label at 20.
 */
export async function sendInteractiveList(
  to: string,
  bodyText: string,
  buttonLabel: string,
  sections: InteractiveListSection[],
): Promise<boolean> {
  if (!to || !bodyText || !sections?.length) return false;

  let remaining = 10;
  const cleanSections: InteractiveListSection[] = [];
  for (const section of sections) {
    if (remaining <= 0) break;
    const rows = (section.rows ?? [])
      .slice(0, remaining)
      .map((row) => ({
        id: fit(row.id, 200),
        title: fit(row.title, 24),
        ...(row.description ? { description: fit(row.description, 72) } : {}),
      }));
    if (!rows.length) continue;
    cleanSections.push({ ...(section.title ? { title: fit(section.title, 24) } : {}), rows });
    remaining -= rows.length;
  }
  if (!cleanSections.length) return false;
  console.log(
    `[WhatsApp] interactive list to=${to} rows=${10 - remaining} sections=${cleanSections.length}`,
  );

  return postMessages({
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive: {
      type: 'list',
      body: { text: fit(bodyText, 1024) },
      action: {
        button: fit(buttonLabel, 20),
        sections: cleanSections,
      },
    },
  });
}

/**
 * Send an approved utility template. `params` are the body placeholders in order.
 * Used by the daily reminder job (template name: appointment_reminder).
 */
export async function sendTemplate(
  to: string,
  templateName: string,
  params: string[] = [],
): Promise<boolean> {
  if (!to || !templateName) return false;
  return postMessages({
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: {
      name: templateName,
      language: { code: 'en_US' },
      components: params.length
        ? [
            {
              type: 'body',
              parameters: params.map((value) => ({ type: 'text', text: String(value) })),
            },
          ]
        : [],
    },
  });
}
