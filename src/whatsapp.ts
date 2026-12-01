import { errorMessage, requireEnv } from './config';

const GRAPH_API_VERSION = 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;

export interface SendTrace {
  url?: string;
  status?: number | null;
  body?: string;
}

function truncate(value: string, max = 2000): string {
  return value.length > max ? `${value.slice(0, max)}…[truncated]` : value;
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
    console.log(`[WhatsApp] send ok: HTTP ${status}`);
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
      language: { code: 'en' },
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
