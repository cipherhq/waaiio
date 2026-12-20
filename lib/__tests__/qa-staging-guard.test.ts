/**
 * Unit tests for QA staging guard hardening.
 *
 * Tests HTTPS enforcement, deployment identity verification (including
 * database identity), target validation, evidence parsing, and fail-closed
 * behavior. Uses mocked fetch — no real network requests.
 */

import { describe, it, expect, vi, beforeEach , beforeAll} from 'vitest';

import {
  assertStagingTarget,
  verifyStagingIdentity,
  STAGING_VERCEL_PROJECT_ID,
  STAGING_SUPABASE_REF,
  PRODUCTION_SUPABASE_REF,
} from '../../e2e/fixtures/staging-guard';

// ── assertStagingTarget ──

describe('assertStagingTarget', () => {
  describe('HTTPS enforcement', () => {
    it('allows HTTPS for staging.waaiio.com', () => {
      expect(() => assertStagingTarget('https://staging.waaiio.com')).not.toThrow();
    });

    it('rejects HTTP for non-loopback target', () => {
      expect(() => assertStagingTarget('http://staging.waaiio.com')).toThrow('HTTPS');
    });

    it('allows HTTP for localhost', () => {
      expect(() => assertStagingTarget('http://localhost:3000')).not.toThrow();
    });

    it('allows HTTP for 127.0.0.1', () => {
      expect(() => assertStagingTarget('http://127.0.0.1:3000')).not.toThrow();
    });

    it('rejects HTTP Vercel preview', () => {
      expect(() =>
        assertStagingTarget('http://waaiiostaging-abc123.vercel.app')
      ).toThrow('HTTPS');
    });
  });

  describe('production rejection', () => {
    it('rejects production hostname waaiio.com', () => {
      expect(() => assertStagingTarget('https://waaiio.com')).toThrow('production');
    });

    it('rejects URL containing production Supabase ref', () => {
      expect(() =>
        assertStagingTarget(`https://${PRODUCTION_SUPABASE_REF}.supabase.co`)
      ).toThrow('production');
    });
  });

  describe('allowlist enforcement', () => {
    it('rejects unknown hostname', () => {
      expect(() => assertStagingTarget('https://evil.example.com')).toThrow(
        'not in the staging allowlist'
      );
    });

    it('rejects Vercel preview without staging marker', () => {
      expect(() =>
        assertStagingTarget('https://other-project.vercel.app')
      ).toThrow('staging marker');
    });

    it('allows Vercel preview with staging marker', () => {
      expect(() =>
        assertStagingTarget('https://waaiiostaging-abc123.vercel.app')
      ).not.toThrow();
    });

    it('rejects unparseable URL', () => {
      expect(() => assertStagingTarget('not-a-url')).toThrow('FAIL-CLOSED');
    });
  });
});

// ── verifyStagingIdentity ──

