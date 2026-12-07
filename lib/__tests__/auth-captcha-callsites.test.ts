/**
 * #1175 S1 / S5 catalog: every place that signs in with a password, signs up,
 * asks for a password reset or requests a WhatsApp sign-in code is listed
 * here with how it is protected once route mode is on, and the code is
 * checked for that protection. A new call site fails this test until it is
 * classified, so none is left to break when Supabase's own check is switched
 * on (§3.1 step 7). Behaviour is proven by the handler and rendered tests
 * named in each entry.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';

const ROOT = process.cwd();
const CALL = /signInWithPassword\(|\.signUp\(|resetPasswordForEmail\(|['"`]\/api\/auth\/otp\/send['"`]/;

type Entry = { how: string; marker: RegExp; tests: string };
const CATALOG: Record<string, Entry> = {
  'lib/auth/password-signin.ts': {
    how: 'the shared helper itself: bot pass verified by Waaiio, pause, single-purpose secret-key client',
    marker: /verifyTurnstileToken\(input\.checkToken, \{ secret: env\.turnstileSecret \}\)/,
    tests: 'signin-route-pause',
  },
  'app/(auth)/login/page.tsx': {
    how: 'route mode: email sign-in through /api/auth/sign-in; code request with a pass; direct sign-in only before route mode',
    marker: /if \(routeMode\) \{\s*await handleRouteLogin\(\);/,
    tests: 'signin-captcha-ui, signin-other-pages-ui',
  },
  'admin/src/pages/Login.tsx': {
    how: 'route mode: admin sign-in through the main-site route; direct sign-in only before route mode',
    marker: /if \(!routeMode\) return supabase\.auth\.signInWithPassword/,
    tests: 'admin login-captcha-ui',
  },
  'app/get-started/OnboardingWizard.tsx': {
    // Its handleSendOtp (WhatsApp-code request) is not rendered anywhere
    // (StepAuth has no phone form), so it sends no pass; if it is ever wired
    // up it must take a pass like the login phone tab.
    how: 'route mode: existing-account check and staging sign-in through the route; sign-up with its own pass',
    marker: /captchaToken: secondPasses\[0\]/,
    tests: 'signup-captcha-two-calls',
  },
  'app/(auth)/forgot-password/page.tsx': {
    how: 'route mode: reset request sends its pass as captchaToken',
    marker: /captchaToken \? \{ captchaToken \} : \{\}/,
    tests: 'signin-other-pages-ui',
  },
  'components/dashboard/ReAuthModal.tsx': {
    how: 'route mode: re-check through the route in mode "recheck" (no new session); direct only before route mode',
    marker: /mode: 'recheck'/,
    tests: 'reauth-aal-keep, signin-route-pause (recheck)',
  },
  'app/api/payouts/setup/route.ts': {
    how: 'route mode: recheckPassword (helper, no session kept); throwaway check only before route mode',
    marker: /const rechecked = await recheckPassword\(/,
    tests: 'payout-reauth-captcha',
  },
  'app/api/payouts/disconnect/route.ts': {
    how: 'route mode: recheckPassword (helper, no session kept); throwaway check only before route mode',
    marker: /const rechecked = await recheckPassword\(/,
    tests: 'payout-reauth-captcha',
  },
  'app/api/account/password/route.ts': {
    how: 'route mode: recheckPassword for the current password; throwaway check only before route mode',
    marker: /await recheckPassword\(\{/,
    tests: 'payout-reauth-captcha',
  },
  'lib/security/verify-password.ts': {
    how: 'route mode: recheckPassword (helper, no session kept) for the email change and bank-transfer account routes; throwaway check only before route mode',
    marker: /const rechecked = await recheckPassword\(/,
    tests: 'account-security-routes, bank-accounts-route, bank-account-password-ui',
  },
  'app/api/auth/otp/verify/route.ts': {
    how: 'route mode: one-time sign-in, no password (C1 A); temporary password only before route mode',
    marker: /if \(signinRouteReady\(\)\) \{[\s\S]*oneTimeSignIn\(/,
    tests: 'otp-verify-captcha',
  },
  'components/dashboard/BankChangeConfirmModal.tsx': {
    how: 'route mode: the bank-account WhatsApp-code request and the password alternative each send a pass',
    marker: /routeMode \? passes\.take\(\) : \[\]/,
    tests: 'bank-account-password-ui',
  },
  'app/dashboard/claim-credit/page.tsx': {
    how: 'route mode: code request sends a pass; the current-password check sends its own pass',
    marker: /codeCheck\.take\(\)[\s\S]*passwordCheck\.take\(\)/,
    tests: 'signin-other-pages-ui, claim-credit-ui',
  },
  'app/api/trial-credit/claim/route.ts': {
    how: 'route mode: recheckPassword for the current password; throwaway check only before route mode',
    marker: /await recheckPassword\(\{/,
    tests: 'trial-credit-claim',
  },
  'app/dashboard/settings/tabs/AccountTab.tsx': {
    how: 'route mode: code request and current-password change send a pass',
    marker: /pwPasses\.take\(\)/,
    tests: 'account-tab-password-change',
  },
  // Path list only, no call.
  'lib/security/firewall-exclusions.ts': { how: 'firewall path list', marker: /\/api\/auth\/otp\/send/, tests: 'firewall-exclusions-list' },
  'lib/auth/two-step-gate.ts': { how: 'two-step exempt path list (S9)', marker: /'\/api\/auth\/otp\/send': /, tests: 'merchant-aal-gates' },
};

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === '__tests__' || name.startsWith('.')) return [];
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return walk(full);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

const files = ['app', 'lib', 'components', join('admin', 'src'), join('supabase', 'functions')]
  .flatMap((d) => walk(join(ROOT, d)))
  .map((f) => relative(ROOT, f).split(sep).join('/'))
  .filter((f) => CALL.test(readFileSync(join(ROOT, f), 'utf8')));

describe('sign-in call-site catalog (#1175 S1)', () => {
  it('finds the call sites (sanity)', () => {
    expect(files.length).toBeGreaterThanOrEqual(12);
  });

  it('every call site is classified', () => {
    expect(files.filter((f) => !CATALOG[f])).toEqual([]);
  });

  it.each(Object.entries(CATALOG))('%s is protected as described', (file, entry) => {
    expect(files).toContain(file);
    expect(readFileSync(join(ROOT, file), 'utf8')).toMatch(entry.marker);
  });

  it('the code-request route verifies a sign-in pass in route mode', () => {
    expect(readFileSync(join(ROOT, 'app/api/auth/otp/send/route.ts'), 'utf8')).toMatch(/checkSigninBotPass\(body\.captchaToken\)/);
  });

  it('the activation route verifies a sign-in pass in route mode', () => {
    expect(readFileSync(join(ROOT, 'app/api/onboarding/activate-admin-invite/route.ts'), 'utf8')).toMatch(/checkSigninBotPass\(body\.captchaToken\)/);
  });
});
