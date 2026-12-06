import { getFreeSlots } from '../dist/sheets.js';
const slots = await getFreeSlots(50);
const dates = [...new Set(slots.map(s => s.date))];
console.log('Unique free slot dates from Slots tab:', dates);
