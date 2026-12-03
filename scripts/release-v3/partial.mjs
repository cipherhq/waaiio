// Partial-deploy re-certification (docs/RELEASE_V3_GATE.md "Recovery").
//
// A release deploy run can stop after the merchant was deployed and before the
// admin was. Production then serves the merchant at the failed release's target
// and the admin still at the last release record. The reviewed lock entry
// `recertified_partial` certifies exactly that shape, and only after every fact
// below is re-read live (read-only):
//   P2  admin unchanged on the record, merchant advanced (never the mirror case)
//   P3  the merchant SHA is a strict descendant of the record target on main
//   P4  the failed run is a genuine gate run, the newest deploy run of any kind
//   P5  its gate step failed and "Upload release record" was skipped (window)
//   P6  its approved packet: exact bytes, target, admin and merchant baselines
//   P7  every non-git production deployment since the record run belongs to the
//       record or to one failed gate run's window; the admin has none
// Serving (P8) is checked by prepare, against the certified hashes returned here.
import { fail, SHA, REPO, OWNER, DEPLOYMENT_ID } from './common.mjs';
import { hashId, descriptor, PROJECTS } from './platform.mjs';

export const DEPLOY_WORKFLOW = '.github/workflows/release-deploy.yml';
export const PREPARE_WORKFLOW = '.github/workflows/release-prepare.yml';
export const GATE_JOB = 'Re-check and deploy approved release';
export const GATE_STEP = 'Re-check production and deploy exact target';
export const RECORD_STEP = 'Upload release record';
export const IGNORED_BUILD = 'https://vercel.com/docs/project-configuration/git-settings#ignored-build-step';
const TITLE = /^Release deploy [0-9a-f]{64}$/;
export const MAX_PAGES = 50;
export const MAX_DEPLOYMENTS = 2000;

const stop = message => fail(`Partial re-certification: ${message}`);

// GitHub reports whole seconds, Vercel milliseconds: the window starts at the
// start of the reported first second and ends at the last millisecond of the
// reported last second.
function stepTime(iso, edge) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) stop('a gate step time is missing or invalid');
  const second = Math.floor(t / 1000) * 1000;
  return edge === 'end' ? second + 999 : second;
}

// The gate job's own step of one run (jobs API, attempt 1).
export async function gateStep(gh, runId, conclusion) {
  const listing = await gh(`/actions/runs/${runId}/attempts/1/jobs?per_page=100`);
  if (!Array.isArray(listing?.jobs) || listing.total_count !== listing.jobs.length) stop(`run ${runId} job listing is incomplete`);
  const jobs = listing.jobs.filter(job => job?.name === GATE_JOB);
  if (jobs.length !== 1) stop(`run ${runId} has no single "${GATE_JOB}" job`);
  const steps = Array.isArray(jobs[0].steps) ? jobs[0].steps : [];
  const gate = steps.filter(step => step?.name === GATE_STEP);
  if (gate.length !== 1 || gate[0].conclusion !== conclusion) stop(`run ${runId} gate step did not end with ${conclusion}`);
  return { steps, start: stepTime(gate[0].started_at, 'start'), end: stepTime(gate[0].completed_at, 'end') };
}

// A failed release deploy run that the gate itself ran (P4, P5).
export async function failedGateRun(gh, runId, { title, control, isAncestor }) {
  const run = await gh(`/actions/runs/${runId}`);
  if (run?.id !== runId || run.repository?.full_name !== REPO || run.path !== DEPLOY_WORKFLOW || run.event !== 'workflow_dispatch' || run.head_branch !== 'main'
    || run.actor?.login !== OWNER || run.triggering_actor?.login !== OWNER || run.status !== 'completed' || run.conclusion !== 'failure'
    || run.run_attempt !== 1 || !SHA.test(run.head_sha || '') || !TITLE.test(run.display_title || '') || (title !== undefined && run.display_title !== title)) stop(`run ${runId} is not a failed gate deploy run`);
  if (!isAncestor(control, run.head_sha, 'origin/main')) stop(`run ${runId} gate commit is not on protected main`);
  const step = await gateStep(gh, runId, 'failure');
  const upload = step.steps.filter(s => s?.name === RECORD_STEP);
  if (upload.length !== 1 || upload[0].conclusion !== 'skipped') stop(`run ${runId} did not skip "${RECORD_STEP}"`);
  return { run, start: step.start, end: step.end };
}

