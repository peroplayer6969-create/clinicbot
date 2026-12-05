// Existing tests exercise the original clinic behaviour.
process.env.BOT_NICHE ||= 'clinic';
process.env.STATE_SYNC_ENABLED ||= 'false';
process.env.GEMINI_API_KEY ||= 'test-key';
process.env.GEMINI_MODEL ||= 'gemini-2.5-flash';
process.env.WA_VERIFY_TOKEN ||= 'verify-me';
process.env.WA_TOKEN ||= 'test-wa-token';
process.env.WA_PHONE_NUMBER_ID ||= '1234567890';
process.env.SHEET_ID ||= 'test-sheet-id';
process.env.GOOGLE_SERVICE_ACCOUNT_JSON ||= './service-account.json';
process.env.STAFF_WHATSAPP ||= '919900000001';
process.env.CLINIC_TIMEZONE ||= 'Asia/Kolkata';
process.env.PORT ||= '3000';
process.env.BOT_DB_PATH ||= `./data/test-bot-${Math.random().toString(36).slice(2)}.db`;
process.env.NODE_ENV = 'test';
