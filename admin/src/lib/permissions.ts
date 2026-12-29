import type { AdminRole } from './adminAuth';

/** All admin pages and which roles can access them */
export const ADMIN_PERMISSIONS: Record<string, AdminRole[]> = {
  // Dashboard
  'dashboard': ['admin', 'support', 'finance', 'operations'],

  // Users
  'users': ['admin'],
  'customers': ['admin', 'support', 'operations'],
  'admin-team': ['admin'],
  // #1175 F16, F17: clear sign-in pauses, remove lost authenticators.
  'signin-help': ['admin'],

  // Businesses
  'businesses': ['admin', 'support', 'operations'],
  'customer-onboarding': ['admin'],
  'channel-changes': ['admin'],
  'verification': ['admin', 'operations'],
  'category-templates': ['admin'],
  'impersonation': ['admin'],
  'impersonation-audit': ['admin'],
  'resellers': ['admin'],
  'demo-requests': ['admin', 'support'],
  'reseller-financials': ['admin', 'finance'],
  'reseller-payouts': ['admin', 'finance'],
  agents: ['admin', 'finance'],

  // Operations
  'promotions': ['admin', 'support', 'operations'],
  'bookings': ['admin', 'support', 'operations'],
  'orders': ['admin', 'support', 'operations'],
  // F28 (step 6): every staff role views Payments; money actions stay full-admin only.
  'payments': ['admin', 'finance', 'support', 'operations'],
  'subscriptions': ['admin', 'finance'],
  'recurring': ['admin', 'finance'],
  'pending-transfers': ['admin', 'finance'],
  // Late payments (L3 F21): money-custody + manual-refund oversight, like the
  // refunds-waiting queue — admin and finance only.
  'late-payments': ['admin', 'finance'],
  // Provider refunds & disputes (chargeback pickup S7): full admins only, as its admin routes.
  'provider-refunds': ['admin'],
  'tickets': ['admin', 'support', 'operations'],
  'alerts': ['admin', 'support', 'operations'],
  'reports': ['admin', 'operations'],
  'queue-management': ['admin', 'operations'],
  'engagement': ['admin', 'operations'],

  // Giving
  'giving': ['admin', 'finance'],

  // Communication
  'bot-management': ['admin', 'operations'],
  'bot-keywords': ['admin', 'operations'],
  'llm-logs': ['admin'],
  'whatsapp-channels': ['admin', 'operations'],
  'whatsapp-templates': ['admin'],
  'notifications': ['admin'],
  'broadcasts': ['admin'],
  'support': ['admin', 'support'],
  'chat-history': ['admin', 'support', 'operations'],
  'surveys': ['admin', 'operations'],

  // Finance
  'payouts': ['admin', 'finance'],
  'finance': ['admin', 'finance'],
  'fee-invoices': ['admin', 'finance'],

  // System
  'content': ['admin'],
  'events': ['admin', 'operations'],
  'campaigns': ['admin', 'operations'],
  'countries': ['admin'],
  'ai-setup-log': ['admin'],
  'ai-usage': ['admin'],
  'ace-spend': ['admin'],
  'conversation-usage': ['admin'],
  'messaging-credits': ['admin'],
  'platform-settings': ['admin'],
  'audit-log': ['admin'],
  'system-health': ['admin'],
  'permissions': ['admin'],
  'ai-marketplace': ['admin'],
  // Waaiio Delivery (M603): dispatch desk + tariffs; each section and the server narrow it further
  'waaiio-delivery': ['admin', 'operations', 'finance'],
  // Waaiio Delivery riders (M605): sign-ups and rider status (desk), bank changes and earnings (finance); the server narrows each action
  'waaiio-delivery-riders': ['admin', 'operations', 'finance'],
  // Waaiio Delivery dispatch desk (M617): jobs and tasks (desk), hold clears (finance); the server narrows each action
  'waaiio-delivery-desk': ['admin', 'operations', 'finance'],
  'waaiio-delivery-payouts': ['admin', 'operations', 'finance'],
  // Every admin manages their own passkeys
  'passkeys': ['admin', 'support', 'finance', 'operations'],
};

/** Check if a role has access to a page */
export function hasAccess(page: string, role: AdminRole): boolean {
  const allowed = ADMIN_PERMISSIONS[page];
  if (!allowed) return false; // Unknown page = deny
  return allowed.includes(role);
}

/** Get all accessible pages for a role */
export function getAccessiblePages(role: AdminRole): string[] {
  return Object.entries(ADMIN_PERMISSIONS)
    .filter(([, roles]) => roles.includes(role))
    .map(([page]) => page);
}
