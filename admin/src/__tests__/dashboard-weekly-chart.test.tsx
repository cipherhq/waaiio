/**
 * The Dashboard's weekly SVG bar charts (requirements r5: F44, F18, S9; C4
 * fallback to plain SVG). One bar per week for one currency's revenue;
 * successful and failed bars side by side for payments; weeks with nothing at
 * 0; bars scaled to the highest week; revenue axis labels in money, payment
 * axis labels as plain numbers; the drawing is one image described by the
 * page's text summary; each bar has a hover title.
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import DashboardWeeklyChart, { weekLabel } from '../components/DashboardWeeklyChart';

afterEach(cleanup);

const WEEKS = ['2026-11-16', '2026-11-23', '2026-11-30'];
const rects = (c: HTMLElement, series: string) => [...c.querySelectorAll(`rect[data-series="${series}"]`)] as SVGRectElement[];

describe('DashboardWeeklyChart', () => {
  it('revenue: one bar per week, empty weeks at 0 height, the highest week full height; one image described by the summary', () => {
    const { container } = render(
      <DashboardWeeklyChart kind="revenue" label="Revenue" describedBy="rev-summary" points={[{ week: WEEKS[0], total: 0 }, { week: WEEKS[1], total: 50 }, { week: WEEKS[2], total: 100 }]} format={v => `₦${v}`} axisFormat={v => `axis₦${v}`} />,
    );
    const svg = container.querySelector('svg')!;
    expect(svg.getAttribute('role')).toBe('img');
    expect(svg.getAttribute('aria-label')).toBe('Revenue');
    expect(svg.getAttribute('aria-describedby')).toBe('rev-summary');
    expect(svg.getAttribute('aria-hidden')).toBeNull();
    const bars = rects(container, 'revenue');
    expect(bars).toHaveLength(3);
    const heights = bars.map(b => Number(b.getAttribute('height')));
    expect(heights[0]).toBe(0);
    expect(heights[1] * 2).toBeCloseTo(heights[2]);
    expect(bars.map(b => b.querySelector('title')!.textContent)).toEqual(['Week of 16 Nov: ₦0', 'Week of 23 Nov: ₦50', 'Week of 30 Nov: ₦100']);
    expect(svg.textContent).toContain('16 Nov');
    expect(svg.textContent).toContain('30 Nov');
    expect(container.querySelectorAll('rect[data-series="success"], rect[data-series="failed"]')).toHaveLength(0);
  });

  it('payments: successful and failed bars per week, side by side', () => {
    const { container } = render(
      <DashboardWeeklyChart kind="payments" label="Payments" points={WEEKS.map((week, i) => ({ week, success: 3 + i, failed: i }))} />,
    );
    expect(rects(container, 'success').map(b => Number(b.getAttribute('data-value')))).toEqual([3, 4, 5]);
    expect(rects(container, 'failed').map(b => Number(b.getAttribute('data-value')))).toEqual([0, 1, 2]);
    const [s0, f0] = [rects(container, 'success')[0], rects(container, 'failed')[0]];
    expect(Number(f0.getAttribute('x'))).toBeGreaterThan(Number(s0.getAttribute('x')));
    expect(rects(container, 'failed')[0].querySelector('title')!.textContent).toBe('Week of 16 Nov: 0 failed');
  });

  it('all zero or no weeks: no bar height, no NaN', () => {
    const { container } = render(<DashboardWeeklyChart kind="payments" label="Payments" points={WEEKS.map(week => ({ week, success: 0, failed: 0 }))} />);
    expect(rects(container, 'success').every(b => b.getAttribute('height') === '0')).toBe(true);
    expect(container.innerHTML).not.toContain('NaN');
    cleanup();
    const empty = render(<DashboardWeeklyChart kind="revenue" label="Revenue" points={[]} format={String} axisFormat={String} />);
    expect(empty.container.querySelectorAll('rect')).toHaveLength(0);
    expect(empty.container.innerHTML).not.toContain('NaN');
  });

  it('axis labels: revenue goes through its money formatter; payments stay plain numbers', () => {
    const { container } = render(
      <DashboardWeeklyChart kind="revenue" label="Revenue" points={[{ week: WEEKS[0], total: 1200000 }]} format={String} axisFormat={v => `₦${v}`} />,
    );
    const labels = () => [...container.querySelectorAll('svg > g > text')].map(t => t.textContent);
    expect(labels()).toEqual(['₦0', '₦600000', '₦1200000']);
    cleanup();
    const pay = render(<DashboardWeeklyChart kind="payments" label="Payments" points={[{ week: WEEKS[0], success: 2400, failed: 0 }]} />);
    expect([...pay.container.querySelectorAll('svg > g > text')].map(t => t.textContent)).toEqual(['0', '1.2K', '2.4K']);
  });

  it('week labels are calendar dates, not shifted by the viewer\'s zone', () => {
    expect(weekLabel('2026-11-30')).toBe('30 Nov');
  });
});