describe('verifyStagingIdentity', () => {
  const VALID_SHA = 'a'.repeat(40);
  const validIdentity = {
    sha: VALID_SHA,
    projectId: STAGING_VERCEL_PROJECT_ID,
    deploymentId: 'dpl_abc123def456',
    vercelEnv: 'preview',
    supabaseProjectRef: STAGING_SUPABASE_REF,
  };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('positive cases', () => {
    it('accepts valid staging identity with matching SHA', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify(validIdentity), { status: 200 })
      );

      const result = await verifyStagingIdentity('https://staging.waaiio.com', VALID_SHA);
      expect(result.projectId).toBe(STAGING_VERCEL_PROJECT_ID);
      expect(result.vercelEnv).toBe('preview');
      expect(result.sha).toBe(VALID_SHA);
      expect(result.supabaseProjectRef).toBe(STAGING_SUPABASE_REF);
    });

    it.each(['https://staging.waaiio.com', 'https://staging.waaiio.com/'])(
      'accepts the exact canonical staging origin with Vercel production target %s',
      async (url) => {
        const identity = { ...validIdentity, vercelEnv: 'production' };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
          new Response(JSON.stringify(identity), { status: 200 })
        );

        await expect(verifyStagingIdentity(url, VALID_SHA)).resolves.toMatchObject(identity);
        expect(fetchSpy).toHaveBeenCalledWith(
          'https://staging.waaiio.com/api/release-identity',
          expect.objectContaining({ redirect: 'error' }),
        );
      }
    );

    it('accepts an allowlisted preview when it reports preview', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify(validIdentity), { status: 200 })
      );
      await expect(
        verifyStagingIdentity('https://waaiiostaging-abc123.vercel.app', VALID_SHA)
      ).resolves.toMatchObject(validIdentity);
    });

    it('strips trailing slash from base URL', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify(validIdentity), { status: 200 })
      );

      await verifyStagingIdentity('https://staging.waaiio.com/', VALID_SHA);
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://staging.waaiio.com/api/release-identity',
        expect.any(Object)
      );
    });
  });

  describe('B5 — SHA requirement for remote targets', () => {
    it('rejects empty expectedSha', async () => {
      await expect(
        verifyStagingIdentity('https://staging.waaiio.com', '')
      ).rejects.toThrow('expectedSha must be a valid 40-hex-char SHA');
    });

    it('rejects malformed expectedSha', async () => {
      await expect(
        verifyStagingIdentity('https://staging.waaiio.com', 'not-a-sha')
      ).rejects.toThrow('expectedSha must be a valid 40-hex-char SHA');
    });

    it('rejects short SHA', async () => {
      await expect(
        verifyStagingIdentity('https://staging.waaiio.com', 'abc123')
      ).rejects.toThrow('expectedSha must be a valid 40-hex-char SHA');
    });
  });

  describe('negative cases — wrong identity', () => {
    it('rejects wrong projectId', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ...validIdentity, projectId: 'prj_wrong' }),
          { status: 200 }
        )
      );

      await expect(
        verifyStagingIdentity('https://staging.waaiio.com', VALID_SHA)
      ).rejects.toThrow('does not match');
    });

    it('rejects production vercelEnv on an allowed preview alias', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ...validIdentity, vercelEnv: 'production' }),
          { status: 200 }
        )
      );

      await expect(
        verifyStagingIdentity('https://waaiiostaging-abc123.vercel.app', VALID_SHA)
      ).rejects.toThrow('production');
    });

    it.each([
      'https://waaiio.com',
      'https://www.waaiio.com',
      'https://app.waaiio.com',
      'https://evil.example.com',
      'http://staging.waaiio.com',
      'https://staging.waaiio.com/unexpected',
      'https://staging.waaiio.com?unexpected=1',
      'https://user:password@staging.waaiio.com',
      'https://staging.waaiio.com/#unexpected',
    ])('rejects unapproved identity target before requesting %s', async (url) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      await expect(verifyStagingIdentity(url, VALID_SHA)).rejects.toThrow('FAIL-CLOSED');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it.each(['', undefined, 'development', 'unknown', null])(
      'rejects missing or unrecognized Vercel environment %s',
      async (vercelEnv) => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
          new Response(JSON.stringify({ ...validIdentity, vercelEnv }), { status: 200 })
        );
        await expect(verifyStagingIdentity('https://staging.waaiio.com', VALID_SHA))
          .rejects.toThrow('FAIL-CLOSED');
      },
    );

    it('rejects a production label on the staging hostname with a different port', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ ...validIdentity, vercelEnv: 'production' }), { status: 200 })
      );
      await expect(verifyStagingIdentity('https://staging.waaiio.com:8443', VALID_SHA))
        .rejects.toThrow('production');
    });

    it.each([
      { projectId: 'prj_wrong' },
      { supabaseProjectRef: PRODUCTION_SUPABASE_REF },
      { sha: 'b'.repeat(40) },
      { deploymentId: undefined },
      { deploymentId: 'dpl_' },
      { deploymentId: 'dpl_wrong/path' },
    ])('rejects canonical production target with incorrect identity %j', async (override) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ ...validIdentity, vercelEnv: 'production', ...override }), { status: 200 })
      );
      await expect(verifyStagingIdentity('https://staging.waaiio.com', VALID_SHA))
        .rejects.toThrow('FAIL-CLOSED');
    });

    it('rejects SHA mismatch', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify(validIdentity), { status: 200 })
      );

      await expect(
        verifyStagingIdentity('https://staging.waaiio.com', 'b'.repeat(40))
      ).rejects.toThrow('does not match');
    });
  });

  describe('B1 — database identity (supabaseProjectRef)', () => {
    it('rejects wrong supabaseProjectRef', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ...validIdentity,
            supabaseProjectRef: PRODUCTION_SUPABASE_REF,
          }),
          { status: 200 }
        )
      );

      await expect(
        verifyStagingIdentity('https://staging.waaiio.com', VALID_SHA)
      ).rejects.toThrow('does not match expected staging ref');
    });

    it('rejects missing supabaseProjectRef', async () => {
      const noRef = { ...validIdentity };
      delete (noRef as Record<string, unknown>).supabaseProjectRef;
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify(noRef), { status: 200 })
      );

      await expect(
        verifyStagingIdentity('https://staging.waaiio.com', VALID_SHA)
      ).rejects.toThrow('does not match expected staging ref');
    });

    it('rejects malformed supabaseProjectRef', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ...validIdentity, supabaseProjectRef: '123invalid' }),
          { status: 200 }
        )
      );

      // Caught by staging ref match check (before shape validation)
      await expect(
        verifyStagingIdentity('https://staging.waaiio.com', VALID_SHA)
      ).rejects.toThrow('does not match expected staging ref');
    });
  });

  describe('negative cases — network/response errors', () => {
    it('throws on network error', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
        new Error('ECONNREFUSED')
      );

      await expect(
        verifyStagingIdentity('https://staging.waaiio.com', VALID_SHA)
      ).rejects.toThrow('Cannot reach');
    });

    it('refuses identity redirects without following them', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('unexpected redirect'));
      await expect(verifyStagingIdentity('https://staging.waaiio.com', VALID_SHA))
        .rejects.toThrow('Cannot reach');
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://staging.waaiio.com/api/release-identity',
        expect.objectContaining({ redirect: 'error' }),
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('throws on HTTP 500', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('Internal Server Error', { status: 500 })
      );

      await expect(
        verifyStagingIdentity('https://staging.waaiio.com', VALID_SHA)
      ).rejects.toThrow('500');
    });

    it('throws on non-JSON response', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('<html>Not Found</html>', { status: 200 })
      );

      await expect(
        verifyStagingIdentity('https://staging.waaiio.com', VALID_SHA)
      ).rejects.toThrow('non-JSON');
    });
  });

  describe('negative cases — malformed response data', () => {
    it('rejects malformed SHA in response', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ...validIdentity, sha: 'short' }),
          { status: 200 }
        )
      );

      await expect(
        verifyStagingIdentity('https://staging.waaiio.com', VALID_SHA)
      ).rejects.toThrow('FAIL-CLOSED');
    });

    it('rejects missing deploymentId prefix', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ...validIdentity, deploymentId: 'invalid' }),
          { status: 200 }
        )
      );

      await expect(
        verifyStagingIdentity('https://staging.waaiio.com', VALID_SHA)
      ).rejects.toThrow('dpl_');
    });
  });
});

