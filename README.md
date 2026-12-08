# WhatsApp AI Receptionist (dental clinic + pet boarding)

A Node.js + TypeScript service that answers questions, books appointments, and hands urgent cases to staff. It has two personas selected by `BOT_NICHE`:

- `pet_boarding` **(default)** — "Second Home Dog Boarding And Grooming", a warm pet-care concierge that collects booking details across turns and writes them to a `Bookings` tab.
- `clinic` — the original dental-clinic receptionist, kept intact. Set `BOT_NICHE=clinic` to switch back any time.

No clinic code was deleted. The clinic persona is marked with `// [CLINIC_MODE_BACKUP]` in `src/ai.ts`.

## How it works

Meta WhatsApp Cloud API → Express webhook (acknowledges immediately) → handler → Gemini (JSON decision) → Sheets/SQLite → WhatsApp reply. A write lock plus a re-read/verify step prevents two patients from booking the same slot.

## Pet-boarding mode (`BOT_NICHE=pet_boarding`)

The editable business facts live in the Sheet tabs `PetInfo` (key/value), `PetBranches` (one row per branch) and `PetServices` (one row per service), cached for 5 minutes via `getPetBusinessInfo()`. `src/petBusiness.ts` holds the fallback constants and the non-editable behaviour/safety rules. The bot collects these details naturally across turns: Pet Parent Name, Dog Name & Breed, Service, Preferred Branch, Check-in Date, Check-out Date (for boarding), and Special Requests. Partial details are stored in the local SQLite `pet_drafts` table so a conversation can continue later. Once the parent confirms, a row is appended to the **`Bookings`** tab with these exact columns:

```text
Timestamp | Pet Parent Name | WhatsApp Number | Dog Name & Breed | Service | Branch | Check-in Date | Check-out Date | Notes / Special Requests
```

Official WhatsApp **Interactive Messages** are supported: booking requests open a Service List Menu, then Branch Buttons, a Next-7-Days Date List, name/dog capture, and Confirm/Edit buttons. Button taps are handled deterministically in SQLite and never call Gemini. Free-text questions still go to Gemini and are answered from business data, then the current step is re-prompted. Clinic mode uses the same pattern with services from the `Clinic` tab, a date list, Morning/Afternoon/Evening buttons and Confirm/Edit. Sender helpers cap buttons at 3 (title ≤20), list rows at 10 (title ≤24, button label ≤20).

Questions are grouped (2–3 details per message) so a booking closes in a few turns. All services — day care, boarding, grooming, pet taxi, training and birthdays — can be booked and are written to `Bookings`. Overnight boarding, grooming, training and Pet Taxi prices are never invented — the bot says the team will confirm and alerts staff. After every successful booking, staff receive a confirmation message with the customer number and service.

To return to the dental bot, set `BOT_NICHE=clinic`. The original clinic prompt, `Clinic`/`Leads`/`Slots` mapping and slot booking all remain available.

## Local setup

