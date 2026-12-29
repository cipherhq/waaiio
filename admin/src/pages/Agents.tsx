/**
 * Agents (#1614 F14 F1/F2/F9) — people who sign shops up for Waaiio and earn a fixed monthly commission
 * while those shops pay. Built on the Reseller Payouts pattern: a list, a detail window, and every change
 * confirmed with a step-up.
 *
 * - Admin and finance can see agents, their shops and earnings. Only a full admin can change anything.
 * - Every change (add or edit an agent, link a shop, create a payout, mark a payout paid) asks for a fresh
 *   step-up. The database consumes it inside the write, bound to the exact inputs shown here, and writes
 *   the audit row in the same transaction.
 * - "Create payout" only makes a payout that is owed. It is paid only when an admin has sent the money
 *   outside Waaiio and marks it paid with the transfer reference. Approval alone never means paid.
 * - Switching agent pay on for a country is an Owner action and is not on this screen (read only here).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Handshake, Plus, Link2 } from 'lucide-react';
import { useAdminSession } from '@/components/AdminLayout';
import { DetailModal, DetailRow } from '@/components/DetailModal';
import { StepUpDialog } from '@/components/StepUpDialog';
import { useStepUp } from '@/hooks/useStepUp';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
import { fmtCurrency, fmtDate } from '@/lib/formatters';
import { agentStepUpParams } from '@shared/agent-step-up';

interface Money {
  currency: string;
  earned_minor: number;
  paid_minor: number;
  awaiting_payment_minor: number;
  unpaid_minor: number;
  reversed_minor: number;
}
export interface AgentRow {
  id: string;
  code: string;
  display_name: string;
  country_code: string;
  active: boolean;
  created_at: string;
  shops: number;
  paying_shops: number;
  money: Money[];
}
interface CountrySetting { country_code: string; enabled: boolean; currency: string }
interface Amount { currency: string; amount_minor: number }
interface ShopLink {
  link_id: string;
  business_id: string;
  name: string;
  slug: string;
  plan: string | null;
  active: boolean;
  assigned_at: string;
  ended_at: string | null;
  reason: string | null;
  commission_month: number | null;
  paid_to_waaiio: Amount[];
  sales_30d: { currency: string; count: number; amount: number }[];
  earned: Amount[];
}
interface LedgerRow {
  id: string;
  business_id: string;
  plan: string;
  clock_month: number;
  band: number;
  paid_month: string;
  amount_minor: number;
  currency: string;
  payout_id: string | null;
  reversed: boolean;
}
interface PayoutRow {
  id: string;
  currency: string;
  net_amount_minor: number;
  status: string;
  transfer_reference: string | null;
  paid_at: string | null;
  created_at: string;
}
interface AgentDetail {
  agent: { id: string; code: string; display_name: string; country_code: string; active: boolean };
  country_setting: { enabled: boolean; currency: string; term_months: number } | null;
  shops: ShopLink[];
  ledger: LedgerRow[];
  payouts: PayoutRow[];
}
interface FoundShop {
  shop: { id: string; name: string; slug: string; country_code: string; subscription_tier: string | null };
  currentAgent: { agent_id: string; agents: { code: string; display_name: string } | null } | null;
}

/** Ledger, payout and subscription amounts are minor units (kobo, cents). */
const minor = (amount: number, currency: string) => fmtCurrency(amount / 100, currency);
const amounts = (list: Amount[]) => (list.length ? list.map(a => minor(a.amount_minor, a.currency)).join(' · ') : '—');
const moneyCol = (money: Money[], key: keyof Omit<Money, 'currency'>) =>
  money.length ? money.map(m => minor(m[key], m.currency)).join(' · ') : '—';

const PAYOUT_STATUS: Record<string, string> = { approved: 'Waiting to be paid', paid: 'Paid' };

async function readJson(res: Response): Promise<Record<string, unknown>> {
  return res.json().catch(() => ({}));
}

