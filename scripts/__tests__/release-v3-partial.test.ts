// Partial-deploy re-certification (docs/RELEASE_V3_GATE.md "Recovery"), rules P1–P9.
// Synthetic ids only; the committed lock is checked separately (shape only).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { applyPartialRecertification, IGNORED_BUILD, MAX_PAGES } from '../release-v3/partial.mjs';
import { loadLock } from '../release-v3/admission.mjs';
import { buildPacket, packetBytes, packetDigest, acceptPacket } from '../release-v3/packet.mjs';
import { hashId, PROJECTS } from '../release-v3/platform.mjs';
import { validateDispatchRun } from '../release-gate-v3.mjs';

type Json = Record<string, any>;
const P = PROJECTS.production;
const B = 'b'.repeat(40), M = 'c'.repeat(40), M1 = 'e'.repeat(40), G = 'a'.repeat(40), H = 'f'.repeat(40), OTHER = '9'.repeat(40);
const t = (iso: string) => Date.parse(iso);
const RECORD_RUN = 100, FAILED = 200, PREPARE = 150;

interface Dep { id: string; project: 'merchant' | 'admin'; source: string; target: string | null; state: string; created: number; sha: string; errorLink?: string | null }
interface RunSpec { id: number; conclusion: string; started: string; ended: string; stepConclusion?: string; upload?: string; title?: string; over?: Json; jobs?: Json }

