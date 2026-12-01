import 'dotenv/config';
import { GoogleGenAI } from '@google/genai';
import { google } from 'googleapis';
import { errorMessage, optionalEnv, requireEnv } from '../src/config';

async function check(label: string, task: () => Promise<void>): Promise<void> {
  try {
    await task();
    console.log(`${label}: PASS`);
  } catch (err) {
    console.log(`${label}: FAIL - ${errorMessage(err).replace(/\s+/g, ' ').slice(0, 300)}`);
  }
}

async function checkWaToken(): Promise<void> {
  // Auth header only; the token is never printed.
  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(requireEnv('WA_PHONE_NUMBER_ID'))}?fields=verified_name,display_phone_number`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${requireEnv('WA_TOKEN')}` },
  });
  await response.text();
  if (!response.ok) throw new Error(`Graph API returned HTTP ${response.status}`);
}

async function checkGemini(): Promise<void> {
  const ai = new GoogleGenAI({ apiKey: requireEnv('GEMINI_API_KEY') });
  const response = await ai.models.generateContent({
    model: optionalEnv('GEMINI_MODEL', 'gemini-2.5-flash'),
    contents: 'Reply with exactly: OK',
  });
  if (!String(response?.text ?? '').trim()) throw new Error('empty Gemini response');
}

async function checkSheet(): Promise<void> {
  const spreadsheetId = requireEnv('SHEET_ID');
  const auth = new google.auth.GoogleAuth({
    keyFile: requireEnv('GOOGLE_SERVICE_ACCOUNT_JSON'),
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const api = google.sheets({ version: 'v4', auth });

  const clinic = await api.spreadsheets.values.get({ spreadsheetId, range: 'Clinic!A:B' });
  if (!clinic.data.values?.length) throw new Error('Clinic tab is empty or unreadable');

  const marker = `SELFTEST_${Date.now()}`;
  let rowNumber = 0;
  try {
    await api.spreadsheets.values.append({
      spreadsheetId,
      range: 'Leads!A:G',
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: {
        values: [
          [new Date().toISOString(), marker, 'Self Test', 'selftest', 'selftest', 'quiet', 'Temporary row'],
        ],
      },
    });

    const rows = (await api.spreadsheets.values.get({ spreadsheetId, range: 'Leads!A:G' })).data.values ?? [];
    rowNumber = rows.findIndex((row) => String(row[1] ?? '') === marker) + 1;
    if (rowNumber === 0) throw new Error('appended row not found on re-read');
  } finally {
    if (rowNumber > 0) {
      try {
        const meta = await api.spreadsheets.get({
          spreadsheetId,
          fields: 'sheets(properties(sheetId,title))',
        });
        const leadsSheetId = meta.data.sheets?.find(
          (sheet) => sheet.properties?.title === 'Leads',
        )?.properties?.sheetId;
        if (leadsSheetId == null) throw new Error('Leads sheetId not found');
        await api.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: {
            requests: [
              {
                deleteDimension: {
                  range: {
                    sheetId: leadsSheetId,
                    dimension: 'ROWS',
                    startIndex: rowNumber - 1,
                    endIndex: rowNumber,
                  },
                },
              },
            ],
          },
        });
      } catch {
        // Fallback: at least clear the cells if the row cannot be deleted.
        await api.spreadsheets.values.clear({
          spreadsheetId,
          range: `Leads!A${rowNumber}:G${rowNumber}`,
        });
      }
    }
  }
}

async function main(): Promise<void> {
  await check('WA_TOKEN', checkWaToken);
  await check('GEMINI_API_KEY', checkGemini);
  await check('SHEET_READ_WRITE', checkSheet);
}

void main();