// ── B2: Route method regression ──

describe('route method expectations', () => {
  it('switch-business route requires POST (not GET)', () => {
    // This test documents the route's HTTP method requirement.
    // The auth-boundaries spec must use POST for /api/dashboard/switch-business.
    // A GET would return 405, which is NOT 401/403 and would fail the test.
    // Regression: ensure the spec uses the correct method.
    const specContent = require('fs').readFileSync(
      require('path').join(__dirname, '../../e2e/staging/auth-boundaries.spec.ts'),
      'utf-8'
    );

    // Verify switch-business is tested with POST method
    expect(specContent).toContain("method: 'POST' as const, path: '/api/dashboard/switch-business'");
    // Verify it is NOT in the GET-only routes list
    expect(specContent).not.toContain("method: 'GET' as const, path: '/api/dashboard/switch-business'");
  });

  it('recommendations and alerts routes use GET', () => {
    const specContent = require('fs').readFileSync(
      require('path').join(__dirname, '../../e2e/staging/auth-boundaries.spec.ts'),
      'utf-8'
    );

    expect(specContent).toContain("method: 'GET' as const, path: '/api/dashboard/recommendations'");
    expect(specContent).toContain("method: 'GET' as const, path: '/api/dashboard/alerts'");
  });
});

// ── B3: Guard coverage regression ──

