/**
 * Admin navigation map (left side menu, dashboard/menu requirements r5 §3.5, S1).
 *
 * One typed map drives the left side menu and the small-screen menu: the
 * Dashboard link pinned at the top, then 8 groups that open and close.
 * Every entry is an existing page at its existing address; `permissionKey`
 * is the key that page's RoleGuard uses in routes.tsx (null for Dashboard,
 * which has no guard). Hiding a link here is display only: the RoleGuard,
 * RLS and the server routes still decide access.
 */
import type { LucideIcon } from 'lucide-react';
import {
  Activity, AlertTriangle, BadgeCheck, BarChart3, Bell, Bike, Bot, BrainCircuit, Building2, CalendarDays,
  ClipboardList, Contact, CreditCard, Eye, FileSpreadsheet, FileText, Gift, Globe, Handshake, Hash,
  Heart, Inbox, KeyRound, Landmark, Layers, LayoutDashboard, LifeBuoy, ListOrdered, Megaphone,
  MessageCircle, MessagesSquare, QrCode, Repeat, RefreshCw, ScanLine, ScrollText, Settings, ShieldCheck,
  ShoppingCart, Sparkles, Store, Target, Ticket, TrendingDown, Truck, UserCog, Users, Wallet, Zap,
} from 'lucide-react';
import type { AdminRole } from '@/lib/adminAuth';
import { hasAccess } from '@/lib/permissions';

export interface NavTab {
  label: string;
  /** The page's address, as in routes.tsx (leading slash). */
  path: string;
  /** The ADMIN_PERMISSIONS key the page's RoleGuard uses; null = no guard. */
  permissionKey: string | null;
  icon: LucideIcon;
}

export interface NavArea {
  key: string;
  label: string;
  icon: LucideIcon;
  tabs: NavTab[];
}

/** Pinned at the top of the menu, outside every group; every role sees it (F1). */
export const DASHBOARD_TAB: NavTab = { label: 'Dashboard', path: '/dashboard', permissionKey: null, icon: LayoutDashboard };

