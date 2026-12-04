/**
 * Admin API Client — canonical authenticated helper for main-app Admin API calls.
 *
 * Uses VITE_API_URL per admin/.env.example.
 * Never silently falls back to production in Preview/Staging.
 * Local dev (localhost) is the only implicit fallback.
 */

import { supabase } from './supabase';

/**
 * Resolve the Admin API base URL.
 * - Uses VITE_API_URL if configured (Preview/Staging/Production).
 * - Falls back to localhost:3000 ONLY when running on localhost.
 * - Throws visibly if VITE_API_URL is missing outside local dev.
 */
export function getAdminApiBase(
  /** Optional hostname override for testing. Production callers omit this. */
  hostnameOverride?: string,
): string {
  const configured = import.meta.env.VITE_API_URL;
  if (configured) return configured;
  // Local dev: Vite dev server on 8083, Next.js on 3000
  const hostname = hostnameOverride ?? (typeof window !== 'undefined' ? window.location.hostname : '');
  if (hostname === 'localhost') {
    return 'http://localhost:3000';
  }
  throw new Error('VITE_API_URL is not configured. Set it in your .env file.');
}

/**
 * Authenticated fetch to main-app Admin API. Attaches Bearer access_token.
 * Fails visibly if not authenticated or API base is missing.
 * Sends POST unless another JSON-body method (e.g. PATCH) is given.
 */
export async function adminApiFetch(path: string, body: Record<string, unknown>, method = 'POST', signal?: AbortSignal): Promise<Response> {
  const base = getAdminApiBase();
  const { data: session } = await supabase.auth.getSession();
  const token = session?.session?.access_token;
  if (!token) throw new Error('Not authenticated — please sign in again.');
  return fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal,
  });
}

/**
 * Authenticated GET to main-app Admin API. Attaches Bearer access_token.
 */
export async function adminApiGet(path: string): Promise<Response> {
  const base = getAdminApiBase();
  const { data: session } = await supabase.auth.getSession();
  const token = session?.session?.access_token;
  if (!token) throw new Error('Not authenticated — please sign in again.');
  return fetch(`${base}${path}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
}

/**
 * Authenticated PUT to main-app Admin API. Attaches Bearer access_token.
 */
export async function adminApiPut(path: string, body: Record<string, unknown>): Promise<Response> {
  const base = getAdminApiBase();
  const { data: session } = await supabase.auth.getSession();
  const token = session?.session?.access_token;
  if (!token) throw new Error('Not authenticated — please sign in again.');
  return fetch(`${base}${path}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

/**
 * Authenticated DELETE to main-app Admin API. Attaches Bearer access_token.
 */
export async function adminApiDelete(path: string, body: Record<string, unknown>): Promise<Response> {
  const base = getAdminApiBase();
  const { data: session } = await supabase.auth.getSession();
  const token = session?.session?.access_token;
  if (!token) throw new Error('Not authenticated — please sign in again.');
  return fetch(`${base}${path}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

/**
 * Read a JSON Admin API response. Throws an Error carrying the API's own
 * message when the request failed, so pages never mistake a refusal for success.
 */
export async function adminJson<T = Record<string, unknown>>(res: Response): Promise<T> {
  const body = await res.json().catch(() => null) as (T & { error?: string }) | null;
  if (!res.ok || !body) throw new Error(body?.error || `Request failed (${res.status})`);
  return body;
}