function scenario() {
  const deps: Dep[] = [
    { id: 'dpl_recM', project: 'merchant', source: 'cli', target: 'production', state: 'READY', created: t('2026-12-02T13:46:00Z'), sha: B },
    { id: 'dpl_recA', project: 'admin', source: 'cli', target: 'production', state: 'READY', created: t('2026-12-02T13:48:00Z'), sha: B },
    { id: 'dpl_preview', project: 'merchant', source: 'git', target: null, state: 'READY', created: t('2026-12-02T20:00:00Z'), sha: OTHER },
    { id: 'dpl_ignored', project: 'merchant', source: 'git', target: 'production', state: 'CANCELED', created: t('2026-12-03T10:00:00Z'), sha: OTHER, errorLink: IGNORED_BUILD },
    { id: 'dpl_new', project: 'merchant', source: 'cli', target: 'production', state: 'READY', created: t('2026-12-03T14:38:41Z') + 123, sha: M },
  ];
  const runs: RunSpec[] = [
    { id: RECORD_RUN, conclusion: 'success', started: '2026-12-02T13:45:22Z', ended: '2026-12-02T13:49:43Z', stepConclusion: 'success', upload: 'success' },
    { id: FAILED, conclusion: 'failure', started: '2026-12-03T14:38:25Z', ended: '2026-12-03T14:44:19Z' },
  ];
  const record = { schema_version: 1, target_sha: B, merchant_deployment_sha256: hashId('dpl_recM'), admin_deployment_sha256: hashId('dpl_recA') };
  const packetFields = (over: Json = {}) => ({
    prepare: { run_id: String(PREPARE), run_attempt: 1, gate_sha: G }, target: { sha: M, tree: 'd'.repeat(40), ci: {} },
    baseline: { merchant: { sha: B, deployment_sha256: hashId('dpl_recM') }, admin: { sha: B, deployment_sha256: hashId('dpl_recA') } },
    admin_pin: { deployment_sha256: '1'.repeat(64), descriptor_sha256: '2'.repeat(64) }, lane: { lane: 'full' }, changes: {}, pull_requests: [], migrations: [],
    database: { production: { catalog: { sha256: '3'.repeat(64) }, ledger: { sha256: '4'.repeat(64) } } }, staging: {},
    permanent_checks: { m430_absent: true, hold_flags_absent: true }, lock_sha256: '5'.repeat(64), ...over });
  const s = {
    deps, runs, record, packetOver: {} as Json, packetNow: t('2026-12-03T14:20:00Z'),
    entryOver: {} as Json, prepareRun: { id: PREPARE, run_attempt: 1, repository: { full_name: 'cipherhq/waaiio' }, path: '.github/workflows/release-prepare.yml', event: 'workflow_dispatch',
      head_branch: 'main', actor: { login: 'cipherhq' }, triggering_actor: { login: 'cipherhq' }, status: 'completed', conclusion: 'success', head_sha: G } as Json,
    ancestors: new Set([`${B}>${M}`, `${M}>origin/main`, `${G}>origin/main`, `${H}>origin/main`, `${B}>${M1}`, `${M1}>${M}`, `${M1}>origin/main`]),
    artifactMissing: false, pages: null as null | ((project: string) => Json[]), listRunsOver: null as null | Json[],
    calls: [] as string[],
  };
  const packetFor = () => buildPacket(packetFields(s.packetOver), s.packetNow);
  const entry = () => ({ after_deploy_run: RECORD_RUN, failed_deploy_run: FAILED, packet_sha256: packetDigest(packetFor()), prepare_run_id: PREPARE,
    merchant: { sha: M, deployment_sha256: hashId('dpl_new') }, admin: { sha: B, deployment_sha256: hashId('dpl_recA') }, reason: 'test', ...s.entryOver });
  const runObject = (r: RunSpec) => ({ id: r.id, run_attempt: 1, repository: { full_name: 'cipherhq/waaiio' }, path: '.github/workflows/release-deploy.yml', event: 'workflow_dispatch',
    head_branch: 'main', actor: { login: 'cipherhq' }, triggering_actor: { login: 'cipherhq' }, status: 'completed', conclusion: r.conclusion, head_sha: H,
    display_title: r.title ?? `Release deploy ${r.id === FAILED ? entry().packet_sha256 : 'e'.repeat(64)}`,
    run_started_at: new Date(t(r.started) - 300_000).toISOString(), updated_at: new Date(t(r.ended) + 6000).toISOString(), ...r.over });
  const jobsFor = (r: RunSpec) => r.jobs ?? ({ total_count: 1, jobs: [{ name: 'Re-check and deploy approved release', steps: [
    { name: 'Re-check production and deploy exact target', conclusion: r.stepConclusion ?? 'failure', started_at: r.started, completed_at: r.ended },
    { name: 'Upload release record', conclusion: r.upload ?? 'skipped' }] }] });
  const gh = async (path: string) => {
    s.calls.push(path);
    const run = /^\/actions\/runs\/(\d+)$/.exec(path);
    if (run) { const id = Number(run[1]); if (id === PREPARE) return s.prepareRun; const r = s.runs.find(x => x.id === id); if (r) return runObject(r); }
    const jobs = /^\/actions\/runs\/(\d+)\/attempts\/1\/jobs/.exec(path);
    if (jobs) { const r = s.runs.find(x => x.id === Number(jobs[1])); if (r) return jobsFor(r); }
    if (path.startsWith(`/actions/runs/${PREPARE}/artifacts`)) return { total_count: s.artifactMissing ? 0 : 1, artifacts: s.artifactMissing ? [] : [{ id: 8, name: `release-packet-${PREPARE}-1`, expired: false, workflow_run: { id: PREPARE }, digest: 'sha256:' + '0'.repeat(64) }] };
    throw new Error(`unexpected github ${path}`);
  };
  const vercel = async (path: string) => {
    s.calls.push(path);
    const list = /^\/v6\/deployments\?projectId=([^&]+)/.exec(path);
    if (list) {
      const project = list[1];
      if (s.pages) return s.pages(project)[path.includes('until=') ? 1 : 0];
      const kind = project === P.merchant.project ? 'merchant' : 'admin';
      return { deployments: s.deps.filter(d => d.project === kind).map(d => ({ uid: d.id })), pagination: { count: 1, next: null } };
    }
    const one = /^\/v13\/deployments\/(.+)$/.exec(path);
    if (one) {
      const d = s.deps.find(x => x.id === one[1]);
      if (!d) throw new Error(`unknown deployment ${one[1]}`);
      return { id: d.id, projectId: P[d.project].project, meta: { githubCommitSha: d.sha }, readyState: d.state, source: d.source, target: d.target, createdAt: d.created, errorLink: d.errorLink ?? null };
    }
    throw new Error(`unexpected vercel ${path}`);
  };
  const run = () => {
    const lock = { recertified_partial: entry() };
    return applyPartialRecertification({ lock, record: s.record, recordRun: { id: RECORD_RUN }, gh, vercel, token: 'gh', fetchImpl: fetch, control: '.', now: t('2026-12-05T00:00:00Z'),
      deps: {
        listRuns: async () => { const list = s.listRunsOver ?? s.runs.map(runObject); return { total_count: list.length, workflow_runs: list }; },
        isAncestor: (_c: string, a: string, b: string) => s.ancestors.has(`${a}>${b}`),
        downloadArtifactFile: async () => (s.artifactMissing ? null : packetBytes(packetFor())),
        oneArtifact: (list: Json, name: string, runId: number) => { const f = list.artifacts.filter((a: Json) => a.name === name && String(a.workflow_run?.id) === String(runId)); if (f.length !== 1) throw new Error(`Missing, expired or ambiguous artifact ${name}`); return f[0]; },
        validateDispatchRun, acceptPacket,
      } });
  };
  return { s, run, entry, packetFor };
}