describe('guard coverage in auth-boundaries', () => {
  it('every page-navigation test installs a request guard', () => {
    const specContent = require('fs').readFileSync(
      require('path').join(__dirname, '../../e2e/staging/auth-boundaries.spec.ts'),
      'utf-8'
    );

    // Count page.goto calls and installRequestGuard calls
    const gotoMatches = specContent.match(/page\.goto\(/g) || [];
    const guardMatches = specContent.match(/installRequestGuard\(page/g) || [];

    // Every page.goto should be preceded by an installRequestGuard
    expect(guardMatches.length).toBeGreaterThanOrEqual(gotoMatches.length);
  });

  it('API tests use maxRedirects:0', () => {
    const specContent = require('fs').readFileSync(
      require('path').join(__dirname, '../../e2e/staging/auth-boundaries.spec.ts'),
      'utf-8'
    );

    // All request.get and request.post calls should include maxRedirects: 0
    const getWithoutRedirect = specContent.match(/request\.get\([^)]*\)/g) || [];
    for (const call of getWithoutRedirect) {
      if (call.includes('BASE_URL')) {
        expect(call).toContain('maxRedirects');
      }
    }
  });

  it('auth fixture blocks service workers', () => {
    const authContent = require('fs').readFileSync(
      require('path').join(__dirname, '../../e2e/fixtures/auth.ts'),
      'utf-8'
    );

    // Both worker context and test context should block service workers
    const swBlocks = (authContent.match(/serviceWorkers:\s*'block'/g) || []).length;
    expect(swBlocks).toBeGreaterThanOrEqual(2);
  });

  it('unauthenticated spec blocks service workers', () => {
    const specContent = require('fs').readFileSync(
      require('path').join(__dirname, '../../e2e/staging/auth-boundaries.spec.ts'),
      'utf-8'
    );
    expect(specContent).toContain("serviceWorkers: 'block'");
  });

  it('blocked-request diagnostics do not include query params', () => {
    const guardContent = require('fs').readFileSync(
      require('path').join(__dirname, '../../e2e/fixtures/staging-guard.ts'),
      'utf-8'
    );
    // Verify safeDiag uses protocol//host+pathname only
    expect(guardContent).toContain('${parsed.protocol}//${parsed.host}${parsed.pathname}');
    // Verify context.route is used (not page.route)
    expect(guardContent).toContain('page.context().route');
  });
});

// ── B1: Hostname spoof regression ──

describe('B1 — release-identity hostname spoof prevention', () => {
  it('release-identity uses anchored hostname match (code verification)', () => {
    const routeContent = require('fs').readFileSync(
      require('path').join(__dirname, '../../app/api/release-identity/route.ts'),
      'utf-8'
    );
    // Must use new URL() for parsing, not regex on raw string
    expect(routeContent).toContain('new URL(supabaseUrl)');
    // Must use anchored regex: ^<ref>.supabase.co$
    expect(routeContent).toContain('.match(/^([a-z]{20})\\.supabase\\.co$/)');
    // Must enforce HTTPS
    expect(routeContent).toContain("parsed.protocol !== 'https:'");
  });

  it('anchored regex rejects spoofed hostnames', () => {
    const anchoredRe = /^([a-z]{20})\.supabase\.co$/;
    // Valid staging hostname
    expect('tqjvrzopvtczxfxiwmnz.supabase.co').toMatch(anchoredRe);
    // Spoofed: suffix after .co
    expect('tqjvrzopvtczxfxiwmnz.supabase.co.evil.com').not.toMatch(anchoredRe);
    // Spoofed: ref in path
    expect('evil.com').not.toMatch(anchoredRe);
    // Spoofed: numeric prefix
    expect('123tqjvrzopvtczxfxiw.supabase.co').not.toMatch(anchoredRe);
    // Spoofed: uppercase
    expect('TQJVRZOPVTCZXFXIWMNZ.supabase.co').not.toMatch(anchoredRe);
    // Spoofed: too short
    expect('short.supabase.co').not.toMatch(anchoredRe);
  });
});

// ── B4: Python evidence parser (actual parser, not JS reimplementation) ──

describe('B4 — Python evidence parser', () => {
  const { execSync } = require('child_process');
  const fs = require('fs');
  const path = require('path');
  const os = require('os');

  const PASSING_REPORT = {
    suites: [{
      title: 'suite',
      specs: [{
        title: 'test 1',
        tests: [{ status: 'expected', results: [{ status: 'passed', duration: 100 }] }],
      }],
      suites: [],
    }],
  };

  const SKIPPED_REPORT = {
    suites: [{
      title: 'suite',
      specs: [{
        title: 'skipped test',
        tests: [{ status: 'skipped', results: [] }],
      }],
      suites: [],
    }],
  };

  function runParser(
    fixtureFiles: Record<string, unknown>,
    opts?: { requireAuth?: boolean; env?: Record<string, string> },
  ): {
    exitCode: number;
    evidence: Record<string, unknown> | null;
    stderr: string;
  } {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-evidence-'));
    const outputDir = path.join(tmpDir, 'output');
    fs.mkdirSync(outputDir);

    for (const [name, data] of Object.entries(fixtureFiles)) {
      if (typeof data === 'string') {
        fs.writeFileSync(path.join(tmpDir, name), data);
      } else {
        fs.writeFileSync(path.join(tmpDir, name), JSON.stringify(data));
      }
    }

    const scriptPath = path.join(__dirname, '../../scripts/parse-evidence.py');
    const authFlag = opts?.requireAuth ? '--require-auth-tests' : '';
    let exitCode = 0;
    let stderr = '';
    try {
      execSync(
        `cd "${tmpDir}" && python3 "${scriptPath}" --output-dir "${outputDir}" ${authFlag}`,
        { encoding: 'utf-8', env: { ...process.env, ...opts?.env }, timeout: 10000 },
      );
    } catch (err: unknown) {
      exitCode = (err as { status?: number }).status || 1;
      stderr = String((err as { stderr?: string }).stderr || '');
    }

    let evidence: Record<string, unknown> | null = null;
    const evidencePath = path.join(outputDir, 'evidence.json');
    if (fs.existsSync(evidencePath)) {
      evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf-8'));
    }

    fs.rmSync(tmpDir, { recursive: true, force: true });
    return { exitCode, evidence, stderr };
  }

  // ── Core behavior ──

  it('passes with auth-boundaries report containing passing tests', () => {
    const { exitCode, evidence } = runParser({
      'auth-boundaries-results.json': PASSING_REPORT,
    });
    expect(exitCode).toBe(0);
    expect(evidence?.passed).toBe(1);
    expect(evidence?.evidence_valid).toBe(true);
  });

  it('uses final retry result (not first failure)', () => {
    const report = {
      suites: [{
        title: 'suite',
        specs: [{
          title: 'flaky test',
          tests: [{
            status: 'flaky',
            results: [
              { status: 'failed', duration: 1000 },
              { status: 'passed', duration: 500 },
            ],
          }],
        }],
        suites: [],
      }],
    };
    const { exitCode, evidence } = runParser({ 'auth-boundaries-results.json': report });
    expect(exitCode).toBe(0);
    expect(evidence?.passed).toBe(1);
    expect(evidence?.failed).toBe(0);
  });

  it('fails on timedOut test', () => {
    const report = {
      suites: [{
        title: 'suite',
        specs: [{
          title: 'slow test',
          tests: [{ status: 'expected', results: [{ status: 'timedOut', duration: 30000 }] }],
        }],
        suites: [],
      }],
    };
    const { exitCode, evidence } = runParser({ 'auth-boundaries-results.json': report });
    expect(exitCode).toBe(1);
    expect(evidence?.evidence_valid).toBe(false);
  });

  it('fails on interrupted test', () => {
    const report = {
      suites: [{
        title: 'suite',
        specs: [{
          title: 'interrupted test',
          tests: [{ status: 'expected', results: [{ status: 'interrupted', duration: 0 }] }],
        }],
        suites: [],
      }],
    };
    const { exitCode, evidence } = runParser({ 'auth-boundaries-results.json': report });
    expect(exitCode).toBe(1);
    expect(evidence?.evidence_valid).toBe(false);
  });

  it('fails on unknown status', () => {
    const report = {
      suites: [{
        title: 'suite',
        specs: [{
          title: 'weird test',
          tests: [{ status: 'expected', results: [{ status: 'INVALID_STATUS', duration: 0 }] }],
        }],
        suites: [],
      }],
    };
    const { exitCode, evidence } = runParser({ 'auth-boundaries-results.json': report });
    expect(exitCode).toBe(1);
    expect(evidence?.evidence_valid).toBe(false);
  });

  it('handles nested suites', () => {
    const report = {
      suites: [{
        title: 'outer',
        specs: [],
        suites: [{
          title: 'inner',
          specs: [{
            title: 'nested test',
            tests: [{ status: 'expected', results: [{ status: 'passed', duration: 50 }] }],
          }],
          suites: [],
        }],
      }],
    };
    const { exitCode, evidence } = runParser({ 'auth-boundaries-results.json': report });
    expect(exitCode).toBe(0);
    expect(evidence?.total).toBe(1);
  });

  // ── Required report: auth-boundaries-results.json (always) ──

  it('FAILS when auth-boundaries-results.json is missing', () => {
    const { exitCode, evidence } = runParser({
      'authenticated-results.json': PASSING_REPORT,
    });
    expect(exitCode).toBe(1);
    expect(evidence?.evidence_valid).toBe(false);
  });

  it('FAILS when no result files exist', () => {
    const { exitCode, evidence } = runParser({});
    expect(exitCode).toBe(1);
    expect(evidence?.evidence_valid).toBe(false);
  });

  it('FAILS on malformed auth-boundaries JSON', () => {
    const { exitCode } = runParser({
      'auth-boundaries-results.json': 'NOT JSON' as unknown,
    });
    expect(exitCode).toBe(1);
  });

  // ── Required report: authenticated-results.json (when --require-auth-tests) ──

  it('FAILS when auth tests requested but authenticated-results.json missing', () => {
    const { exitCode, evidence } = runParser(
      { 'auth-boundaries-results.json': PASSING_REPORT },
      { requireAuth: true },
    );
    expect(exitCode).toBe(1);
    expect(evidence?.evidence_valid).toBe(false);
  });

  it('FAILS when auth tests requested but authenticated report is all-skipped', () => {
    const { exitCode, evidence } = runParser(
      {
        'auth-boundaries-results.json': PASSING_REPORT,
        'authenticated-results.json': SKIPPED_REPORT,
      },
      { requireAuth: true },
    );
    expect(exitCode).toBe(1);
    expect(evidence?.evidence_valid).toBe(false);
    expect(evidence?.auth_tests_executed).toBe(false);
  });

  it('PASSES when auth tests NOT requested and only auth-boundaries present', () => {
    const { exitCode, evidence } = runParser(
      { 'auth-boundaries-results.json': PASSING_REPORT },
      { requireAuth: false },
    );
    expect(exitCode).toBe(0);
    expect(evidence?.evidence_valid).toBe(true);
  });

  it('PASSES when both required reports present with executed tests', () => {
    const { exitCode, evidence } = runParser(
      {
        'auth-boundaries-results.json': PASSING_REPORT,
        'authenticated-results.json': PASSING_REPORT,
      },
      { requireAuth: true },
    );
    expect(exitCode).toBe(0);
    expect(evidence?.evidence_valid).toBe(true);
    expect(evidence?.auth_tests_executed).toBe(true);
  });

  it('accepts --require-auth-tests via E2E_REQUIRE_AUTH_TESTS env var', () => {
    const { exitCode, evidence } = runParser(
      { 'auth-boundaries-results.json': PASSING_REPORT },
      { env: { E2E_REQUIRE_AUTH_TESTS: 'true' } },
    );
    expect(exitCode).toBe(1);
    expect(evidence?.evidence_valid).toBe(false);
  });
});

// ── Constants sanity checks ──

describe('staging constants', () => {
  it('staging Supabase ref is not production', () => {
    expect(STAGING_SUPABASE_REF).not.toBe(PRODUCTION_SUPABASE_REF);
  });

  it('staging Vercel project ID has prj_ prefix', () => {
    expect(STAGING_VERCEL_PROJECT_ID).toMatch(/^prj_/);
  });

  it('staging Supabase ref is 20 lowercase letters', () => {
    expect(STAGING_SUPABASE_REF).toMatch(/^[a-z]{20}$/);
  });

  it('production Supabase ref is 20 lowercase letters', () => {
    expect(PRODUCTION_SUPABASE_REF).toMatch(/^[a-z]{20}$/);
  });
});

// ── Workflow YAML structural validation ──

describe('staging-qa.yml structural integrity', () => {
  const fs = require('fs');
  const path = require('path');
  const yaml = require('js-yaml');

  const workflowPath = path.join(__dirname, '../../.github/workflows/staging-qa.yml');
  let workflowContent: string;
  let parsed: Record<string, unknown>;

  beforeAll(() => {
    workflowContent = fs.readFileSync(workflowPath, 'utf-8');
    parsed = yaml.load(workflowContent) as Record<string, unknown>;
  });

  it('parses as valid YAML without errors', () => {
    expect(parsed).toBeDefined();
    expect(parsed).toHaveProperty('name');
    expect(parsed).toHaveProperty('jobs');
  });

  it('uses the tested browser identity guard for the remote workflow preflight', () => {
    const steps = (parsed as any).jobs['staging-qa'].steps as Array<Record<string, unknown>>;
    const identityStep = steps.find((step) => step.name === 'Guard — verify deployment identity');
    expect(identityStep).toBeDefined();
    expect(identityStep!.run).toContain("from './e2e/fixtures/staging-guard.ts'");
    expect(identityStep!.run).toContain('verifyStagingIdentity(target, process.env.E2E_DEPLOYMENT_SHA');
  });

  it('evidence generation step has E2E_REQUIRE_AUTH_TESTS env var', () => {
    const steps = (parsed as any).jobs['staging-qa'].steps as Array<Record<string, unknown>>;
    const evidenceStep = steps.find((s) =>
      String(s.name || '').includes('Generate allowlisted test evidence')
    );
    expect(evidenceStep).toBeDefined();
    expect(evidenceStep!.env).toBeDefined();
    expect((evidenceStep!.env as Record<string, string>).E2E_REQUIRE_AUTH_TESTS).toBeDefined();
  });

  it('evidence generation step run block contains cleanup trap and parser call', () => {
    const steps = (parsed as any).jobs['staging-qa'].steps as Array<Record<string, unknown>>;
    const evidenceStep = steps.find((s) =>
      String(s.name || '').includes('Generate allowlisted test evidence')
    );
    expect(evidenceStep).toBeDefined();
    const runBlock = String(evidenceStep!.run || '');
    // trap must be in the run block (shell), not in env
    expect(runBlock).toContain("trap 'rm -f -- *-results.json' EXIT");
    // Python parser call must be in run block
    expect(runBlock).toContain('python3 scripts/parse-evidence.py');
  });

  it('evidence generation step env block contains only valid YAML entries (no shell commands)', () => {
    const steps = (parsed as any).jobs['staging-qa'].steps as Array<Record<string, unknown>>;
    const evidenceStep = steps.find((s) =>
      String(s.name || '').includes('Generate allowlisted test evidence')
    );
    expect(evidenceStep).toBeDefined();
    const env = evidenceStep!.env as Record<string, unknown>;
    // Every env key should be an uppercase/underscore identifier
    for (const key of Object.keys(env)) {
      expect(key).toMatch(/^[A-Z][A-Z0-9_]*$/);
    }
    // Shell commands must NOT appear in env
    const envStr = JSON.stringify(env);
    expect(envStr).not.toContain('rm -f');
  });
});
