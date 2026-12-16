/**
 * Public form file uploads (M634): limits and the words customers see.
 * Owner-approved wording and the photos-and-PDF rule (coordinator chat, 2026-12-16,
 * "Approve, photos + PDF"). Shared by the
 * upload route, the submit route and the public form page.
 */
export const FORM_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

/** The file picker's accept list: the types whose content the server can check. */
export const FORM_UPLOAD_ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,application/pdf';

export const FORM_UPLOAD_WORDS = {
  hint: 'Photo or PDF, up to 10 MB.',
  wrongType: 'This file type is not accepted. Please upload a photo (JPG, PNG, WebP or HEIC) or a PDF.',
  tooLarge: 'This file is too large. The limit is 10 MB.',
  unreadable: 'This file could not be read. Please try a different file.',
  failed: 'File upload failed. Please try again.',
  notFound: 'Form not found',
  closed: 'This form is no longer accepting responses',
} as const;

/** Submit: a file answer that this form's upload did not give. */
export const uploadAgainWords = (label: string) => `Please upload the file for "${label}" again.`;