describe('partial re-certification: the real-shaped happy path', () => {
  it('accepts merchant advanced by the failed gate run and admin unchanged, and reports the counts', async () => {
    const { run } = scenario();
    const certified = await run();
    expect(certified).toMatchObject({ merchant: { sha: M, deployment_sha256: hashId('dpl_new') }, admin: { sha: B, deployment_sha256: hashId('dpl_recA') },
      partial: { advanced: 'merchant', unchanged: 'admin', record_target: B, attributed_runs: [FAILED] } });
    expect(certified.source).toBe(`lock partial re-certification after release-deploy run ${RECORD_RUN} (failed run ${FAILED})`);
    expect(certified.partial.counts.merchant).toMatchObject({ 'cli/production/READY': 2, 'git/preview/READY': 1, 'git/production/CANCELED': 1 });
  });
  it('#14b the 24 h expiry is not applied to the evidence packet; everything else is', async () => {
    const { s, run } = scenario();
    s.packetNow = t('2026-11-20T00:00:00Z');
    await expect(run()).resolves.toBeTruthy();
  });
});

describe('partial re-certification: roles and ancestry (P2, P3)', () => {
  it('#5 admin SHA or hash differs from the record', async () => {
    let x = scenario(); x.s.entryOver = { admin: { sha: M, deployment_sha256: hashId('dpl_recA') } };
    await expect(x.run()).rejects.toThrow('covers only merchant-before-admin');
    x = scenario(); x.s.entryOver = { admin: { sha: B, deployment_sha256: hashId('dpl_other') } };
    await expect(x.run()).rejects.toThrow('covers only merchant-before-admin');
  });
  it('#6 mirror case: admin advanced, merchant equals the record', async () => {
    const x = scenario(); x.s.entryOver = { merchant: { sha: B, deployment_sha256: hashId('dpl_recM') }, admin: { sha: M, deployment_sha256: hashId('dpl_newA') } };
    await expect(x.run()).rejects.toThrow('covers only merchant-before-admin');
  });
  it('#7 neither advanced (production fully at the record)', async () => {
    const x = scenario(); x.s.entryOver = { merchant: { sha: B, deployment_sha256: hashId('dpl_recM') } };
    await expect(x.run()).rejects.toThrow('covers only merchant-before-admin');
  });
  it('#8 merchant SHA not a descendant of the record target, or not on main', async () => {
    let x = scenario(); x.s.ancestors.delete(`${B}>${M}`);
    await expect(x.run()).rejects.toThrow('not a descendant');
    x = scenario(); x.s.ancestors.delete(`${M}>origin/main`);
    await expect(x.run()).rejects.toThrow('not a descendant');
  });
});

