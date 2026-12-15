/**
 * Get Started field rules shared by the admin "Onboard Customer" page and its
 * server route (Owner request 2026-11-18: same required fields as Get Started).
 * Consumed by both the root Next.js app and the Admin Vite app.
 */

/** Same clean-up Get Started applies as the WhatsApp Name is typed (OnboardingWizard handleBotCodeChange). */
export function normalizeWhatsAppName(value: unknown): string {
  return String(value || '').trim().toUpperCase().replace(/\s+/g, '-').replace(/[^A-Z0-9-]/g, '').replace(/-+/g, '-').slice(0, 30);
}

export const WHATSAPP_NAME_REQUIRED = 'WhatsApp Name is required';
export const WHATSAPP_NAME_TOO_SHORT = 'WhatsApp Name must be at least 2 letters or numbers';
export const FEATURES_REQUIRED = 'Please select at least one feature to continue';

export function fullPhoneNumberMessage(dialingCode: string, phoneDigits: number, label = 'Business phone'): string {
  return `${label} must be the full number: ${dialingCode} followed by ${phoneDigits} digits`;
}

/**
 * Get Started's phone field (PhoneInput) only produces the country dialing code
 * followed by exactly that country's phone_digits digits. Spaces, dots, dashes
 * and brackets are ignored. Returns the normalized number, or null when it does
 * not have that shape.
 */
export function normalizeFullPhoneNumber(value: unknown, dialingCode: string, phoneDigits: number): string | null {
  const phone = String(value || '').replace(/[\s().-]/g, '');
  const localDigits = phone.slice(dialingCode.length);
  if (!dialingCode || !phone.startsWith(dialingCode) || localDigits.length !== phoneDigits || !/^\d+$/.test(localDigits)) return null;
  return phone;
}

/*
 * Clean-data rules for the admin "Onboard Customer" form (Owner request
 * 2026-12-15: "make sure the data request fields are proper"). The Admin page
 * and the server route both use these functions, so neither accepts what the
 * other refuses. Each returns the problem to show, or null when the value is fine.
 */
export const PERSON_NAME_MAX = 100;
/** Same limit as the admin business profile edit (app/api/admin/businesses/[id]/profile). */
export const BUSINESS_NAME_MAX = 200;
/** RFC 5321 address length limit, as the contact and demo-request routes use. */
export const EMAIL_MAX = 254;
/** The owner email check the server has always applied. */
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Trims and collapses runs of spaces, tabs and line breaks into one space. */
export function cleanText(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function normalizeEmail(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

/** Owner first and last name: required, at most 100 characters, with at least one letter. */
export function personNameProblem(value: unknown, label: string): string | null {
  const name = cleanText(value);
  if (!name) return `${label} is required`;
  if ([...name].length > PERSON_NAME_MAX) return `${label} must be ${PERSON_NAME_MAX} characters or fewer`;
  if (!/\p{L}/u.test(name)) return `${label} must contain letters`;
  return null;
}

/** Business name: required, at most 200 characters, with at least one letter or number. */
export function businessNameProblem(value: unknown): string | null {
  const name = cleanText(value);
  if (!name) return 'Business name is required';
  if ([...name].length > BUSINESS_NAME_MAX) return `Business name must be ${BUSINESS_NAME_MAX} characters or fewer`;
  if (!/[\p{L}\p{N}]/u.test(name)) return 'Business name must contain letters or numbers';
  return null;
}

export function emailProblem(value: unknown, label = 'Owner email'): string | null {
  const email = normalizeEmail(value);
  if (!email) return `${label} is required`;
  if (email.length > EMAIL_MAX) return `${label} must be ${EMAIL_MAX} characters or fewer`;
  if (!EMAIL_PATTERN.test(email)) return `${label} is invalid`;
  return null;
}
