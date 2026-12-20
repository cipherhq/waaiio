// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => ({ id: 'test-business' }),
}));

import { FloatingHelp } from '@/components/dashboard/FloatingHelp';
import { Copilot } from '@/components/dashboard/Copilot';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Dashboard support controls', () => {
  it('opens Help with keyboard focus and returns focus on Escape', () => {
    render(<FloatingHelp />);
    const launcher = screen.getByRole('button', { name: 'Help' });
    fireEvent.click(launcher);
    expect(launcher.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('dialog', { name: 'Page help' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close help' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(launcher);
  });

  it('tracks the visible viewport when the keyboard opens and restores launcher focus', () => {
    const viewport = Object.assign(new EventTarget(), { height: 640, offsetTop: 0 });
    vi.stubGlobal('visualViewport', viewport);
    render(<Copilot />);
    const launcher = screen.getByRole('button', { name: 'Ask Ace AI' });
    fireEvent.click(launcher);
    const panel = screen.getByRole('dialog', { name: 'Ace AI' });
    expect(panel.style.getPropertyValue('--ace-viewport-height')).toBe('640px');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close Ace AI' }));
    act(() => {
      viewport.height = 300;
      viewport.offsetTop = 12;
      viewport.dispatchEvent(new Event('resize'));
    });
    expect(panel.style.getPropertyValue('--ace-viewport-height')).toBe('300px');
    expect(panel.style.getPropertyValue('--ace-viewport-top')).toBe('12px');
    expect(screen.getByRole('textbox', { name: 'Ask about your business' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send question' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close Ace AI' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(launcher);
  });
});