describe('partial re-certification: the failed run (P4, P5)', () => {
  const failedWith = (over: Json) => { const x = scenario(); x.s.runs[1].over = over; return x; };
  it('#9 wrong repository, path, event, branch, actors; gate commit not on main', async () => {
    for (const over of [{ repository: { full_name: 'x/y' } }, { path: '.github/workflows/other.yml' }, { event: 'push' }, { head_branch: 'feature' },
      { actor: { login: 'someone' } }, { triggering_actor: { login: 'someone' } }]) await expect(failedWith(over).run()).rejects.toThrow('not a failed gate deploy run');
    const x = scenario(); x.s.ancestors.delete(`${H}>origin/main`);
    await expect(x.run()).rejects.toThrow('gate commit is not on protected main');
  });
  it('#10 in progress, queued, success, cancelled, or a re-run attempt', async () => {
    for (const over of [{ status: 'in_progress' }, { status: 'queued' }, { conclusion: 'success' }, { conclusion: 'cancelled' }, { run_attempt: 2 }])
      await expect(failedWith(over).run()).rejects.toThrow('not a failed gate deploy run');
  });
  it('#11 title missing, malformed or naming another packet', async () => {
    for (const title of ['', 'Release deploy xyz', `Release deploy ${'0'.repeat(64)}`]) await expect(failedWith({ display_title: title }).run()).rejects.toThrow('not a failed gate deploy run');
  });
  it('#12/#30b a later deploy dispatch of any conclusion makes the entry stale', async () => {
    const x = scenario();
    x.s.runs.push({ id: 210, conclusion: 'failure', started: '2026-12-04T10:00:00Z', ended: '2026-12-04T10:00:05Z' });
    await expect(x.run()).rejects.toThrow('not the newest deploy run');
  });
  it('#13 no or two gate jobs; gate step missing or not failed; record upload not skipped', async () => {
    const variants: Json[] = [
      { total_count: 0, jobs: [] },
      { total_count: 2, jobs: [{ name: 'Re-check and deploy approved release', steps: [] }, { name: 'Re-check and deploy approved release', steps: [] }] },
      { total_count: 2, jobs: [{ name: 'Re-check and deploy approved release', steps: [] }] },
    ];
    for (const jobs of variants) { const x = scenario(); x.s.runs[1].jobs = jobs; await expect(x.run()).rejects.toThrow(/job listing is incomplete|no single|gate step/); }
    let x = scenario(); x.s.runs[1].stepConclusion = 'success'; await expect(x.run()).rejects.toThrow('gate step did not end with failure');
    x = scenario(); x.s.runs[1].upload = 'success'; await expect(x.run()).rejects.toThrow('did not skip "Upload release record"');
  });
});

describe('partial re-certification: packet binding (P6)', () => {
  it('#14 prepare run, artifact, digest, binding, target, baselines', async () => {
    let x = scenario(); x.s.prepareRun = { ...x.s.prepareRun, conclusion: 'failure' }; await expect(x.run()).rejects.toThrow('Untrusted');
    x = scenario(); x.s.artifactMissing = true; await expect(x.run()).rejects.toThrow('Missing, expired or ambiguous artifact');
    x = scenario(); const pinned = x.entry().packet_sha256; x.s.entryOver = { packet_sha256: pinned.replace(/^./, pinned[0] === '0' ? '1' : '0') }; x.s.runs[1].title = `Release deploy ${x.entry().packet_sha256}`;
    await expect(x.run()).rejects.toThrow('differ from the approved sha256');
    x = scenario(); x.s.prepareRun = { ...x.s.prepareRun, head_sha: OTHER }; await expect(x.run()).rejects.toThrow('does not belong to its prepare run');
    x = scenario(); x.s.packetOver = { target: { sha: OTHER, tree: 'd'.repeat(40), ci: {} } }; await expect(x.run()).rejects.toThrow('packet target is not the merchant SHA');
    x = scenario(); x.s.packetOver = { baseline: { merchant: { sha: B, deployment_sha256: hashId('dpl_recM') }, admin: { sha: B, deployment_sha256: hashId('dpl_x') } } };
    await expect(x.run()).rejects.toThrow('admin baseline is not the last record');
    x = scenario(); x.s.packetOver = { baseline: { merchant: { sha: B, deployment_sha256: hashId('dpl_x') }, admin: { sha: B, deployment_sha256: hashId('dpl_recA') } } };
    await expect(x.run()).rejects.toThrow('merchant baseline is neither');
  });
});

