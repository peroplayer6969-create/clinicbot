import express, { type Request, type Response } from 'express';
import { optionalEnv } from './config';
import { handleMessage } from './handler';
import { startReminders } from './reminders';
import { startReport } from './report';
import { sendText } from './whatsapp';

const NON_TEXT_REPLY = 'Please send your question as text, and our staff will follow up.';

function truncate(value: unknown, max = 2000): string {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…[truncated ${text.length - max} chars]` : text;
}

function errorStack(err: unknown): string {
  return err instanceof Error ? err.stack ?? err.message : String(err);
}

interface WAMessage {
  from?: string;
  type?: string;
  text?: { body?: string };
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
        console.log(
          `[Webhook] MESSAGE FOUND type=${String(message.type ?? '(none)')} sender=${from || '(none)'}`,
        );
        if (!from) continue;

        if (message.type === 'text') {
          const text = typeof message.text?.body === 'string' ? message.text.body.trim() : '';
          if (!text) continue;
          await handleMessage({ from, text });
        } else {
          // Image, audio, video, document, location, etc.
          await sendText(from, NON_TEXT_REPLY);
        }
      }
    }
  }
}

export function createApp(): express.Express {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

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

if (process.env.NODE_ENV !== 'test') {
  startReminders();
  startReport();
  const port = Number(optionalEnv('PORT', '3000')) || 3000;
  app.listen(port, () => console.log(`[Server] listening on port ${port}`));
}

export default app;
