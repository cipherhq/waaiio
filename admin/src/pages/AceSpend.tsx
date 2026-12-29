import { useEffect, useState } from 'react';
import { adminDb } from '@/lib/supabase';
import { SummaryCard } from '@/components/SummaryCard';
import { Sparkles } from 'lucide-react';

/**
 * #1641 F32: Ace spend. Reads the Ace usage log (M714; admin-only RLS, aal2)
 * and the per-model prices saved in the Ace drafts setting. Shows tries,
 * successes and an estimated spend per skill for one month. No merchant text
 * is stored or shown: only counts and token totals.
 */
interface LogRow { skill: string; model: string; outcome: string; input_tokens: number | null; output_tokens: number | null }
interface Price { input: number; output: number }
interface SkillTotals { skill: string; tries: number; ok: number; failed: number; input: number; output: number; spend: number | null }

const SKILL_LABEL: Record<string, string> = {
  custom_flow: 'Custom flow', broadcast_message: 'Broadcast message', setup_chat: 'Setup chat', photo_reader: 'Photo reader',
};
const PAGE = 1000;

export function aceTotals(rows: LogRow[], prices: Record<string, Price>): SkillTotals[] {
  const by = new Map<string, SkillTotals>();
  for (const row of rows) {
    const t = by.get(row.skill) ?? { skill: row.skill, tries: 0, ok: 0, failed: 0, input: 0, output: 0, spend: 0 };
    t.tries += 1;
    if (row.outcome === 'ok') t.ok += 1;
    else if (row.outcome !== 'pending') t.failed += 1;
    const input = row.input_tokens ?? 0, output = row.output_tokens ?? 0;
    t.input += input; t.output += output;
    const price = prices[row.model];
    t.spend = t.spend === null || !price ? null : t.spend + (input * price.input + output * price.output) / 1_000_000;
    by.set(row.skill, t);
  }
  return [...by.values()].sort((a, b) => b.tries - a.tries);
}

export default function AceSpend() {
  const [monthKey, setMonthKey] = useState(new Date().toISOString().slice(0, 7));
  const [totals, setTotals] = useState<SkillTotals[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    async function load() {
      setLoading(true); setError('');
      try {
        const rows: LogRow[] = [];
        for (let from = 0; ; from += PAGE) {
          const { data, error: readError } = await adminDb.from('ace_draft_log')
            .select('skill, model, outcome, input_tokens, output_tokens')
            .eq('month_key', monthKey).order('created_at', { ascending: true }).range(from, from + PAGE - 1);
          if (readError) throw readError;
          rows.push(...((data ?? []) as LogRow[]));
          if (!data || data.length < PAGE) break;
        }
        const { data: setting } = await adminDb.from('platform_settings').select('value').eq('key', 'ace_drafts').maybeSingle();
        const prices = ((setting?.value as { prices?: Record<string, Price> } | null)?.prices) ?? {};
        if (live) setTotals(aceTotals(rows, prices));
      } catch {
        if (live) { setTotals([]); setError('Could not load Ace spend.'); }
      } finally {
        if (live) setLoading(false);
      }
    }
    void load();
    return () => { live = false; };
  }, [monthKey]);

  const tries = totals.reduce((s, t) => s + t.tries, 0);
  const ok = totals.reduce((s, t) => s + t.ok, 0);
  const spendKnown = totals.every(t => t.spend !== null);
  const spend = totals.reduce((s, t) => s + (t.spend ?? 0), 0);

  return <div>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-bold text-gray-900">Ace spend</h1>
      <input type="month" aria-label="Month" value={monthKey} onChange={e => setMonthKey(e.target.value)} className="rounded-lg border border-gray-300 px-3 py-2 text-sm" />
    </div>
    <div className="mt-6 grid gap-4 sm:grid-cols-3">
      <SummaryCard label="Tries" value={String(tries)} icon={Sparkles} />
      <SummaryCard label="Successful" value={String(ok)} icon={Sparkles} />
      <SummaryCard label="Estimated spend (USD)" value={spendKnown ? spend.toFixed(2) : '—'} icon={Sparkles} />
    </div>
    {!spendKnown && <p className="mt-2 text-xs text-gray-500">Set the price per million tokens in Platform Settings to see spend.</p>}
    {error && <p role="alert" className="mt-4 text-sm text-red-700">{error}</p>}
    <div className="mt-6 overflow-x-auto rounded-xl border border-gray-200 bg-white">
      <table className="w-full text-sm">
        <thead className="bg-gray-50 text-left text-xs uppercase text-gray-500">
          <tr><th className="px-4 py-3">Skill</th><th className="px-4 py-3">Tries</th><th className="px-4 py-3">Successful</th><th className="px-4 py-3">Given back</th><th className="px-4 py-3">Input tokens</th><th className="px-4 py-3">Output tokens</th><th className="px-4 py-3">Spend (USD)</th></tr>
        </thead>
        <tbody>
          {loading ? <tr><td colSpan={7} className="px-4 py-6 text-center text-gray-400">Loading…</td></tr>
            : totals.length === 0 ? <tr><td colSpan={7} className="px-4 py-6 text-center text-gray-400">No Ace use this month</td></tr>
            : totals.map(t => <tr key={t.skill} className="border-t border-gray-100">
              <td className="px-4 py-3 font-medium text-gray-900">{SKILL_LABEL[t.skill] ?? t.skill}</td>
              <td className="px-4 py-3">{t.tries}</td><td className="px-4 py-3">{t.ok}</td><td className="px-4 py-3">{t.failed}</td>
              <td className="px-4 py-3">{t.input.toLocaleString()}</td><td className="px-4 py-3">{t.output.toLocaleString()}</td>
              <td className="px-4 py-3">{t.spend === null ? '—' : t.spend.toFixed(4)}</td>
            </tr>)}
        </tbody>
      </table>
    </div>
  </div>;
}