describe('partial re-certification: deployments since the record (P7)', () => {
  it('#15 a second merchant CLI deployment in the failed run\'s window', async () => {
    const x = scenario(); x.s.deps.push({ id: 'dpl_second', project: 'merchant', source: 'cli', target: 'production', state: 'READY', created: t('2026-12-03T14:40:00Z'), sha: M });
    await expect(x.run()).rejects.toThrow('more than one merchant deployment');
  });
  it('#16 a manual CLI deployment outside every failed-run window, even with the right meta', async () => {
    const x = scenario(); x.s.deps.push({ id: 'dpl_manual', project: 'merchant', source: 'cli', target: 'production', state: 'READY', created: t('2026-12-03T12:00:00Z'), sha: M });
    await expect(x.run()).rejects.toThrow('outside every failed gate run');
  });
  it('#17 window boundaries: exactly at the step start and end (whole seconds) are inside; one second out is not', async () => {
    for (const [created, ok] of [[t('2026-12-03T14:38:25Z'), true], [t('2026-12-03T14:44:19Z') + 999, true], [t('2026-12-03T14:38:24Z') + 999, false], [t('2026-12-03T14:44:20Z') + 1, false]] as const) {
      const x = scenario(); x.s.deps[4].created = created;
      if (ok) await expect(x.run()).resolves.toBeTruthy(); else await expect(x.run()).rejects.toThrow('outside every failed gate run');
    }
  });
  it('#18 redeploy, import or api sources are refused', async () => {
    for (const source of ['redeploy', 'import', 'api']) { const x = scenario(); x.s.deps[4].source = source; await expect(x.run()).rejects.toThrow('non-git deployment that the gate did not make'); }
  });
  it('#19 the named deployment not READY, or its meta SHA differs', async () => {
    let x = scenario(); x.s.deps[4].state = 'ERROR'; await expect(x.run()).rejects.toThrow('not the one the entry names');
    x = scenario(); x.s.deps[4].sha = OTHER; await expect(x.run()).rejects.toThrow('not the one the entry names');
  });
  it('#20 a git production deployment that is READY or ERROR is refused', async () => {
    for (const state of ['READY', 'ERROR']) { const x = scenario(); x.s.deps[3].state = state; await expect(x.run()).rejects.toThrow('git production deployment'); }
    const x = scenario(); x.s.deps[3].errorLink = null; await expect(x.run()).rejects.toThrow('git production deployment');
  });
  it('#21 an admin CLI candidate after the record (for example --skip-domain, never aliased)', async () => {
    const x = scenario(); x.s.deps.push({ id: 'dpl_candA', project: 'admin', source: 'cli', target: 'production', state: 'READY', created: t('2026-12-03T14:43:00Z'), sha: M });
    await expect(x.run()).rejects.toThrow('admin has a deployment since the last release');
  });
  it('#22 an incomplete listing: missing pagination, bad cursor, too many pages', async () => {
    let x = scenario(); x.s.pages = () => [{ deployments: [] }]; await expect(x.run()).rejects.toThrow('deployment listing is incomplete');
    x = scenario(); x.s.pages = () => [{ deployments: [], pagination: { next: 'abc' } }]; await expect(x.run()).rejects.toThrow('pagination is invalid');
    x = scenario(); x.s.pages = () => [{ deployments: [], pagination: { next: 5 } }, { deployments: [], pagination: { next: 5 } }]; await expect(x.run()).rejects.toThrow('pagination is invalid');
    expect(MAX_PAGES).toBe(50);
  });
  it('#22b an extra non-git deployment inside the record run; git ones there follow the normal allowance', async () => {
    let x = scenario(); x.s.deps.push({ id: 'dpl_par', project: 'admin', source: 'cli', target: 'production', state: 'READY', created: t('2026-12-02T13:47:00Z'), sha: B });
    await expect(x.run()).rejects.toThrow('extra deployment inside the last release run');
    x = scenario(); x.s.deps.push({ id: 'dpl_gitInRecord', project: 'merchant', source: 'git', target: 'production', state: 'CANCELED', created: t('2026-12-02T13:47:00Z'), sha: OTHER, errorLink: IGNORED_BUILD });
    await expect(x.run()).resolves.toBeTruthy();
  });
  it('#22c fields come from the per-deployment read; a missing required field fails closed', async () => {
    const x = scenario(); x.s.deps[4].source = undefined as never;
    await expect(x.run()).rejects.toThrow('missing required fields');
  });
  it('#22d a CLI preview on a production project is refused; a git preview is allowed', async () => {
    const x = scenario(); x.s.deps.push({ id: 'dpl_cliPreview', project: 'merchant', source: 'cli', target: null, state: 'READY', created: t('2026-12-03T12:00:00Z'), sha: M });
    await expect(x.run()).rejects.toThrow('non-git deployment that the gate did not make');
  });
});

