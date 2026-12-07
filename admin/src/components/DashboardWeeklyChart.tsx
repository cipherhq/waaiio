/**
 * The Dashboard's weekly bar charts (requirements r5: F44, F18, S9; CTO C4).
 *
 * Plain SVG, no chart library: lazily loaded recharts measured 106.07 kB gzip
 * for these two charts, over C4's 100 kB limit, so C4's fallback applies.
 * Draws one currency's revenue per week, or successful and failed payment
 * counts per week; never two currencies on one axis. Weeks with nothing are
 * drawn at 0. Revenue axis labels are money in the chart's currency
 * (`axisFormat`, built on fmtCurrency, e.g. "₦1.2M"); payment counts stay
 * plain numbers. The drawing is one image for screen readers, described by
 * the text summary Dashboard.tsx puts next to it (`describedBy`). Each bar
 * has a hover title.
 */
export type WeeklyChartProps = { label: string; describedBy?: string } & (
  | { kind: 'revenue'; points: Array<{ week: string; total: number }>; format: (amount: number) => string; axisFormat: (amount: number) => string }
  | { kind: 'payments'; points: Array<{ week: string; success: number; failed: number }> }
);

/** "3 Nov" for a week that starts on Monday 3 November (the week is a calendar date). */
export const weekLabel = (week: string) =>
  new Date(`${week}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

const compact = (v: number) => new Intl.NumberFormat('en-GB', { notation: 'compact', maximumFractionDigits: 1 }).format(v);

const W = 600, LEFT = 44, RIGHT = 6, TOP = 8, BOTTOM = 22;
const COLOURS = { revenue: '#6C2BD9', success: '#25D366', failed: '#DC2626' };

export default function DashboardWeeklyChart(props: WeeklyChartProps) {
  const H = props.kind === 'revenue' ? 240 : 200;
  const n = props.points.length;
  const series: Array<{ key: 'revenue' | 'success' | 'failed'; values: number[]; title: (i: number) => string }> = props.kind === 'revenue'
    ? [{ key: 'revenue', values: props.points.map(p => Math.max(0, p.total)), title: i => `Week of ${weekLabel(props.points[i].week)}: ${props.format(props.points[i].total)}` }]
    : [
      { key: 'success', values: props.points.map(p => p.success), title: i => `Week of ${weekLabel(props.points[i].week)}: ${props.points[i].success} successful` },
      { key: 'failed', values: props.points.map(p => p.failed), title: i => `Week of ${weekLabel(props.points[i].week)}: ${props.points[i].failed} failed` },
    ];
  const max = Math.max(0, ...series.flatMap(s => s.values));
  const top = max > 0 ? max : 1;
  const plotW = W - LEFT - RIGHT, plotH = H - TOP - BOTTOM;
  const slot = n > 0 ? plotW / n : plotW;
  const barW = Math.max(1, (slot * 0.7) / series.length);
  const y = (v: number) => TOP + plotH - (v / top) * plotH;
  const axis = props.kind === 'revenue' ? props.axisFormat : compact;
  const labelled = n > 0 ? [...new Set([0, Math.floor((n - 1) / 2), n - 1])] : [];
  return (
    <svg role="img" aria-label={props.label} aria-describedby={props.describedBy} viewBox={`0 0 ${W} ${H}`} className="h-auto w-full text-gray-500 dark:text-gray-400" data-testid={`weekly-chart-${props.kind}`}>
      {[0, 0.5, 1].map(f => (
        <g key={f}>
          <line x1={LEFT} x2={W - RIGHT} y1={y(top * f)} y2={y(top * f)} stroke="currentColor" strokeOpacity={0.2} strokeDasharray={f === 0 ? undefined : '3 3'} />
          <text x={LEFT - 6} y={y(top * f) + 4} textAnchor="end" fontSize={11} fill="currentColor">{max > 0 ? axis(top * f) : f === 0 ? axis(0) : ''}</text>
        </g>
      ))}
      {series.map((s, si) => s.values.map((v, i) => {
        const h = Math.max(0, (v / top) * plotH);
        return (
          <rect key={`${s.key}-${i}`} data-series={s.key} data-value={v}
            x={LEFT + i * slot + slot * 0.15 + si * barW} y={TOP + plotH - h} width={barW} height={h} rx={2} fill={COLOURS[s.key]}>
            <title>{s.title(i)}</title>
          </rect>
        );
      }))}
      {labelled.map(i => (
        <text key={i} x={LEFT + i * slot + slot / 2} y={H - 6} textAnchor="middle" fontSize={11} fill="currentColor">{weekLabel(props.points[i].week)}</text>
      ))}
    </svg>
  );
}
