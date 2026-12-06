import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { optionalEnv, staffWhatsapp } from './config';
import { handleMessage, normalizePhone } from './handler';
import { parseInteractiveId, type InteractiveSelection } from './interactive';
import {
  clearRecentBotReplies,
  hydrateRemoteState,
  markMessageProcessed,
  resetOfftopic,
  setPaused,
} from './db';
import { sendReminders, startReminders } from './reminders';
import { sendWeeklyReport, startReport } from './report';

/** Content-bearing message types that open the interactive menu (like text). */
const MEDIA_MENU_TYPES = [
  'image',
  'audio',
  'video',
  'document',
  'sticker',
  'location',
  'contact',
  'button',
];

function truncate(value: unknown, max = 2000): string {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…[truncated ${text.length - max} chars]` : text;
}

function errorStack(err: unknown): string {
  return err instanceof Error ? err.stack ?? err.message : String(err);
}

interface PendingText {
  texts: string[];
  timer: NodeJS.Timeout | null;
}
const pendingByPhone = new Map<string, PendingText>();

/** Bundle quick bursts from the same phone into one AI call after 3 seconds. */
function enqueueText(from: string, text: string): void {
  const phone = normalizePhone(from);
  const staff = normalizePhone(staffWhatsapp());
  if ((staff && phone === staff) || /^\/bot\b/i.test(text)) {
    void handleMessage({ from, text }).catch((err: unknown) => {
      console.error(`[Webhook] command failed:\n${errorStack(err)}`);
    });
    return;
  }

  let pending = pendingByPhone.get(phone);
  if (!pending) {
    pending = { texts: [], timer: null };
    pendingByPhone.set(phone, pending);
  }
  pending.texts.push(text);
  if (pending.timer) clearTimeout(pending.timer);
  pending.timer = setTimeout(() => {
    pendingByPhone.delete(phone);
    const combined = pending?.texts.join('\n') ?? '';
    void handleMessage({ from, text: combined }).catch((err: unknown) => {
      console.error(`[Webhook] queued message failed:\n${errorStack(err)}`);
    });
  }, 3000);
}

type RawBodyRequest = Request & { rawBody?: Buffer };

/** HMAC-SHA256 check using the exact bytes Meta signed. */
export function signatureIsValid(secret: string, rawBody: Buffer, header: string): boolean {
  const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  const expectedBuffer = Buffer.from(expected);
  const receivedBuffer = Buffer.from(String(header ?? ''));
  return (
    expectedBuffer.length === receivedBuffer.length &&
    timingSafeEqual(expectedBuffer, receivedBuffer)
  );
}

interface WAMessage {
  id?: string;
  from?: string;
  type?: string;
  text?: { body?: string };
  image?: { caption?: string };
  video?: { caption?: string };
  document?: { caption?: string };
  button?: { text?: string };
  interactive?: {
    type?: string;
    button_reply?: { id?: string; title?: string };
    list_reply?: { id?: string; title?: string };
  };
}
interface WAWebhookPayload {
  object?: string;
  entry?: Array<{
    changes?: Array<{
      value?: {
        messages?: WAMessage[];
      };
    }>;
  }>;
}

function isWebhookPayload(body: unknown): body is WAWebhookPayload {
  if (!body || typeof body !== 'object') return false;
  const candidate = body as Record<string, unknown>;
  return (
    candidate.object === 'whatsapp_business_account' && Array.isArray(candidate.entry)
  );
}

/** Extract a button/list reply from an interactive WhatsApp message. */
export function parseWebhookInteractive(message: WAMessage): InteractiveSelection | null {
  if (message.type !== 'interactive' || !message.interactive) return null;
  if (message.interactive.type === 'button_reply' && message.interactive.button_reply) {
    const reply = message.interactive.button_reply;
    return parseInteractiveId(String(reply.id ?? ''), String(reply.title ?? ''), 'button');
  }
  if (message.interactive.type === 'list_reply' && message.interactive.list_reply) {
    const reply = message.interactive.list_reply;
    return parseInteractiveId(String(reply.id ?? ''), String(reply.title ?? ''), 'list');
  }
  return null;
}

/** Validate and process a webhook after the HTTP 200 has already been sent. */
export async function processWebhook(body: unknown): Promise<void> {
  if (!isWebhookPayload(body)) {
    console.warn('[Webhook] ignored malformed payload');
    return;
  }

  for (const entry of body.entry ?? []) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const messages = change?.value?.messages;
      if (!Array.isArray(messages)) continue; // statuses and other changes

      for (const message of messages) {
        if (!message || typeof message !== 'object') continue;
        const from = typeof message.from === 'string' ? message.from.trim() : '';
        const type = String(message.type ?? '(none)');
        const id = typeof message.id === 'string' ? message.id : '';
        console.log(`[Webhook] MESSAGE FOUND type=${type} sender=${from || '(none)'}`);
        if (!from) continue; // statuses

        if (id && markMessageProcessed(id, normalizePhone(from))) {
          console.log(`[Webhook] duplicate message ignored: ${id}`);
          continue;
        }

        if (type === 'text') {
          const text = typeof message.text?.body === 'string' ? message.text.body.trim() : '';
          if (!text) continue;
          enqueueText(from, text);
        } else if (type === 'interactive') {
          const selection = parseWebhookInteractive(message);
          if (!selection) {
            console.log('[Webhook] ignored interactive message with no button/list reply');
            continue;
          }
          console.log(
            `[Webhook] interactive ${selection.source}: id=${selection.id} title=${selection.title} prefix=${selection.prefix}`,
          );
          await handleMessage({ from, text: selection.title, interactive: selection });
        } else if (MEDIA_MENU_TYPES.includes(type)) {
          // Any content — photo, voice note, sticker, location… — opens the
          // interactive service menu, same as a text message. (Reactions are
          // emoji taps on existing messages, not composed messages: ignored.)
          const caption =
            message.image?.caption ??
            message.video?.caption ??
            message.document?.caption ??
            message.button?.text ??
            '';
          await handleMessage({ from, text: caption, media: true });
        } else {
          // reactions, stickers, locations, buttons, system events
          console.log(`[Webhook] ignored non-question type: ${type}`);
        }
      }
    }
  }
}

export function createApp(): express.Express {
  const app = express();
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buffer) => {
        // Meta signs the raw bytes, so keep them before JSON parsing.
        (req as RawBodyRequest).rawBody = Buffer.from(buffer);
      },
    }),
  );

  app.get('/', (_req: Request, res: Response) => {
    res.status(200).json({
      service: 'dental-whatsapp-receptionist',
      status: 'ok',
      endpoints: ['/health', '/webhook'],
    });
  });

  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({ ok: true });
  });

  const cronAuthorized = (req: Request): boolean => {
    const secret = optionalEnv('CRON_SECRET', '');
    if (!secret) return false;
    const provided = String(req.query['token'] ?? req.header('X-Cron-Token') ?? '');
    const a = Buffer.from(secret);
    const b = Buffer.from(provided);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  // External cron (cron-job.org) can call these to run jobs on the free plan,
  // where the always-on node-cron timers cannot be relied upon.
  app.get('/jobs/reminders', async (req: Request, res: Response) => {
    if (!cronAuthorized(req)) {
      res.sendStatus(403);
      return;
    }
    console.log('[Cron] running reminders via HTTP');
    await sendReminders();
    res.status(200).json({ ok: true, job: 'reminders' });
  });

  app.get('/jobs/report', async (req: Request, res: Response) => {
    if (!cronAuthorized(req)) {
      res.sendStatus(403);
      return;
    }
    console.log('[Cron] running weekly report via HTTP');
    await sendWeeklyReport();
    res.status(200).json({ ok: true, job: 'report' });
  });

  /** Recover a phone paused by the rate-limit/off-topic guard. */
  app.get('/admin/unpause', (req: Request, res: Response) => {
    if (!cronAuthorized(req)) {
      res.sendStatus(403);
      return;
    }
    const phone = normalizePhone(String(req.query['phone'] ?? ''));
    if (!phone) {
      res.status(400).json({ ok: false, error: 'phone required' });
      return;
    }
    setPaused(phone, false);
    resetOfftopic(phone);
    clearRecentBotReplies(phone, new Date(Date.now() - 60 * 1000).toISOString());
    console.log(`[Admin] unpaused ${phone}`);
    res.status(200).json({ ok: true, phone, unpaused: true });
  });

  app.get('/webhook', (req: Request, res: Response) => {
    const mode = String(req.query['hub.mode'] ?? '');
    const token = String(req.query['hub.verify_token'] ?? '');
    const challenge = String(req.query['hub.challenge'] ?? '');
    const expected = optionalEnv('WA_VERIFY_TOKEN', '');

    if (mode === 'subscribe' && expected && token === expected && challenge) {
      res.status(200).type('text/plain').send(challenge);
      return;
    }
    res.sendStatus(403);
  });

  app.post('/webhook', (req: Request, res: Response) => {
    const appSecret = optionalEnv('WA_APP_SECRET', '');
    if (appSecret) {
      const rawBody = (req as RawBodyRequest).rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
      const signature = String(req.header('X-Hub-Signature-256') ?? '');
      if (!signatureIsValid(appSecret, rawBody, signature)) {
        console.warn('[Webhook] rejected: invalid or missing X-Hub-Signature-256');
        res.sendStatus(403);
        return;
      }
      console.log('[Webhook] signature: OK');
    } else {
      console.warn('[Webhook] WA_APP_SECRET is not set — signature verification skipped');
    }

    console.log('[Webhook] WEBHOOK HIT');
    console.log(`[Webhook] RAW BODY: ${truncate(JSON.stringify(req.body))}`);

    const body = req.body as WAWebhookPayload | undefined;
    const entries = body && Array.isArray(body.entry) ? body.entry : [];
    const changes = entries.flatMap((entry) =>
      Array.isArray(entry?.changes) ? entry.changes : [],
    );
    const messages = changes.flatMap((change) => {
      const found = change?.value?.messages;
      return Array.isArray(found) ? found : [];
    });
    console.log(
      `[Webhook] payload fields: entry=${entries.length} changes=${changes.length} messages=${messages.length}`,
    );

    // Acknowledge immediately; Meta requires a fast 200 response.
    res.sendStatus(200);
    setImmediate(() => {
      void processWebhook(req.body).catch((err: unknown) => {
        console.error(`[Webhook] PROCESSING ERROR (full stack):\n${errorStack(err)}`);
      });
    });
  });

  return app;
}

const app = createApp();

async function bootstrap(): Promise<void> {
  try {
    await hydrateRemoteState();
  } catch (err) {
    console.error(`[StateSync] hydrate failed, using local state only:\n${errorStack(err)}`);
  }
  if (optionalEnv('CRON_SECRET', '')) {
    console.log('[Cron] external mode: /jobs/* endpoints enabled, in-app timers disabled');
  } else {
    startReminders();
    startReport();
  }
  const port = Number(optionalEnv('PORT', '3000')) || 3000;
  app.listen(port, () => console.log(`[Server] listening on port ${port}`));
}

if (process.env.NODE_ENV !== 'test') {
  void bootstrap();
}

export default app;
