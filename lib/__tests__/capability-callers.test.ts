/**
 * Source-path verification tests for capability configuration callers.
 *
 * Verifies that AccountTab, Capabilities page, and WhatsApp page:
 * - Use selectedCapabilities (not effective capabilities)
 * - Handle errors without stuck saving state
 * - Roll back on failure
 * - Don't provision paused capabilities as new
 *
 * These are static analysis/import tests — they read the source and verify patterns.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

function readSource(path: string): string {
  return readFileSync(resolve(path), 'utf-8');
}

describe('AccountTab: post-upgrade capability save', () => {
  const src = readSource('app/dashboard/settings/tabs/AccountTab.tsx');

  it('uses selectedCapabilities (not effective capabilities)', () => {
    // Must reference business.selectedCapabilities for the base set
    expect(src).toContain('business.selectedCapabilities');
    // Must NOT use the useCapabilities() hook result directly for the API call
    expect(src).not.toMatch(/const allEnabled = \[\.\.\.new Set\(\[\.\.\.capabilities,/);
  });

  it('wraps fetch in try/catch', () => {
    // The capability save block should have try/catch
    expect(src).toContain('} catch {');
    expect(src).toContain('Network error saving capabilities');
  });

  it('clears capSaving in finally', () => {
    expect(src).toContain('} finally {');
    expect(src).toContain('setCapSaving(false)');
  });

  it('does not use alert() for capability save errors', () => {
    // Should not have alert() in the capability modal save handler
    // Check that setUpgradeError is used instead
    expect(src).toContain('setUpgradeError(');
    // The old alert pattern should be gone
    expect(src).not.toMatch(/alert\(data\.reason === 'capabilities_denied'/);
  });

  it('handles configuration_conflict error', () => {
    expect(src).toContain('configuration_conflict');
    expect(src).toContain('Configuration changed elsewhere');
  });
});

describe('Capabilities page: save and rollback', () => {
  const src = readSource('app/dashboard/capabilities/page.tsx');

  it('Save button calls handleSave directly', () => {
    expect(src).toContain('onClick={handleSave}');
    expect(src).toContain('async function handleSave');
  });

  it('failed save rolls back to server state (not local draft)', () => {
    const handleSaveFn = src.slice(src.indexOf('async function handleSave'), src.indexOf('async function handleSave') + 2000);
    expect(handleSaveFn).toContain('setEnabled([...serverSelected])');
    expect(handleSaveFn).toContain('setOrderedCaps([...serverOrder])');
  });

  it('wraps fetch in try/catch with finally', () => {
    expect(src).toContain('} catch {');
    expect(src).toMatch(/} finally \{[\s\S]*?setSaving\(false\)/);
  });

  it('detects newly enabled against serverSelected', () => {
    expect(src).toContain('new Set(serverSelected)');
    expect(src).toContain('newlyEnabled');
  });

  it('paused selected capability is NOT newly activated', () => {
    expect(src).toContain('previousSelected.has(cap)');
  });

  it('handles configuration_conflict with refresh guidance', () => {
    expect(src).toContain('configuration_conflict');
    expect(src).toContain('refresh the page');
  });

  it('reorder is local-only (no network request in handleDrop)', () => {
    const handleDropSection = src.slice(src.indexOf('const handleDrop'), src.indexOf('const handleDragEnd'));
    expect(handleDropSection).not.toContain('fetch(');
    expect(handleDropSection).toContain('setOrderedCaps(newOrder)');
  });

  it('no savingOrder state (ordering is local-only until Save)', () => {
    expect(src).not.toContain('savingOrder');
  });

  it('Save uses current local orderedCaps in API payload', () => {
    const saveSection = src.slice(src.indexOf('async function handleSave'));
    expect(saveSection).toContain('order: orderedCaps');
  });
});

describe('WhatsApp page: metadata caller rollback', () => {
  const page = readSource('app/dashboard/whatsapp/page.tsx');
  const src = readSource('components/dashboard/BotMenuOrder.tsx');
  const moveSection = src.slice(src.indexOf('async function moveItem'), src.indexOf('async function saveLabel'));
  const labelSection = src.slice(src.indexOf('async function saveLabel'), src.indexOf('function clearDrag'));

  it('uses the dedicated menu-order editor scoped to the current business', () => {
    expect(page).toContain('<BotMenuOrder key={business.id} businessId={business.id} />');
  });

  it('copies previous items before optimistic mutation', () => {
    expect(moveSection).toContain('const items = [...menu.items]');
    expect(moveSection.indexOf('const items = [...menu.items]')).toBeLessThan(moveSection.indexOf('items.splice'));
  });

  it('restores the original menu on failure', () => {
    expect(moveSection).toContain('} catch {\n      if (signal?.aborted) return;\n      setMenu(menu);');
  });

  it('clears saving state in finally', () => {
    expect(moveSection).toMatch(/} finally \{[\s\S]*?pending.current = false;[\s\S]*?setBusy\(false\)/);
  });

  it('shows error and requires reload on failure', () => {
    expect(moveSection).toContain('setError(');
    expect(moveSection).toContain('setNeedsReload(true)');
  });

  it('handles network exceptions in label save', () => {
    expect(labelSection).toContain('} catch {');
    expect(labelSection).toContain('setNeedsReload(true)');
    expect(labelSection).toMatch(/} finally \{[\s\S]*?pending.current = false;[\s\S]*?setBusy\(false\)/);
  });
});
