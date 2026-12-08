/**
 * Pet-boarding business facts. The editable source of truth is the Google
 * Sheet (`PetInfo`, `PetBranches`, `PetServices`); these constants are the
 * fallback when those tabs are missing or empty. The original dental-clinic
 * facts remain in the Sheet and `buildClinicSystemPrompt()` for clinic mode.
 */
import { formatAED } from './config';
import type { PetBusinessInfo } from './sheets';

/** Meta WhatsApp Business Policy 4.7 — stay strictly within the business scope. */
export const PET_SCOPE_RULE =
  'You are ONLY the booking and enquiry assistant for Second Home Dog Boarding. NEVER answer general-knowledge questions, trivia, coding, weather, essays, or give veterinary/medical diagnoses.';
export const PET_OFFTOPIC_REPLY =
  'I can only help with Second Home Dog Boarding, Daycare, Grooming, Training, and Pet Taxi enquiries. Would you like to check availability or book a slot?';
export const PET_HANDOFF_RULE =
  'If the user asks to speak to a human/staff member, or reports an urgent/medical/aggression issue, give the branch phone (+91 77606 01012 for HSR / +91 63643 68438 for Kudlu) and set needsHuman=true so staff can follow up.';

export interface PetBranch {
  name: string;
  address: string;
  hours: string;
  phones: string[];
  details?: string;
}

export const PET_BUSINESS = {
  name: 'Second Home Dog Boarding And Grooming (Air Conditioned)',
  founder: 'Prakash',
  branches: [
    {
      name: 'HSR Layout (Primary)',
      address: '136, 17th A Main Rd, Sector 4, HSR Layout, Bengaluru 560102',
      hours: '7:00 AM – 9:00 PM daily',
      phones: ['+91 77606 01012', '+91 77604 19581'],
      details: '6,000 sq ft duplex AC home, cage-free & leash-free, 24/7 caretakers, daily video updates, home-style food',
    },
    {
      name: 'Kudlu / Parappana Agrahara',
      address: '115, Sai Sree Layout, Parappana Agrahara, Bengaluru 560100',
      hours: '7:00 AM – 10:00 PM daily',
      phones: ['+91 63643 68438'],
    },
  ] as PetBranch[],
  services: [
    'Pet Day Care — Half Day (<12 hours) AED 600; Full Day (24 hours) AED 1,000 (playtime, home-style food, walks; varies from dog to dog)',
    'Overnight Dog Boarding — cage-free & leash-free AC home, 24/7 caretakers, walks, tick checks, daily video updates; exact rate confirmed by team based on breed & stay duration',
    'Pet Grooming — bathing, hair trimming, nail care; exact quote depends on breed',
    'Pet Taxi / Cab — pickup & drop-off for vet visits, daycare, grooming or boarding; quote depends on distance',
    'Dog Training & Socialization — positive reinforcement ("Work then Reward"), obedience, breed-specific training (e.g. Huskies, German Shepherds); quote confirmed by team',
    'Dog Birthday Celebrations — custom celebration packages',
  ],
  behavior: [
    PET_SCOPE_RULE,
    PET_OFFTOPIC_REPLY,
    PET_HANDOFF_RULE,
    'Reply warmly, concisely and naturally like a helpful pet-care concierge on WhatsApp. No robotic walls of text.',
    'Answer pricing, cage-free/AC setup, food, video updates, Pet Taxi and branches accurately from PET BUSINESS DATA only.',
    'Never invent prices. Overnight boarding, grooming, training and Pet Taxi quotes depend on breed, stay duration or distance — say our team will confirm and set needsHuman=true so staff can follow up.',
    'Collect booking details naturally across turns: Pet Parent Name, Dog Name & Breed, Service needed (ANY service: day care, boarding, grooming, pet taxi, training, birthdays), Preferred Branch (HSR Layout or Kudlu), Check-in Date, Check-out Date (only if boarding), Special Requests (Pet Taxi pickup, diet, medications).',
    'Ask for missing details in SMALL GROUPED questions (2-3 details per message), not one at a time. Example: "Your name and your dog\'s name & breed?" then "Which service and which branch?" then "Check-in date, check-out if boarding, and any special requests?" Do not write a booking until every required detail is present AND the parent clearly confirms.',
  ],
};

export function petBusinessText(): string {
  const branches = PET_BUSINESS.branches
    .map(
      (branch) =>
        `- ${branch.name}: ${branch.address} | Hours: ${branch.hours} | Phone: ${branch.phones.join(' / ')}${
          branch.details ? ` | ${branch.details}` : ''
        }`,
    )
    .join('\n');

  return [
    `Business Name: ${PET_BUSINESS.name}`,
    `Founder: ${PET_BUSINESS.founder}`,
    `Branches:\n${branches}`,
    `Services & Pricing:\n${PET_BUSINESS.services.map((service) => `- ${service}`).join('\n')}`,
    `Behavior Rules:\n${PET_BUSINESS.behavior.map((rule, index) => `${index + 1}. ${rule}`).join('\n')}`,
  ].join('\n');
}

/** Replace any rupee markings in free-text sheet data with AED for display. */
function toAED(text: string): string {
  return String(text ?? '')
    .replace(/₹\s*/g, 'AED ')
    .replace(/\bRs\.?\s*/gi, 'AED ')
    .replace(/\bINR\s*/gi, 'AED ');
}

/** Render Sheet-backed business facts for the Gemini system prompt. */
export function formatPetBusinessInfo(info: PetBusinessInfo): string {
  const get = (key: string, fallback = ''): string => info.info[key]?.trim() || fallback;
  const branches = info.branches.length
    ? info.branches
        .map(
          (branch) =>
            `- ${branch.branchName}: ${branch.address} | Hours: ${branch.hours} | Phone: ${branch.phones}${
              branch.highlights ? ` | ${branch.highlights}` : ''
            }`,
        )
        .join('\n')
    : '(no branches listed)';
  const services = info.services.length
    ? info.services
        .map((service) => {
          const price = service.price ? ` | Price: ${formatAED(service.price)}` : '';
          const quote = service.quoteNote ? ` | Quote: ${toAED(service.quoteNote)}` : '';
          return `- ${service.serviceName}: ${toAED(service.details)}${price}${quote}`;
        })
        .join('\n')
    : '(no services listed)';

  return [
    `Business Name: ${get('business_name', PET_BUSINESS.name)}`,
    `Founder: ${get('founder', PET_BUSINESS.founder)}`,
    `Service Area: ${get('service_area', 'Bengaluru')}`,
    `Emergency / Primary Phone: ${get('primary_phone', petPrimaryPhone())}`,
    `Backup Phone: ${get('backup_phone', '')}`,
    `Branches:\n${branches}`,
    `Services & Pricing:\n${services}`,
  ].join('\n');
}

/** Primary phone used when a rate limit or off-topic guard redirects the user. */
export function petPrimaryPhone(): string {
  return PET_BUSINESS.branches[0].phones[0].replace(/\s/g, '');
}