/** The 8 menu groups, in the Owner's order (OD1), with their pages (§3.5). */
export const NAV_AREAS: NavArea[] = [
  {
    key: 'shops', label: 'Shops', icon: Store, tabs: [
      { label: 'Accounts', path: '/businesses', permissionKey: 'businesses', icon: Building2 },
      { label: 'Onboard Customer', path: '/customer-onboarding', permissionKey: 'customer-onboarding', icon: UserCog },
      { label: 'WhatsApp Setup Assistance', path: '/whatsapp-assistance', permissionKey: 'customer-onboarding', icon: MessageCircle },
      { label: 'Channel Changes', path: '/channel-changes', permissionKey: 'channel-changes', icon: ShieldCheck },
      { label: 'Verification', path: '/verification', permissionKey: 'verification', icon: BadgeCheck },
      { label: 'WhatsApp Channels', path: '/whatsapp-channels', permissionKey: 'whatsapp-channels', icon: MessageCircle },
      { label: 'Category Templates', path: '/category-templates', permissionKey: 'category-templates', icon: Layers },
      { label: 'Demo Requests', path: '/demo-requests', permissionKey: 'demo-requests', icon: Inbox },
    ],
  },
  {
    key: 'people', label: 'People', icon: Users, tabs: [
      { label: 'Customers', path: '/customers', permissionKey: 'customers', icon: Contact },
      { label: 'Users', path: '/users', permissionKey: 'users', icon: Users },
      { label: 'Support', path: '/support', permissionKey: 'support', icon: LifeBuoy },
      { label: 'Chat History', path: '/chat-history', permissionKey: 'chat-history', icon: MessagesSquare },
      { label: 'Customer documents', path: '/reports', permissionKey: 'reports', icon: FileText },
      { label: 'Sign-in help', path: '/signin-help', permissionKey: 'signin-help', icon: KeyRound },
    ],
  },
  {
    key: 'sales', label: 'Sales & bookings', icon: CalendarDays, tabs: [
      { label: 'Bookings', path: '/bookings', permissionKey: 'bookings', icon: ClipboardList },
      { label: 'Orders', path: '/orders', permissionKey: 'orders', icon: ShoppingCart },
      { label: 'Waaiio Delivery', path: '/waaiio-delivery', permissionKey: 'waaiio-delivery', icon: Truck },
      { label: 'Delivery riders', path: '/waaiio-delivery/riders', permissionKey: 'waaiio-delivery-riders', icon: Bike },
      { label: 'Delivery desk', path: '/waaiio-delivery/desk', permissionKey: 'waaiio-delivery-desk', icon: Truck },
      { label: 'Rider payouts', path: '/waaiio-delivery/payouts', permissionKey: 'waaiio-delivery-payouts', icon: Truck },
      { label: 'Class Sessions', path: '/class-sessions', permissionKey: 'bookings', icon: Users },
      { label: 'Tickets', path: '/tickets', permissionKey: 'tickets', icon: Ticket },
      { label: 'Events', path: '/events', permissionKey: 'events', icon: CalendarDays },
      { label: 'Queue Mgmt', path: '/queue-management', permissionKey: 'queue-management', icon: ListOrdered },
      { label: 'Surveys', path: '/surveys', permissionKey: 'surveys', icon: ClipboardList },
      { label: 'Giving', path: '/giving', permissionKey: 'giving', icon: Heart },
      { label: 'Instant Win', path: '/promotions', permissionKey: 'promotions', icon: Gift },
    ],
  },
  {
    key: 'money', label: 'Money', icon: Wallet, tabs: [
      { label: 'Payments', path: '/payments', permissionKey: 'payments', icon: CreditCard },
      { label: 'Bank Transfers', path: '/pending-transfers', permissionKey: 'pending-transfers', icon: Landmark },
      { label: 'Late payments', path: '/late-payments', permissionKey: 'late-payments', icon: AlertTriangle },
      { label: 'Provider refunds & disputes', path: '/provider-refunds', permissionKey: 'provider-refunds', icon: RefreshCw },
      { label: 'Payouts', path: '/payouts', permissionKey: 'payouts', icon: Wallet },
      { label: 'Finance', path: '/finance', permissionKey: 'finance', icon: BarChart3 },
      { label: 'Subscriptions', path: '/subscriptions', permissionKey: 'subscriptions', icon: RefreshCw },
      { label: 'Recurring', path: '/recurring', permissionKey: 'recurring', icon: Repeat },
      { label: 'Fee Invoices', path: '/fee-invoices', permissionKey: 'fee-invoices', icon: FileSpreadsheet },
      { label: 'Messaging Credits', path: '/messaging-credits', permissionKey: 'messaging-credits', icon: CreditCard },
      { label: 'Conversation Usage', path: '/conversation-usage', permissionKey: 'conversation-usage', icon: MessageCircle },
    ],
  },
  {
    key: 'messages', label: 'Messages & bot', icon: MessageCircle, tabs: [
      { label: 'Bot Management', path: '/bot-management', permissionKey: 'bot-management', icon: Bot },
      { label: 'Bot Dropoffs', path: '/bot-dropoffs', permissionKey: 'bot-management', icon: TrendingDown },
      { label: 'Bot Keywords', path: '/bot-keywords', permissionKey: 'bot-keywords', icon: Hash },
      { label: 'Engagement', path: '/engagement', permissionKey: 'engagement', icon: ScanLine },
      { label: 'WA Templates', path: '/whatsapp-templates', permissionKey: 'whatsapp-templates', icon: FileText },
      { label: 'Notifications', path: '/notifications', permissionKey: 'notifications', icon: Bell },
      { label: 'Broadcasts', path: '/broadcasts', permissionKey: 'broadcasts', icon: Megaphone },
      { label: 'LLM Logs', path: '/llm-logs', permissionKey: 'llm-logs', icon: BrainCircuit },
      { label: 'AI Setup Log', path: '/ai-setup-log', permissionKey: 'ai-setup-log', icon: Zap },
      { label: 'AI Usage', path: '/ai-usage', permissionKey: 'ai-usage', icon: BrainCircuit },
      { label: 'Ace spend', path: '/ace-spend', permissionKey: 'ace-spend', icon: Sparkles },
      { label: 'AI Marketplace', path: '/ai-marketplace', permissionKey: 'ai-marketplace', icon: Sparkles },
    ],
  },
  {
    key: 'marketing', label: 'Marketing', icon: Megaphone, tabs: [
      { label: 'Campaigns', path: '/campaigns', permissionKey: 'campaigns', icon: Target },
      { label: 'Platform Campaigns', path: '/platform-campaigns', permissionKey: 'platform-settings', icon: QrCode },
      { label: 'Launch Subscribers', path: '/launch-subscribers', permissionKey: 'platform-settings', icon: Gift },
      { label: 'Site Announcement', path: '/site-announcement', permissionKey: 'platform-settings', icon: Sparkles },
      { label: 'Content Management', path: '/content', permissionKey: 'content', icon: FileText },
    ],
  },
  {
    key: 'resellers', label: 'Resellers', icon: Handshake, tabs: [
      { label: 'Resellers', path: '/resellers', permissionKey: 'resellers', icon: Handshake },
      { label: 'Reseller Financials', path: '/reseller-financials', permissionKey: 'reseller-financials', icon: BarChart3 },
      { label: 'Reseller Payouts', path: '/reseller-payouts', permissionKey: 'reseller-payouts', icon: Wallet },
      { label: 'Agents', path: '/agents', permissionKey: 'agents', icon: Handshake },
    ],
  },
  {
    key: 'system', label: 'Safety & system', icon: ShieldCheck, tabs: [
      { label: 'Alerts', path: '/alerts', permissionKey: 'alerts', icon: AlertTriangle },
      { label: 'Platform Settings', path: '/platform-settings', permissionKey: 'platform-settings', icon: Settings },
      { label: 'Permissions', path: '/permissions', permissionKey: 'permissions', icon: ShieldCheck },
      { label: 'Admin Team', path: '/admin-team', permissionKey: 'admin-team', icon: ShieldCheck },
      { label: 'Audit Log', path: '/audit-log', permissionKey: 'audit-log', icon: ScrollText },
      { label: 'Impersonation', path: '/impersonation', permissionKey: 'impersonation', icon: UserCog },
      { label: 'Impersonation Audit', path: '/impersonation-audit', permissionKey: 'impersonation-audit', icon: Eye },
      { label: 'System Health', path: '/system-health', permissionKey: 'system-health', icon: Activity },
      { label: 'Countries', path: '/countries', permissionKey: 'countries', icon: Globe },
      { label: 'My Passkeys', path: '/passkeys', permissionKey: 'passkeys', icon: KeyRound },
    ],
  },
];

/** Whether a role may see a tab (display only; RoleGuard and the server still decide). */
export function canSeeTab(tab: NavTab, role: AdminRole): boolean {
  return tab.permissionKey === null || hasAccess(tab.permissionKey, role);
}

/** The groups a role can see, each with only its visible pages; empty groups are left out (F4). */
export function visibleAreas(role: AdminRole): NavArea[] {
  return NAV_AREAS
    .map(area => ({ ...area, tabs: area.tabs.filter(tab => canSeeTab(tab, role)) }))
    .filter(area => area.tabs.length > 0);
}

/** The group and page for the current address (a page's own sub-paths count too). */
export function locate(areas: NavArea[], pathname: string): { area: NavArea; tab: NavTab } | null {
  for (const area of areas) {
    for (const tab of area.tabs) {
      if (pathname === tab.path || pathname.startsWith(`${tab.path}/`)) return { area, tab };
    }
  }
  return null;
}

/** Where each group's open/closed choice is kept on this computer (Q8 A). */
export const MENU_GROUPS_STORAGE_KEY = 'admin-menu-groups';
