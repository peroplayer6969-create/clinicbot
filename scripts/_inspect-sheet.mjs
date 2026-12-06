import { google } from 'googleapis';
import 'dotenv/config';

const sheetId = process.argv[2];
if (!sheetId) throw new Error('Usage: node scripts/_inspect-sheet.mjs <sheetId>');

const auth = new google.auth.GoogleAuth({
  keyFile: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || './service-account.json',
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});
const sheets = google.sheets({ version: 'v4', auth });

const meta = await sheets.spreadsheets.get({
  spreadsheetId: sheetId,
  fields: 'properties.title,sheets.properties.title',
});
console.log('Spreadsheet:', meta.data.properties?.title);
const tabs = (meta.data.sheets ?? []).map((s) => s.properties?.title).filter(Boolean);
console.log('Tabs:', tabs.join(', '));

for (const tab of tabs) {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: `${tab}!A1:G12`,
  });
  const rows = res.data.values ?? [];
  console.log(`\n--- ${tab} (${rows.length} shown) ---`);
  for (const row of rows) console.log(JSON.stringify(row));
}