// Every deployment of one production project created at or after `since` (ms),
// paginated to the end; fields come from the per-deployment read, never the list.
export async function projectDeployments(vercel, projectId, since) {
  const ids = [];
  let until = null;
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) stop('deployment listing is too long to verify');
    const listing = await vercel(`/v6/deployments?projectId=${projectId}&since=${since - 1000}&limit=100${until === null ? '' : `&until=${until}`}`);
    if (!Array.isArray(listing?.deployments) || !listing.pagination || !('next' in listing.pagination)) stop('deployment listing is incomplete');
    for (const item of listing.deployments) {
      const id = item?.uid ?? item?.id;
      if (!DEPLOYMENT_ID.test(id || '')) stop('deployment listing has an entry without an id');
      if (!ids.includes(id)) ids.push(id);
    }
    if (ids.length > MAX_DEPLOYMENTS) stop('deployment listing is too long to verify');
    const next = listing.pagination.next;
    if (next === null) break;
    // `until` is exclusive: ask from next + 1 so an entry sharing the boundary
    // millisecond is not skipped (ids are de-duplicated). The cursor must move back.
    if (!Number.isSafeInteger(next) || (until !== null && next + 1 >= until)) stop('deployment listing pagination is invalid');
    until = next + 1;
  }
  const deployments = [];
  for (const id of ids) {
    const d = descriptor(await vercel(`/v13/deployments/${id}`));
    if (d.id !== id || d.project_id !== projectId || typeof d.source !== 'string' || typeof d.ready_state !== 'string' || !Number.isSafeInteger(d.created_at)) stop(`deployment ${id} is missing required fields`);
    if (d.created_at >= since) deployments.push(d);
  }
  return deployments;
}

// Git deployments: previews are harmless (they never hold production domains);
// a git production deployment is allowed only as a canceled ignored-build attempt.
function gitAllowed(d) {
  if (d.target !== 'production') return true;
  return d.ready_state === 'CANCELED' && d.error_link === IGNORED_BUILD;
}

