/**
 * Admin navigation map (admin redesign step 3, requirements r5 §5, S2).
 *
 * One typed map drives the icon rail, the area tabs and the mobile menu.
 * Every entry is an existing page at its existing address; `permissionKey`
 * is the key that page's RoleGuard uses in routes.tsx (null for Dashboard,
 * which has no guard). Hiding a link here is display only: the RoleGuard,
 * RLS and the server routes still decide access.
 */
import type { LucideIcon } from 'lucide-react';
import {
  Activity, AlertTriangle, BadgeCheck, BarChart3, Bell, Bot, BrainCircuit, Building2, CalendarDays,
  ClipboardList, Contact, CreditCard, Eye, FileSpreadsheet, FileText, Gift, Globe, Handshake, Hash,
  Heart, Inbox, KeyRound, Landmark, Layers, LayoutDashboard, LifeBuoy, ListOrdered, Megaphone,
  MessageCircle, MessagesSquare, QrCode, Repeat, RefreshCw, ScanLine, ScrollText, Settings, ShieldCheck,
  ShoppingCart, Sparkles, Store, Target, Ticket, TrendingDown, UserCog, Users, Wallet, Zap,
} from 'lucide-react';
import type { AdminRole } from '@/lib/adminAuth';
import { ADMIN_PERMISSIONS } from '@/lib/permissions';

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

export const NAV_AREAS: NavArea[] = [
  {
    key: 'home', label: 'Home', icon: LayoutDashboard, tabs: [
      { label: 'Dashboard', path: '/dashboard', permissionKey: null, icon: LayoutDashboard },
      { label: 'Alerts', path: '/alerts', permissionKey: 'alerts', icon: AlertTriangle },
      { label: 'Reports', path: '/reports', permissionKey: 'reports', icon: FileText },
      { label: 'Engagement', path: '/engagement', permissionKey: 'engagement', icon: ScanLine },
    ],
  },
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
      { label: 'Resellers', path: '/resellers', permissionKey: 'resellers', icon: Handshake },
    ],
  },
  {
    key: 'people', label: 'People', icon: Users, tabs: [
      { label: 'Customers', path: '/customers', permissionKey: 'customers', icon: Contact },
      { label: 'Users', path: '/users', permissionKey: 'users', icon: Users },
      { label: 'Support', path: '/support', permissionKey: 'support', icon: LifeBuoy },
      { label: 'Chat History', path: '/chat-history', permissionKey: 'chat-history', icon: MessagesSquare },
      { label: 'Sign-in help', path: '/signin-help', permissionKey: 'signin-help', icon: KeyRound },
    ],
  },
  {
    key: 'sales', label: 'Sales & bookings', icon: CalendarDays, tabs: [
      { label: 'Bookings', path: '/bookings', permissionKey: 'bookings', icon: ClipboardList },
      { label: 'Orders', path: '/orders', permissionKey: 'orders', icon: ShoppingCart },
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
      { label: 'Payouts', path: '/payouts', permissionKey: 'payouts', icon: Wallet },
      { label: 'Finance', path: '/finance', permissionKey: 'finance', icon: BarChart3 },
      { label: 'Subscriptions', path: '/subscriptions', permissionKey: 'subscriptions', icon: RefreshCw },
      { label: 'Recurring', path: '/recurring', permissionKey: 'recurring', icon: Repeat },
      { label: 'Fee Invoices', path: '/fee-invoices', permissionKey: 'fee-invoices', icon: FileSpreadsheet },
      { label: 'Reseller Financials', path: '/reseller-financials', permissionKey: 'reseller-financials', icon: BarChart3 },
      { label: 'Reseller Payouts', path: '/reseller-payouts', permissionKey: 'reseller-payouts', icon: Wallet },
      { label: 'Messaging Credits', path: '/messaging-credits', permissionKey: 'messaging-credits', icon: CreditCard },
      { label: 'Conversation Usage', path: '/conversation-usage', permissionKey: 'conversation-usage', icon: MessageCircle },
    ],
  },
  {
    key: 'messages', label: 'Messages & bot', icon: MessageCircle, tabs: [
      { label: 'Bot Management', path: '/bot-management', permissionKey: 'bot-management', icon: Bot },
      { label: 'Bot Dropoffs', path: '/bot-dropoffs', permissionKey: 'bot-management', icon: TrendingDown },
      { label: 'Bot Keywords', path: '/bot-keywords', permissionKey: 'bot-keywords', icon: Hash },
      { label: 'WA Templates', path: '/whatsapp-templates', permissionKey: 'whatsapp-templates', icon: FileText },
      { label: 'Notifications', path: '/notifications', permissionKey: 'notifications', icon: Bell },
      { label: 'Broadcasts', path: '/broadcasts', permissionKey: 'broadcasts', icon: Megaphone },
      { label: 'LLM Logs', path: '/llm-logs', permissionKey: 'llm-logs', icon: BrainCircuit },
      { label: 'AI Setup Log', path: '/ai-setup-log', permissionKey: 'ai-setup-log', icon: Zap },
      { label: 'AI Usage', path: '/ai-usage', permissionKey: 'ai-usage', icon: BrainCircuit },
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
    key: 'system', label: 'Safety & system', icon: ShieldCheck, tabs: [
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
  if (tab.permissionKey === null) return true;
  return (ADMIN_PERMISSIONS[tab.permissionKey] ?? []).includes(role);
}

/** The areas a role can see, each with only its visible tabs; empty areas are left out (F3). */
export function visibleAreas(role: AdminRole): NavArea[] {
  return NAV_AREAS
    .map(area => ({ ...area, tabs: area.tabs.filter(tab => canSeeTab(tab, role)) }))
    .filter(area => area.tabs.length > 0);
}

/** The area and tab for the current address (a page's own sub-paths count too). */
export function locate(areas: NavArea[], pathname: string): { area: NavArea; tab: NavTab } | null {
  for (const area of areas) {
    for (const tab of area.tabs) {
      if (pathname === tab.path || pathname.startsWith(`${tab.path}/`)) return { area, tab };
    }
  }
  return null;
}
