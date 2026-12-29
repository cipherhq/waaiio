/**
 * Agent pay admin (#1614 F14 F1/F2/F9) — shared helpers for the /api/admin/agents routes.
 *
 * Every write goes through an M715 agent_private.admin_* function that consumes the admin's step-up
 * INSIDE the database (private.consume_admin_step_up, M572 pattern), bound to admin, session, action,
 * target and the exact inputs the admin confirmed, and writes the audit row in the same transaction.
 * The routes only check the admin's role and that a step-up id and session are present.
 *
 * The step-up parameters the admin app prepares must match the canonical JSON the database hashes:
 * stableStringify of the shared/agent-step-up.ts objects (sorted keys), the single source for both.
 */
import { NextResponse } from 'next/server';
import { stepUpDbError } from '@/lib/admin-step-up-db';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Roles that may see agents and their earnings. Only full admins may change anything. */
export const AGENT_READ_ROLES = ['admin', 'finance'] as const;
export const AGENT_WRITE_ROLE = 'admin' as const;

/** Step-up params for each write (the database hashes the same object). Shared with the admin app. */
export { agentStepUpParams } from '@/shared/agent-step-up';

const REFUSALS: Record<string, { status: number; error: string }> = {
  code_invalid: { status: 400, error: 'Agent ID must be 2–32 letters, numbers or dashes.' },
  name_invalid: { status: 400, error: 'Enter the agent’s name (2–120 characters).' },
  country_invalid: { status: 400, error: 'Choose the agent’s country.' },
  code_taken: { status: 409, error: 'That agent ID is already used.' },
  reason_required: { status: 400, error: 'Enter a reason (3–500 characters).' },
  reference_required: { status: 400, error: 'Enter the transfer reference (3–200 characters).' },
  not_found: { status: 404, error: 'Not found.' },
  shop_not_found: { status: 404, error: 'Shop not found.' },
  agent_inactive: { status: 409, error: 'That agent is switched off. Switch them on first.' },
  country_mismatch: { status: 409, error: 'The agent and the shop must be in the same country.' },
  no_agent: { status: 409, error: 'This shop has no agent to remove.' },
  unchanged: { status: 409, error: 'This shop already has that agent.' },
  shop_has_agent: { status: 409, error: 'This shop was already linked to another agent. A shop can’t change agent.' },
  invalid: { status: 400, error: 'Invalid request.' },
};

/** Maps a database refusal ('agent_refused: <reason>' or a step-up error) to a response; null otherwise. */
export function agentDbError(message: string | undefined): NextResponse | null {
  const stepUp = stepUpDbError(message);
  if (stepUp) return stepUp;
  const m = /agent_refused: ([a-z_]+)/.exec(message ?? '');
  if (!m) return null;
  const r = REFUSALS[m[1]] ?? REFUSALS.invalid;
  return NextResponse.json({ error: r.error, code: m[1] }, { status: r.status });
}