export default function Agents() {
  const role = useAdminSession()?.role;
  const isFullAdmin = role === 'admin';

  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [countries, setCountries] = useState<CountrySetting[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');

  const [detail, setDetail] = useState<AgentDetail | null>(null);
  // Bumped on each load so the detail window's form fields reset after a saved change.
  const [detailVersion, setDetailVersion] = useState(0);
  const [detailError, setDetailError] = useState('');

  const [addOpen, setAddOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);

  const stepUp = useStepUp();
  const stepUpCallbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);

  const loadAgents = useCallback(async () => {
    setLoadError('');
    try {
      const res = await adminApiGet('/api/admin/agents');
      const data = await readJson(res);
      if (!res.ok) throw new Error(String(data.error ?? 'Could not load agents.'));
      setAgents((data.agents as AgentRow[]) ?? []);
      setCountries((data.countries as CountrySetting[]) ?? []);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Could not load agents.');
    } finally {
      setLoading(false);
    }
  }, []);

  const openDetail = useCallback(async (id: string) => {
    setDetailError('');
    setActionError('');
    try {
      const res = await adminApiGet(`/api/admin/agents/${id}`);
      const data = await readJson(res);
      if (!res.ok) throw new Error(String(data.error ?? 'Could not load the agent.'));
      setDetail(data as unknown as AgentDetail);
      setDetailVersion(v => v + 1);
    } catch (e) {
      setDetailError(e instanceof Error ? e.message : 'Could not load the agent.');
    }
  }, []);

  useEffect(() => {
    if (role === 'admin' || role === 'finance') void loadAgents();
  }, [role, loadAgents]);

  /**
   * Runs one confirmed change: prepare a step-up bound to the action, target and exact params, then send
   * the request with the step-up id. The request body must carry the same values as `params`.
   */
  async function confirmed(o: {
    actionType: 'agent_manage' | 'agent_payout_generate' | 'agent_payout_mark_paid';
    targetId: string | null;
    params: Record<string, unknown>;
    description: string;
    send: (stepUpId: string) => Promise<Response>;
    done: string;
    /** Runs only after the change succeeded (which, with an authenticator code, is after this returns). */
    after?: () => Promise<void> | void;
  }): Promise<void> {
    setActionError('');
    setMessage('');
    setBusy(true);
    const onAuthorized = async (stepUpId: string) => {
      const res = await o.send(stepUpId);
      const data = await readJson(res);
      if (!res.ok) {
        setActionError(String(data.error ?? 'That did not work. Please try again.'));
        return;
      }
      setMessage(o.done);
      await loadAgents();
      if (o.after) await o.after();
    };
    stepUpCallbackRef.current = onAuthorized;
    try {
      await stepUp.execute({ actionType: o.actionType, targetId: o.targetId, params: o.params, description: o.description, onAuthorized });
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'That did not work. Please try again.');
      stepUp.reset();
    } finally {
      setBusy(false);
    }
  }

  if (role !== 'admin' && role !== 'finance') {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-center">
        <AlertCircle className="h-12 w-12 text-red-400 mb-4" />
        <p className="text-gray-600">Only admin and finance can see agents.</p>
      </div>
    );
  }

  const enabled = countries.filter(c => c.enabled);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2"><Handshake className="h-6 w-6" /> Agents</h1>
          <p className="text-sm text-gray-500 mt-1">
            People who sign shops up for Waaiio. An agent earns a fixed amount each month a linked shop pays for Pro or Premium.
          </p>
        </div>
        {isFullAdmin && (
          <div className="flex gap-2">
            <button onClick={() => { setActionError(''); setLinkOpen(true); }} className="inline-flex items-center gap-1.5 rounded-xl border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
              <Link2 className="h-4 w-4" /> Link a shop
            </button>
            <button onClick={() => { setActionError(''); setAddOpen(true); }} className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700">
              <Plus className="h-4 w-4" /> Add agent
            </button>
          </div>
        )}
      </div>

      <div role="status" className="rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-700">
        {enabled.length === 0
          ? 'Agent pay is off in every country. No commission is earned until the Owner switches a country on.'
          : `Agent pay is on in: ${enabled.map(c => `${c.country_code} (${c.currency})`).join(', ')}.`}
      </div>

      {message && <div role="status" className="rounded-xl bg-green-50 px-4 py-3 text-sm text-green-800">{message}</div>}
      {actionError && !detail && !addOpen && !linkOpen && <div role="alert" className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">{actionError}</div>}
      {loadError && <div role="alert" className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">{loadError}</div>}
      {detailError && <div role="alert" className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">{detailError}</div>}

      <div className="overflow-x-auto rounded-2xl border border-gray-200 bg-white">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 text-left text-xs font-medium uppercase text-gray-500">
            <tr>
              <th className="px-4 py-3">Agent</th>
              <th className="px-4 py-3">Country</th>
              <th className="px-4 py-3">Shops</th>
              <th className="px-4 py-3">Paying this month</th>
              <th className="px-4 py-3">Earned</th>
              <th className="px-4 py-3">Paid</th>
              <th className="px-4 py-3">Waiting to be paid</th>
              <th className="px-4 py-3">Not in a payout yet</th>
              <th className="px-4 py-3">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {loading && <tr><td colSpan={9} className="px-4 py-6 text-center text-gray-500">Loading…</td></tr>}
            {!loading && agents.length === 0 && !loadError && (
              <tr><td colSpan={9} className="px-4 py-6 text-center text-gray-500">No agents yet.</td></tr>
            )}
            {agents.map(a => (
              <tr key={a.id} className="hover:bg-gray-50">
                <td className="px-4 py-3">
                  {/* A real button so the agent opens from the keyboard too (WCAG 2.1.1). */}
                  <button type="button" onClick={() => void openDetail(a.id)} className="text-left rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
                    <div className="font-medium text-blue-700 hover:underline">{a.display_name}</div><div className="text-xs text-gray-500">{a.code}</div>
                  </button>
                </td>
                <td className="px-4 py-3">{a.country_code}</td>
                <td className="px-4 py-3">{a.shops}</td>
                <td className="px-4 py-3">{a.paying_shops}</td>
                <td className="px-4 py-3">{moneyCol(a.money, 'earned_minor')}</td>
                <td className="px-4 py-3">{moneyCol(a.money, 'paid_minor')}</td>
                <td className="px-4 py-3">{moneyCol(a.money, 'awaiting_payment_minor')}</td>
                <td className="px-4 py-3">{moneyCol(a.money, 'unpaid_minor')}</td>
                <td className="px-4 py-3">{a.active ? 'On' : 'Off'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {addOpen && (
        <AddAgentModal
          busy={busy}
          error={actionError}
          onClose={() => setAddOpen(false)}
          onSubmit={(code, name, country) => confirmed({
              actionType: 'agent_manage', targetId: null,
              params: agentStepUpParams.create(code, name, country),
              description: `Add agent ${code} (${name}, ${country})`,
              send: id => adminApiFetch('/api/admin/agents', { code, displayName: name, countryCode: country, stepUpId: id }),
              done: `Agent ${code} added.`,
              after: () => setAddOpen(false),
            })}
        />
      )}

      {linkOpen && (
        <LinkShopModal
          agents={agents}
          busy={busy}
          error={actionError}
          setError={setActionError}
          onClose={() => setLinkOpen(false)}
          onSubmit={(found, agentId, reason) => {
            const agent = agents.find(a => a.id === agentId);
            return confirmed({
              actionType: 'agent_manage', targetId: found.shop.id,
              params: agentStepUpParams.link(agentId, reason),
              description: agentId
                ? `Link ${found.shop.name} to agent ${agent?.code ?? agentId}`
                : `Remove the agent from ${found.shop.name}`,
              send: id => adminApiFetch('/api/admin/agents/links', { businessId: found.shop.id, agentId, reason, stepUpId: id }),
              done: agentId ? `${found.shop.name} is now linked to ${agent?.code ?? 'the agent'}.` : `${found.shop.name} no longer has an agent.`,
              after: () => setLinkOpen(false),
            });
          }}
        />
      )}

      {detail && (
        <AgentDetailModal
          key={detailVersion}
          detail={detail}
          isFullAdmin={isFullAdmin}
          busy={busy}
          error={actionError}
          onClose={() => { setDetail(null); setActionError(''); }}
          onUpdate={(name, active, reason) => confirmed({
            actionType: 'agent_manage', targetId: detail.agent.id,
            params: agentStepUpParams.update(name, active, reason),
            description: `Change agent ${detail.agent.code}: ${name}, ${active ? 'on' : 'off'}`,
            send: id => adminApiFetch(`/api/admin/agents/${detail.agent.id}`, { displayName: name, active, reason, stepUpId: id }, 'PATCH'),
            done: `Agent ${detail.agent.code} changed.`,
            after: () => openDetail(detail.agent.id),
          })}
          onGenerate={currency => confirmed({
            actionType: 'agent_payout_generate', targetId: detail.agent.id,
            params: agentStepUpParams.generate(currency),
            description: `Create a ${currency} payout for agent ${detail.agent.code}`,
            send: id => adminApiFetch(`/api/admin/agents/${detail.agent.id}/payouts`, { currency, stepUpId: id }),
            done: `Payout created. It is waiting to be paid: send the money, then mark it paid.`,
            after: () => openDetail(detail.agent.id),
          })}
          onMarkPaid={(payout, reference) => confirmed({
            actionType: 'agent_payout_mark_paid', targetId: payout.id,
            params: agentStepUpParams.markPaid(reference),
            description: `Mark paid ${minor(payout.net_amount_minor, payout.currency)} to agent ${detail.agent.code}, transfer reference ${reference}`,
            send: id => adminApiFetch(`/api/admin/agent-payouts/${payout.id}`, { transferReference: reference, stepUpId: id }, 'PATCH'),
            done: 'Payout marked paid.',
            after: () => openDetail(detail.agent.id),
          })}
        />
      )}

      <StepUpDialog
        open={stepUp.state.phase === 'awaiting-code' || stepUp.state.phase === 'verifying'}
        description={stepUp.state.description}
        method={stepUp.state.method}
        error={stepUp.state.error}
        loading={stepUp.state.phase === 'verifying'}
        onSubmit={code => { if (stepUpCallbackRef.current) void stepUp.submitCode(code, stepUpCallbackRef.current); }}
        onCancel={() => { stepUpCallbackRef.current = null; stepUp.reset(); setBusy(false); }}
      />
    </div>
  );
}

const input = 'w-full rounded-xl border border-gray-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none';
const primary = 'rounded-xl bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50';

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="block text-sm"><span className="mb-1 block font-medium text-gray-700">{label}</span>{children}</label>;
}

function AddAgentModal({ busy, error, onClose, onSubmit }: {
  busy: boolean; error: string; onClose: () => void; onSubmit: (code: string, name: string, country: string) => Promise<void>;
}) {
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [country, setCountry] = useState('');
  return (
    <DetailModal open onClose={onClose} title="Add agent">
      <form className="space-y-3" onSubmit={e => { e.preventDefault(); void onSubmit(code.trim().toUpperCase(), name.trim(), country.trim().toUpperCase()); }}>
        <Field label="Agent ID"><input className={input} value={code} onChange={e => setCode(e.target.value)} placeholder="e.g. LAG-001" maxLength={32} required /></Field>
        <Field label="Name"><input className={input} value={name} onChange={e => setName(e.target.value)} maxLength={120} required /></Field>
        <Field label="Country (2 letters)"><input className={input} value={country} onChange={e => setCountry(e.target.value)} placeholder="NG" maxLength={2} required /></Field>
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <button type="submit" disabled={busy} className={primary}>Add agent</button>
      </form>
    </DetailModal>
  );
}

function LinkShopModal({ agents, busy, error, setError, onClose, onSubmit }: {
  agents: AgentRow[]; busy: boolean; error: string; setError: (e: string) => void; onClose: () => void;
  onSubmit: (found: FoundShop, agentId: string | null, reason: string) => Promise<void>;
}) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<FoundShop | null>(null);
  const [agentId, setAgentId] = useState('');
  const [reason, setReason] = useState('');

  async function find() {
    setError('');
    setFound(null);
    const res = await adminApiGet(`/api/admin/agents/links?shop=${encodeURIComponent(query.trim())}`);
    const data = await readJson(res);
    if (!res.ok) { setError(String(data.error ?? 'Shop not found.')); return; }
    setFound(data as unknown as FoundShop);
  }

  const choices = found ? agents.filter(a => a.active && a.country_code === found.shop.country_code) : [];
  return (
    <DetailModal open onClose={onClose} title="Link a shop to an agent" wide>
      <div className="space-y-3">
        <Field label="Shop link name or ID">
          <div className="flex gap-2">
            <input className={input} value={query} onChange={e => setQuery(e.target.value)} placeholder="e.g. bolas-kitchen" />
            <button type="button" onClick={() => void find()} className="rounded-xl border border-gray-300 px-4 py-2 text-sm">Find</button>
          </div>
        </Field>
        {found && (
          <form className="space-y-3" onSubmit={e => { e.preventDefault(); void onSubmit(found, agentId || null, reason.trim()); }}>
            <div className="rounded-xl bg-gray-50 p-3 text-sm space-y-1">
              <DetailRow label="Shop" value={`${found.shop.name} (${found.shop.slug})`} />
              <DetailRow label="Country" value={found.shop.country_code} />
              <DetailRow label="Current agent" value={found.currentAgent?.agents ? `${found.currentAgent.agents.display_name} (${found.currentAgent.agents.code})` : 'None'} />
            </div>
            <Field label="New agent">
              <select className={input} value={agentId} onChange={e => setAgentId(e.target.value)}>
                <option value="">No agent (remove)</option>
                {choices.map(a => <option key={a.id} value={a.id}>{a.display_name} ({a.code})</option>)}
              </select>
            </Field>
            <p className="text-xs text-gray-500">
              Changing the agent never restarts the shop&rsquo;s 24 months. The old agent keeps what they already earned.
            </p>
            <Field label="Reason"><input className={input} value={reason} onChange={e => setReason(e.target.value)} maxLength={500} required /></Field>
            {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
            <button type="submit" disabled={busy} className={primary}>{agentId ? 'Link shop' : 'Remove agent'}</button>
          </form>
        )}
        {!found && error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      </div>
    </DetailModal>
  );
}

function AgentDetailModal({ detail, isFullAdmin, busy, error, onClose, onUpdate, onGenerate, onMarkPaid }: {
  detail: AgentDetail; isFullAdmin: boolean; busy: boolean; error: string; onClose: () => void;
  onUpdate: (name: string, active: boolean, reason: string) => Promise<void>;
  onGenerate: (currency: string) => Promise<void>;
  onMarkPaid: (payout: PayoutRow, reference: string) => Promise<void>;
}) {
  const { agent } = detail;
  const [name, setName] = useState(agent.display_name);
  const [active, setActive] = useState(agent.active);
  const [reason, setReason] = useState('');
  const [refs, setRefs] = useState<Record<string, string>>({});

  // Currencies with earnings not yet in any payout: each can get its own payout.
  const unpaid = new Map<string, number>();
  for (const l of detail.ledger) {
    if (!l.reversed && !l.payout_id) unpaid.set(l.currency, (unpaid.get(l.currency) ?? 0) + l.amount_minor);
  }
  const shopName = (id: string) => detail.shops.find(s => s.business_id === id)?.name ?? id.slice(0, 8);

  return (
    <DetailModal open onClose={onClose} title={`${agent.display_name} (${agent.code})`} wide>
      <div className="space-y-6 text-sm">
        <div className="space-y-1">
          <DetailRow label="Country" value={agent.country_code} />
          <DetailRow label="Agent pay in this country" value={detail.country_setting?.enabled ? `On (${detail.country_setting.currency})` : 'Off'} />
          <DetailRow label="Status" value={agent.active ? 'On' : 'Off'} />
        </div>

        {error && <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-red-700">{error}</p>}

        {isFullAdmin && (
          <form className="space-y-2 rounded-xl border border-gray-200 p-3" onSubmit={e => { e.preventDefault(); void onUpdate(name.trim(), active, reason.trim()); }}>
            <h4 className="font-semibold text-gray-900">Edit agent</h4>
            <Field label="Name"><input className={input} value={name} onChange={e => setName(e.target.value)} maxLength={120} required /></Field>
            <label className="flex items-center gap-2"><input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} /> Agent is on (earns commission)</label>
            <Field label="Reason"><input className={input} value={reason} onChange={e => setReason(e.target.value)} maxLength={500} required /></Field>
            <button type="submit" disabled={busy} className={primary}>Save changes</button>
          </form>
        )}

        <section>
          <h4 className="mb-2 font-semibold text-gray-900">Shops</h4>
          {detail.shops.length === 0 ? <p className="text-gray-500">No shops linked yet.</p> : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-xs">
                <thead className="text-left text-gray-500"><tr>
                  <th className="py-1 pr-3">Shop</th><th className="py-1 pr-3">Plan</th><th className="py-1 pr-3">Commission month</th>
                  <th className="py-1 pr-3">Paid to Waaiio</th><th className="py-1 pr-3">Sales (30 days)</th><th className="py-1 pr-3">Earned</th><th className="py-1">Linked</th>
                </tr></thead>
                <tbody>
                  {detail.shops.map(s => (
                    <tr key={s.link_id} className={s.active ? '' : 'text-gray-400'}>
                      <td className="py-1 pr-3">{s.name}</td>
                      <td className="py-1 pr-3">{s.plan ?? '—'}</td>
                      <td className="py-1 pr-3">{s.commission_month == null ? 'Not paid yet' : detail.country_setting ? `${s.commission_month} of ${detail.country_setting.term_months}` : String(s.commission_month)}</td>
                      <td className="py-1 pr-3">{amounts(s.paid_to_waaiio)}</td>
                      <td className="py-1 pr-3">{s.sales_30d.length ? s.sales_30d.map(x => `${x.count} · ${fmtCurrency(Number(x.amount), x.currency)}`).join(' · ') : '—'}</td>
                      <td className="py-1 pr-3">{amounts(s.earned)}</td>
                      <td className="py-1">{fmtDate(s.assigned_at)}{s.ended_at ? ` – ${fmtDate(s.ended_at)}` : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section>
          <h4 className="mb-2 font-semibold text-gray-900">Payouts</h4>
          {isFullAdmin && [...unpaid.entries()].map(([currency, total]) => (
            <button key={currency} type="button" disabled={busy} onClick={() => void onGenerate(currency)} className={`${primary} mb-2 mr-2`}>
              Create payout · {minor(total, currency)}
            </button>
          ))}
          {detail.payouts.length === 0 ? <p className="text-gray-500">No payouts yet.</p> : (
            <ul className="space-y-2">
              {detail.payouts.map(p => (
                <li key={p.id} className="rounded-xl border border-gray-200 p-3">
                  <div className="flex flex-wrap justify-between gap-2">
                    <span className="font-medium">{minor(p.net_amount_minor, p.currency)}</span>
                    <span>{PAYOUT_STATUS[p.status] ?? p.status}</span>
                  </div>
                  <div className="text-xs text-gray-500">
                    Created {fmtDate(p.created_at)}
                    {p.paid_at && ` · Paid ${fmtDate(p.paid_at)} · Transfer reference ${p.transfer_reference}`}
                  </div>
                  {isFullAdmin && p.status === 'approved' && (
                    <form className="mt-2 flex gap-2" onSubmit={e => { e.preventDefault(); void onMarkPaid(p, (refs[p.id] ?? '').trim()); }}>
                      <input className={input} aria-label="Transfer reference" placeholder="Transfer reference" value={refs[p.id] ?? ''}
                        onChange={e => setRefs(r => ({ ...r, [p.id]: e.target.value }))} maxLength={200} required />
                      <button type="submit" disabled={busy} className={primary}>Mark paid</button>
                    </form>
                  )}
                </li>
              ))}
            </ul>
          )}
          {isFullAdmin && detail.payouts.some(p => p.status === 'approved') && (
            <p className="mt-2 text-xs text-gray-500">Send the money to the agent first, then mark the payout paid with the transfer reference.</p>
          )}
        </section>

        <section>
          <h4 className="mb-2 font-semibold text-gray-900">Earnings record</h4>
          {detail.ledger.length === 0 ? <p className="text-gray-500">Nothing earned yet.</p> : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-xs">
                <thead className="text-left text-gray-500"><tr>
                  <th className="py-1 pr-3">Month</th><th className="py-1 pr-3">Shop</th><th className="py-1 pr-3">Plan</th>
                  <th className="py-1 pr-3">Commission month</th><th className="py-1 pr-3">Amount</th><th className="py-1">In a payout</th>
                </tr></thead>
                <tbody>
                  {detail.ledger.map(l => (
                    <tr key={l.id} className={l.reversed ? 'text-gray-400 line-through' : ''}>
                      <td className="py-1 pr-3">{l.paid_month.slice(0, 7)}</td>
                      <td className="py-1 pr-3">{shopName(l.business_id)}</td>
                      <td className="py-1 pr-3">{l.plan}</td>
                      <td className="py-1 pr-3">{l.clock_month}</td>
                      <td className="py-1 pr-3">{minor(l.amount_minor, l.currency)}</td>
                      <td className="py-1">{l.reversed ? 'Reversed (refunded)' : l.payout_id ? 'Yes' : 'No'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </DetailModal>
  );
}