1. Install Node 20+ and run `npm install`.
2. Copy `.env.example` to `.env` and fill in every value:

   | Variable | Meaning |
   | --- | --- |
   | `BOT_NICHE` | `pet_boarding` (default) or `clinic`. Controls the persona and booking flow. |
   | `STATE_SYNC_ENABLED` | `true` mirrors conversation state to the `ChatState` Sheet tab so it survives redeploys. |
   | `WA_VERIFY_TOKEN` | Your own secret used when Meta verifies the webhook URL. |
   | `WA_TOKEN` | Meta WhatsApp Cloud API access token. Never commit it. |
   | `WA_APP_SECRET` | Meta app secret. When set, every POST webhook must carry a valid `X-Hub-Signature-256` header; requests with a bad signature are rejected with 403. |
   | `STAFF_HANDOFF_TEMPLATE` | Approved utility template for staff handoffs (default `staff_handoff_alert`). It needs 3 text variables: phone, name, reason. |
   | `STAFF_BOOKING_TEMPLATE` | Approved utility template sent to staff after a successful booking (default `staff_booking_alert`). It needs 3 text variables: phone, service, details. |
   | `WA_PHONE_NUMBER_ID` | WhatsApp phone number ID from the Meta app. |
   | `GEMINI_API_KEY` | Google AI Studio API key for Gemini. |
   | `GEMINI_MODEL` | Defaults to `gemini-2.5-flash`. |
   | `AI_PROVIDER` | `gemini` (default), `openrouter`, or `deepseek`. |
   | `OPENROUTER_API_KEY` / `OPENROUTER_MODEL` | For `AI_PROVIDER=openrouter`. Model defaults to the free router `openrouter/free` (50 free requests/day); e.g. `deepseek/deepseek-v4.1-flash-1017` for the cheapest paid DeepSeek. |
   | `DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL` | For `AI_PROVIDER=deepseek` (DeepSeek direct API, default model `deepseek-flash`). |
   | `SHEET_ID` | The ID in the Google Sheet URL. |
   | `GOOGLE_SERVICE_ACCOUNT_JSON` | Path to the service account JSON file (default `./service-account.json`). |
   | `STAFF_WHATSAPP` | Staff number in international digits, e.g. `919900000001`. |
   | `CLINIC_TIMEZONE` | IANA timezone, e.g. `Asia/Kolkata`. |
   | `PORT` | Server port, default `3000`. |

3. Create the Google Sheet (below), download the service account JSON, and place it next to the project.
4. Start the server:

   ```bash
   npm run dev
   ```

5. Build and run production output:

   ```bash
   npm run build
   npm start
   ```

6. Run tests:

   ```bash
   npm test
   ```

## State persistence (`ChatState` tab)

With `STATE_SYNC_ENABLED=true`, SQLite remains a fast local cache while every phone's state is mirrored to a `ChatState` tab with columns:

```text
phone | messagesJson | stateJson | interactiveJson | draftJson | updatedAt
```

Create that tab with the header row above and share the Sheet with the service account. On startup the bot hydrates SQLite from this tab, so chat memory, pause/opt-out flags, menu steps and partial bookings survive Render redeploys. This applies to both pet and clinic modes. Set `STATE_SYNC_ENABLED=false` to disable and keep everything local.

## Google Sheet setup

Create a Spreadsheet with exactly these three tabs (case-sensitive names).

### `Clinic` — two columns: `key`, `value`

| key | value |
| --- | --- |
| `clinic_name` | Smile Dental Clinic |
| `address` | 123 Main Street, Bengaluru |
| `timings` | Mon–Sat 10:00–19:00 |
| `fees_consultation` | AED 300 |
| `fees_cleaning` | AED 800 |
| `fees_implant` | AED 25,000 |
| `fees_aligner` | AED 60,000 |
| `services` | Cleaning, Fillings, Implants, Aligners |
| `phone` | +91 91222 22222 |
| `staff_whatsapp` | +91 99000 00001 |

These are the **only** clinic facts the bot may state. Missing facts cause the bot to hand off to staff. Values are cached for 5 minutes.

### `Leads` — columns: `timestamp`, `phone`, `name`, `first_message`, `last_message`, `status`, `notes`

`status` is one of `new`, `contacted`, `booked`, `needs_human`, `quiet`. The bot appends a row for a new phone number and updates the existing row afterwards.

### `Slots` — columns: `date`, `time`, `status`, `booked_by_phone`, `booked_by_name`

`date` is `YYYY-MM-DD`, `time` is `HH:mm` (24h), `status` is `free` or `booked`. Add more free rows to offer more slots.

### Sharing the Sheet with the service account

1. In Google Cloud Console, enable the **Google Sheets API** for your project.
2. Create a **Service Account** and download its JSON key as `service-account.json`.
3. Open that JSON file and copy the `client_email` value (it ends in `.iam.gserviceaccount.com`).
4. Open the Spreadsheet → **Share** → paste that email → give it **Editor** access.
5. Put the Spreadsheet ID (from its URL) into `SHEET_ID`.