export async function applyPartialRecertification({ lock, record, recordRun, gh, vercel, token, fetchImpl, control, now, deps }) {
  const e = lock.recertified_partial;
  const { listRuns, isAncestor, downloadArtifactFile, oneArtifact, validateDispatchRun, acceptPacket } = deps;

  // P2: the only allowed shape is merchant advanced, admin unchanged.
  if (e.admin.sha !== record.target_sha || e.admin.deployment_sha256 !== record.admin_deployment_sha256
    || e.merchant.sha === record.target_sha || e.merchant.deployment_sha256 === record.merchant_deployment_sha256) stop('covers only merchant-before-admin (merchant advanced, admin unchanged on the last record)');
  // P3
  if (!isAncestor(control, record.target_sha, e.merchant.sha) || !isAncestor(control, e.merchant.sha, 'origin/main')) stop('the merchant SHA is not a descendant of the record target on protected main');

  // P4: the failed run is the newest deploy run of any conclusion.
  const runs = await listRuns(gh, 'release-deploy.yml', 'event=workflow_dispatch');
  const newest = Math.max(...runs.workflow_runs.map(r => Number(r.id)));
  if (newest !== e.failed_deploy_run) stop('the named failed run is not the newest deploy run; a later dispatch makes the entry stale, so replace it');
  const failed = await failedGateRun(gh, e.failed_deploy_run, { title: `Release deploy ${e.packet_sha256}`, control, isAncestor });

  // P7 lower bound: the record run's own gate step.
  const recordStep = await gateStep(gh, recordRun.id, 'success');
  const inRecordWindow = d => d.created_at >= recordStep.start && d.created_at <= recordStep.end;
  const earlierRuns = runs.workflow_runs.filter(r => Number(r.id) > e.after_deploy_run && Number(r.id) < e.failed_deploy_run).sort((a, b) => a.id - b.id);
  const windows = new Map([[e.failed_deploy_run, failed]]);
  const attributed = new Map();
  async function attribute(d) {
    for (const [runId, w] of windows) if (d.created_at >= w.start && d.created_at <= w.end) return runId;
    for (const r of earlierRuns) {
      if (windows.has(r.id)) continue;
      const started = Date.parse(r.run_started_at || ''), updated = Date.parse(r.updated_at || '');
      if (!Number.isFinite(started) || !Number.isFinite(updated) || d.created_at < started - 1000 || d.created_at > updated + 1000) continue;
      const w = await failedGateRun(gh, r.id, { control, isAncestor });
      windows.set(r.id, w);
      if (d.created_at >= w.start && d.created_at <= w.end) return r.id;
    }
    return null;
  }

  const counts = { merchant: {}, admin: {} };
  const tally = (kind, d) => { const key = `${d.source}/${d.target ?? 'preview'}/${d.ready_state}`; counts[kind][key] = (counts[kind][key] || 0) + 1; };
  for (const kind of ['merchant', 'admin']) {
    const recordHash = kind === 'merchant' ? record.merchant_deployment_sha256 : record.admin_deployment_sha256;
    for (const d of await projectDeployments(vercel, PROJECTS.production[kind].project, recordStep.start)) {
      tally(kind, d);
      if (d.source === 'git') { if (!gitAllowed(d)) stop(`${kind} has a git production deployment that is not a canceled ignored-build attempt`); continue; }
      if (hashId(d.id) === recordHash && inRecordWindow(d)) continue;
      if (inRecordWindow(d)) stop(`${kind} has an extra deployment inside the last release run`);
      if (kind === 'admin') stop('admin has a deployment since the last release; only merchant-before-admin can be re-certified');
      if (d.source !== 'cli' || d.target !== 'production') stop('merchant has a non-git deployment that the gate did not make');
      const runId = await attribute(d);
      if (runId === null) stop('merchant has a deployment outside every failed gate run');
      if (attributed.has(runId)) stop(`failed run ${runId} has more than one merchant deployment`);
      attributed.set(runId, d);
    }
  }
  const current = attributed.get(e.failed_deploy_run);
  if (!current || hashId(current.id) !== e.merchant.deployment_sha256 || current.sha !== e.merchant.sha || current.ready_state !== 'READY') stop('the failed run\'s merchant deployment is not the one the entry names');
  const earlier = [...attributed].filter(([runId]) => runId !== e.failed_deploy_run).map(([, d]) => d).sort((a, b) => b.created_at - a.created_at)[0] ?? null;

  // P6: the failed run's approved packet, exact bytes (only its 24 h expiry is not applied).
  const prepareRun = validateDispatchRun(await gh(`/actions/runs/${e.prepare_run_id}`), PREPARE_WORKFLOW);
  const artifact = oneArtifact(await gh(`/actions/runs/${prepareRun.id}/artifacts?per_page=100`), `release-packet-${prepareRun.id}-${prepareRun.run_attempt}`, prepareRun.id);
  const packet = acceptPacket(await downloadArtifactFile(artifact, token, 'packet.json', fetchImpl), e.packet_sha256, now, { ignoreExpiry: true });
  if (String(packet.prepare.run_id) !== String(prepareRun.id) || packet.prepare.run_attempt !== prepareRun.run_attempt || packet.prepare.gate_sha !== prepareRun.head_sha
    || !isAncestor(control, packet.prepare.gate_sha, 'origin/main')) stop('the packet does not belong to its prepare run');
  if (packet.target.sha !== e.merchant.sha) stop('the packet target is not the merchant SHA');
  if (packet.baseline.admin.sha !== record.target_sha || packet.baseline.admin.deployment_sha256 !== record.admin_deployment_sha256) stop('the packet admin baseline is not the last record');
  const fromRecord = packet.baseline.merchant.sha === record.target_sha && packet.baseline.merchant.deployment_sha256 === record.merchant_deployment_sha256;
  const fromEarlier = earlier !== null && packet.baseline.merchant.sha === earlier.sha && packet.baseline.merchant.deployment_sha256 === hashId(earlier.id);
  if (!fromRecord && !fromEarlier) stop('the packet merchant baseline is neither the last record nor the newest earlier failed run\'s deployment');

  return {
    source: `lock partial re-certification after release-deploy run ${recordRun.id} (failed run ${e.failed_deploy_run})`,
    merchant: { sha: e.merchant.sha, deployment_sha256: e.merchant.deployment_sha256 },
    admin: { sha: e.admin.sha, deployment_sha256: e.admin.deployment_sha256 },
    partial: { advanced: 'merchant', unchanged: 'admin', record_target: record.target_sha, counts, attributed_runs: [...attributed.keys()].sort((a, b) => a - b) },
  };
}
