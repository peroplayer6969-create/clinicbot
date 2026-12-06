import { google } from 'googleapis';
import 'dotenv/config';

const auth = new google.auth.GoogleAuth({
  keyFile: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || './service-account.json',
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});

const sheets = google.sheets({ version: 'v4', auth });
const res = await sheets.spreadsheets.get({
  spreadsheetId: process.env.SHEET_ID,
  fields: 'properties.title,sheets.properties.title',
});
console.log('Spreadsheet:', res.data.properties?.title);
console.log('Tabs:', (res.data.sheets ?? []).map((s) => s.properties?.title).join(', '));