describe('partial re-certification: repeat partial (replacement entry)', () => {
  // X1 (run 180) deployed the merchant at M1; X2 (run 200) deployed it at M. The entry names X2.
  const repeat = () => {
    const x = scenario();
    x.s.runs.splice(1, 0, { id: 180, conclusion: 'failure', started: '2026-12-03T09:00:00Z', ended: '2026-12-03T09:06:00Z' });
    x.s.deps.push({ id: 'dpl_x1', project: 'merchant', source: 'cli', target: 'production', state: 'READY', created: t('2026-12-03T09:01:00Z'), sha: M1 });
    x.s.packetOver = { baseline: { merchant: { sha: M1, deployment_sha256: hashId('dpl_x1') }, admin: { sha: B, deployment_sha256: hashId('dpl_recA') } } };
    return x;
  };
  it('#29 accepted: X2\'s packet starts from X1\'s deployment, which P7 accepted for X1', async () => {
    const certified = await repeat().run();
    expect(certified.partial.attributed_runs).toEqual([180, FAILED]);
  });
  it('#29b refused: X2\'s packet merchant baseline is not the deployment accepted for X1', async () => {
    const x = repeat(); x.s.packetOver = { baseline: { merchant: { sha: M1, deployment_sha256: hashId('dpl_other') }, admin: { sha: B, deployment_sha256: hashId('dpl_recA') } } };
    await expect(x.run()).rejects.toThrow('merchant baseline is neither');
  });
  it('#29c/#30c an intervening failed run that deployed nothing does not block', async () => {
    const x = repeat(); x.s.runs.splice(2, 0, { id: 190, conclusion: 'failure', started: '2026-12-03T11:00:00Z', ended: '2026-12-03T11:00:20Z' });
    const certified = await x.run();
    expect(certified.partial.attributed_runs).toEqual([180, FAILED]);
    expect(x.s.calls).not.toContain('/actions/runs/190');
  });
  it('#30 the stale entry (still naming X1) is refused once X2 exists', async () => {
    const x = repeat(); x.s.entryOver = { failed_deploy_run: 180 };
    await expect(x.run()).rejects.toThrow('not the newest deploy run');
  });
});

describe('lock shape (#1, #2)', () => {
  const base = JSON.parse(readFileSync('scripts/release-v3/lock.json', 'utf8'));
  const good = { after_deploy_run: 10, failed_deploy_run: 20, packet_sha256: '1'.repeat(64), prepare_run_id: 15,
    merchant: { sha: 'c'.repeat(40), deployment_sha256: '2'.repeat(64) }, admin: { sha: 'b'.repeat(40), deployment_sha256: '3'.repeat(64) }, reason: 'r' };
  const load = (entry: Json) => loadLock(JSON.stringify({ ...base, recertified_partial: entry }));
  it('#1 malformed entries fail closed', () => {
    expect(load(good).recertified_partial).toEqual(good);
    const bad: Json[] = [
      { ...good, extra: 1 }, (({ reason, ...rest }) => rest)(good), { ...good, packet_sha256: 'x' }, { ...good, after_deploy_run: 0 },
      { ...good, after_deploy_run: 20 }, { ...good, prepare_run_id: 25 }, { ...good, reason: ' ' }, { ...good, reason: 'x'.repeat(501) },
      { ...good, merchant: { ...good.merchant, sha: good.admin.sha } }, { ...good, merchant: { ...good.merchant, deployment_sha256: good.admin.deployment_sha256 } },
      { ...good, admin: { sha: 'b'.repeat(40) } },
    ];
    for (const entry of bad) expect(() => load(entry)).toThrow('partial re-certification is invalid');
  });
  it('#2 the committed lock passes loadLock', () => {
    expect(() => loadLock(readFileSync('scripts/release-v3/lock.json', 'utf8'))).not.toThrow();
  });
});