The daily reminder template `appointment_reminder` must be approved in Meta Business Manager. It needs two body variables: date and time.

## Staff commands

Send these **from `STAFF_WHATSAPP`** to the bot number:

- `/bot off 919876543210` — pause the bot for that patient (their messages are stored but not answered).
- `/bot on 919876543210` — resume the bot for that patient.

Other messages from the staff number are ignored. Urgent patient messages also generate a staff summary containing the number, name, intent, reason and last three messages.

## Production guards

The bot includes several safety limits:

- Per-phone reply limits: **100 per 24 hours** and **20 per minute** by default. Tune with `MAX_REPLIES_PER_DAY` and `MAX_REPLIES_PER_MINUTE`. When hit, the bot replies once with the business phone number and pauses that phone. Recover via `GET /admin/unpause?token=<CRON_SECRET>&phone=<digits>`.
- Incoming messages are bundled for **3 seconds** per phone so quick bursts get one answer.
- Each WhatsApp `message.id` is stored; duplicate webhook deliveries are ignored.
- Reactions, stickers, locations, buttons and other system events are silently ignored. Only text questions and images/audio/video/documents are handled.
- Slots are only offered if they start at least **30 minutes** from now (clinic time). Dates like `2026-12-3` are normalised to `2026-12-03`.
- Prompts are capped at 500 characters and replies at 200 tokens. After 2 off-topic or prompt-injection attempts, the phone is paused and staff are alerted.
- A confirmed booking must match a slot the bot actually offered. Ambiguous replies like "yes" are met with a clarifying question.

## Scheduled jobs

- **08:00 clinic time daily** — sends the `appointment_reminder` template for tomorrow's booked slots.
- **09:00 clinic time Mondays** — sends a 7-day summary (new leads, messages handled, handoffs, bookings) to staff.

By default these run with in-app `node-cron`. On hosting plans that sleep (e.g. Render Free), set `CRON_SECRET` and call these endpoints from an external scheduler such as cron-job.org:

- `GET /jobs/reminders?token=<CRON_SECRET>`
- `GET /jobs/report?token=<CRON_SECRET>`

When `CRON_SECRET` is set, the in-app timers are disabled automatically so jobs never run twice. Schedule the first URL daily at 08:00 Asia/Kolkata (02:30 UTC) and the second Mondays at 09:00 Asia/Kolkata (03:30 UTC).

## Deploy on Render

1. Push the project to a Git repository. Do **not** commit `.env`, `service-account.json` or `*.db`.
2. In Render, create a new **Web Service** connected to that repository.
3. Runtime: **Node**; Build command: `npm install && npm run build`; Start command: `npm start`.
4. Add all variables from `.env.example` under **Environment**. For the service account, either add the JSON as a Secret File and set `GOOGLE_SERVICE_ACCOUNT_JSON` to its mount path, or place the file via a secret.
5. A persistent disk is optional: the app creates `./data/bot.db` on startup. Without a disk, message context and `/bot on|off` pause state reset on redeploy; leads and bookings stay safe in Google Sheets. To keep them, mount a disk at `/data` and set `BOT_DB_PATH=/data/bot.db`.
6. Render's Free plan sleeps; either upgrade to Starter so the in-app `node-cron` jobs run, or stay Free and use `CRON_SECRET` with cron-job.org calling `/jobs/reminders` and `/jobs/report`. cron times use `CLINIC_TIMEZONE`, independent of Render's server region.

## Webhook configuration in Meta

1. In Meta for Developers → your app → **WhatsApp** → **Configuration**, set the callback URL to:

   ```text
   https://YOUR_PUBLIC_HOST/webhook
   ```

   For local testing with a tunnel this is `https://YOUR_TUNNEL_HOST/webhook` (for example `https://abc-123.ngrok-free.app/webhook`).

2. Set **Verify token** to the same value as `WA_VERIFY_TOKEN` in `.env`.
3. Subscribe to the **messages** field. `GET /webhook` handles verification; `POST /webhook` handles messages. `GET /health` returns `{ "ok": true }`.
