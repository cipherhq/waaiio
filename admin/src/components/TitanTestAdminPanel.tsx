import { useCallback, useEffect, useRef, useState } from 'react';
import { useAdminSession } from '@/components/AdminLayout';
import { StepUpDialog } from '@/components/StepUpDialog';
import { useStepUp } from '@/hooks/useStepUp';
import { adminApiFetch, adminApiGet, getAdminApiBase } from '@/lib/adminApi';
import { ADMIN_BUILD_IDENTITY } from '@/lib/buildIdentity';

const ENDPOINT = '/api/admin/titan-dva';
const STAGING_ORIGIN = 'https://staging.waaiio.com';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const BLOCKERS = new Map([
  ['provider_proofs', 'Provider proofs'],
  ['late_refund_authority', 'Late refund authority'],
  ['held_charge_accounting', 'Held charge accounting'],
  ['live_acceptance', 'Live acceptance'],
]);

type HeldRecovery = {
  transferId: string; orderId: string; proofSha256: string; configVersionId: string;
  amountKobo: number; grantState: 'authorized' | 'denied' | 'expired' | 'applied' | null; requestId: string | null;
};

type ConfirmationRepair = {
  transferId: string; paymentId: string; proofSha256: string; evidenceSha256: string; state: 'ready' | 'applied';
};

type TitanStatus = {
  configuredBusiness: string | null;
  configuredIntegration: number | null;
  recordedBusiness: string | null;
  recordedIntegration: number | null;
  certified: boolean;
  enrolled: boolean;
  enabled: boolean;
  accepted: boolean;
  refundsCertified: boolean;
  blockers: string[];
  reviewCount: number;
  feeReady: boolean;
  feeConfigVersion: string | null;
  heldRecovery: HeldRecovery | null;
  confirmationRepair: ConfirmationRepair | null;
};

function businessId(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && UUID.test(value));
}

function integrationId(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
}

function parseStatus(value: unknown): TitanStatus | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (data.status !== 'ok' || data.live_activation !== 'blocked'
    || !businessId(data.configured_test_business_id) || !businessId(data.test_business_id)
    || !integrationId(data.configured_test_integration_id) || !integrationId(data.test_integration_id)
    || typeof data.test_provider_certified !== 'boolean' || typeof data.enrolled !== 'boolean'
    || typeof data.test_rollout_enabled !== 'boolean' || typeof data.acceptance_recorded !== 'boolean'
    || typeof data.refund_dispatch_certified !== 'boolean' || !Array.isArray(data.live_blockers)
    || !data.live_blockers.every(item => typeof item === 'string' && BLOCKERS.has(item))
    || !Array.isArray(data.review_items) || data.review_items.length > 100) return null;
  const feeConfigVersion = businessId(data.fee_config_version_id) ? data.fee_config_version_id : null;
  const held = data.held_recovery as Record<string, unknown> | null | undefined;
  const heldRecovery: HeldRecovery | null = held && businessId(held.transfer_id) && held.transfer_id
    && businessId(held.order_id) && held.order_id && typeof held.proof_sha256 === 'string' && SHA256.test(held.proof_sha256)
    && businessId(held.config_version_id) && held.config_version_id
    && typeof held.amount_kobo === 'number' && Number.isSafeInteger(held.amount_kobo) && held.amount_kobo > 0
    && (held.grant_state === null || held.grant_state === 'authorized' || held.grant_state === 'denied'
      || held.grant_state === 'expired' || held.grant_state === 'applied')
    && businessId(held.request_id) && (held.grant_state === null ? held.request_id === null : held.request_id !== null)
    ? {transferId: held.transfer_id, orderId: held.order_id, proofSha256: held.proof_sha256,
      configVersionId: held.config_version_id, amountKobo: held.amount_kobo, grantState: held.grant_state, requestId: held.request_id}
    : null;
  const repair = data.confirmation_repair as Record<string, unknown> | null | undefined;
  const confirmationRepair: ConfirmationRepair | null = repair && businessId(repair.transfer_id) && repair.transfer_id
    && businessId(repair.payment_id) && repair.payment_id
    && typeof repair.proof_sha256 === 'string' && SHA256.test(repair.proof_sha256)
    && typeof repair.evidence_sha256 === 'string' && SHA256.test(repair.evidence_sha256)
    && (repair.state === 'ready' || repair.state === 'applied')
    ? {transferId: repair.transfer_id, paymentId: repair.payment_id, proofSha256: repair.proof_sha256,
      evidenceSha256: repair.evidence_sha256, state: repair.state} : null;
  // Only the server-pinned recovery candidate may be rendered.
  return {
    configuredBusiness: data.configured_test_business_id,
    configuredIntegration: data.configured_test_integration_id,
    recordedBusiness: data.test_business_id,
    recordedIntegration: data.test_integration_id,
    certified: data.test_provider_certified,
    enrolled: data.enrolled,
    enabled: data.test_rollout_enabled,
    accepted: data.acceptance_recorded,
    refundsCertified: data.refund_dispatch_certified,
    blockers: data.live_blockers.map(item => BLOCKERS.get(item)!),
    reviewCount: data.review_items.length,
    feeReady: data.fee_policy_ready === true && feeConfigVersion !== null,
    feeConfigVersion, heldRecovery, confirmationRepair,
  };
}

type ProviderObservation = {
  result: 'available' | 'not_available' | 'unverified';
  businessId: string;
  integrationId: number;
  checkedAt: string;
};

function parseProviderObservation(value: unknown): ProviderObservation | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  const result = data.status;
  if (!businessId(data.configured_test_business_id) || !data.configured_test_business_id
    || !integrationId(data.configured_test_integration_id) || data.configured_test_integration_id === null
    || data.provider_domain !== 'test' || typeof data.checked_at !== 'string'
    || !Number.isFinite(Date.parse(data.checked_at)) || new Date(data.checked_at).toISOString() !== data.checked_at) return null;
  if (result !== 'available' && result !== 'not_available' && result !== 'unverified') return null;
  const identityVerified = result !== 'unverified';
  const providerAvailable = identityVerified ? result === 'available' : null;
  if (data.identity_verified !== identityVerified || data.provider_available !== providerAvailable) return null;
  return {
    result,
    businessId: data.configured_test_business_id,
    integrationId: data.configured_test_integration_id,
    checkedAt: data.checked_at,
  };
}

function stagingAdminBuild() {
  if (!ADMIN_BUILD_IDENTITY.verified || ADMIN_BUILD_IDENTITY.logicalEnvironment !== 'staging'
    || ADMIN_BUILD_IDENTITY.apiOrigin !== STAGING_ORIGIN) return false;
  try {
    return getAdminApiBase().replace(/\/$/, '') === STAGING_ORIGIN;
  } catch {
    return false;
  }
}

type Action = 'configure' | 'enroll' | 'remove' | 'enable' | 'pause' | 'authorize_held' | 'reconcile_held' | 'repair_confirmation';
type Operation = {
  actionType: string;
  targetId: string;
  params: Record<string, unknown>;
  body: Record<string, unknown>;
  description: string;
};

type PendingOperation = {
  submitted: boolean;
  authorize: (id: string) => Promise<void>;
};

function actionAvailable(status: TitanStatus, action: Action) {
  const configured = status.configuredBusiness !== null && status.configuredIntegration !== null;
  const sameBusiness = status.configuredBusiness !== null && status.configuredBusiness === status.recordedBusiness;
  const exact = configured && sameBusiness && status.configuredIntegration === status.recordedIntegration;
  switch (action) {
    case 'configure': return configured && status.feeReady && !status.enabled;
    case 'enroll': return exact && status.feeReady && status.certified && !status.enrolled && !status.enabled;
    case 'remove': return sameBusiness && status.enrolled && !status.enabled;
    case 'enable': return exact && status.feeReady && status.certified && status.enrolled && !status.enabled;
    case 'pause': return status.enabled;
    case 'repair_confirmation': return exact && !status.enabled && status.confirmationRepair?.state === 'ready';
    case 'authorize_held': return exact && status.feeReady && status.certified && status.enrolled && status.enabled
      && status.heldRecovery !== null && (status.heldRecovery.grantState === null
        || status.heldRecovery.grantState === 'denied' || status.heldRecovery.grantState === 'expired')
      && status.heldRecovery.configVersionId === status.feeConfigVersion;
    case 'reconcile_held': return exact && status.feeReady && status.certified && status.enrolled && status.enabled
      && status.heldRecovery !== null && status.heldRecovery.grantState === 'authorized'
      && status.heldRecovery.configVersionId === status.feeConfigVersion;
  }
}

function describeOperation(status: TitanStatus, action: Action, reason: string, evidence: string, acceptance: string, requestId?: string): Operation | null {
  const business = status.configuredBusiness;
  const integration = status.configuredIntegration;
  if (!actionAvailable(status, action) || reason.length < 3 || reason.length > 500 || /[\u0000-\u001f\u007f]/.test(reason)) return null;
  if (action === 'repair_confirmation' && status.confirmationRepair && business && integration !== null) {
    const repair = status.confirmationRepair;
    if (!requestId || !UUID.test(requestId)) return null;
    return {
      actionType: 'titan_dva_test_repair_confirmation',
      targetId: repair.transferId,
      params: {business_id: business, integration_id: integration, transfer_id: repair.transferId,
        payment_id: repair.paymentId, request_id: requestId, proof_sha256: repair.proofSha256,
        evidence_sha256: repair.evidenceSha256, reason},
      body: {action, businessId: business, integrationId: integration, transferId: repair.transferId,
        paymentId: repair.paymentId, requestId, proofSha256: repair.proofSha256,
        evidenceSha256: repair.evidenceSha256, reason},
      description: 'Repair the exact finalized staging payment confirmation channel and allow its existing test-recipient confirmation to resume. No payment or provider charge is made.',
    };
  }
  if ((action === 'authorize_held' || action === 'reconcile_held') && status.heldRecovery && business && integration !== null) {
    const held = status.heldRecovery;
    const request = action === 'reconcile_held' ? held.requestId : requestId;
    if (!request || !UUID.test(request) || (action === 'authorize_held' && request === held.requestId)) return null;
    const authorize = action === 'authorize_held';
    return {
      actionType: authorize ? 'titan_dva_test_authorize_held_recovery' : 'titan_dva_test_reconcile_held',
      targetId: held.transferId,
      params: {business_id: business, integration_id: integration, transfer_id: held.transferId,
        order_id: held.orderId, request_id: request, proof_sha256: held.proofSha256,
        config_version_id: held.configVersionId, reason},
      body: {action: authorize ? 'authorize_held_recovery' : 'reconcile_held_recovery',
        businessId: business, integrationId: integration, transferId: held.transferId, orderId: held.orderId,
        requestId: request, proofSha256: held.proofSha256, configVersionId: held.configVersionId, reason},
      description: authorize ? 'Authorize one recovery of the existing staging test transfer. No payment is applied.'
        : 'Reconcile the approved existing test transfer to its original order. No new bank transfer or provider charge is made.',
    };
  }
  if (action === 'configure' && business && integration !== null && SHA256.test(evidence)) {
    return {
      actionType: 'titan_dva_test_configure', targetId: business,
      params: { business_id: business, integration_id: integration, evidence_sha256: evidence, reason },
      body: { action: 'configure_test', businessId: business, integrationId: integration, evidenceSha256: evidence, reason },
      description: `Record verified provider evidence for staging shop ${business}, test integration ${integration}. Rollout stays disabled. No provider request is made.`,
    };
  }
  if ((action === 'enroll' || action === 'remove') && business) {
    const enabled = action === 'enroll';
    return {
      actionType: 'titan_dva_shop_enrollment', targetId: business,
      params: { business_id: business, enabled, reason },
      body: { action: 'set_shop', businessId: business, enabled, reason },
      description: `${enabled ? 'Enroll' : 'Remove'} only staging test shop ${business}.`,
    };
  }
  if (action === 'pause' || (action === 'enable' && business && integration !== null && SHA256.test(acceptance))) {
    const enabled = action === 'enable';
    const digest = enabled ? acceptance : null;
    return {
      actionType: 'titan_dva_test_rollout', targetId: 'titan-dva',
      params: { enabled, integration_id: integration, acceptance_sha256: digest, reason },
      body: { action: 'set_rollout', enabled, integrationId: integration, acceptanceSha256: digest, reason },
      description: enabled
        ? `Enable only the approved staging test shop ${business}, test integration ${integration}. Live activation remains blocked.`
        : 'Pause the Titan staging test rollout.',
    };
  }
  return null;
}

function ChoiceStatus({ label, value }: { label: string; value: boolean }) {
  return <div><dt className="text-gray-500">{label}</dt><dd className="font-medium">{value ? 'Yes' : 'No'}</dd></div>;
}

export function TitanTestAdminPanel() {
  const session = useAdminSession();
  if (!session || !['admin', 'finance'].includes(session.role) || !stagingAdminBuild()) return null;
  return <TitanTestControls key={`${session.userId}:${session.role}`} />;
}

function TitanTestControls() {
  const [status, setStatus] = useState<TitanStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [message, setMessage] = useState('');
  const [reason, setReason] = useState('');
  const [evidence, setEvidence] = useState('');
  const [acceptance, setAcceptance] = useState('');
  const [pending, setPending] = useState(false);
  const [providerObservation, setProviderObservation] = useState<ProviderObservation | null>(null);
  const [providerMessage, setProviderMessage] = useState('');
  const [probing, setProbing] = useState(false);
  const checkingProvider = useRef(false);
  const stepUp = useStepUp();
  const operation = useRef<PendingOperation | null>(null);
  const verificationInProgress = useRef(false);
  const active = useRef(false);
  const readVersion = useRef(0);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);

  const refresh = useCallback(async () => {
    const version = ++readVersion.current;
    setLoading(true);
    setStatus(null);
    setUnavailable(false);
    setProviderObservation(null);
    setProviderMessage('');
    try {
      const response = await adminApiGet(ENDPOINT);
      const next = response.ok ? parseStatus(await response.json()) : null;
      if (!active.current || readVersion.current !== version) return false;
      setStatus(next);
      setUnavailable(!next);
      if (!next) {
        setReason(''); setEvidence(''); setAcceptance('');
      }
      return !!next;
    } catch {
      if (active.current && readVersion.current === version) {
        setUnavailable(true);
        setReason(''); setEvidence(''); setAcceptance('');
      }
      return false;
    } finally {
      if (active.current && readVersion.current === version) setLoading(false);
    }
  }, []);

  useEffect(() => {
    active.current = true;
    void refresh();
    return () => { active.current = false; readVersion.current++; operation.current = null; checkingProvider.current = false; };
  }, [refresh]);

  const finish = useCallback(() => {
    operation.current = null;
    setPending(false);
  }, []);

  useEffect(() => {
    if (pending || !returnFocus.current) return;
    const trigger = returnFocus.current;
    returnFocus.current = null;
    if (trigger.isConnected && !trigger.disabled) trigger.focus();
    else refreshButton.current?.focus();
  }, [pending]);

  const { reset } = stepUp;
  useEffect(() => {
    if (stepUp.state.phase === 'error' && operation.current && !operation.current.submitted) {
      setMessage('Authorization could not be completed. Start the operation again.');
      finish();
      reset();
    }
  }, [stepUp.state.phase, finish, reset]);

  async function begin(action: Action, trigger: HTMLButtonElement) {
    if (!status || loading || operation.current || checkingProvider.current) return;
    const descriptor = describeOperation(status, action, reason.replace(/^ +| +$/g, ''), evidence.trim(), acceptance.trim(),
      action === 'authorize_held' || action === 'repair_confirmation' ? crypto.randomUUID() : undefined);
    if (!descriptor) return;
    returnFocus.current = trigger;
    setPending(true);
    setMessage('');
    const prepared: PendingOperation = {
      submitted: false,
      authorize: async (stepUpId) => {
        if (!active.current || operation.current !== prepared || prepared.submitted) return;
        if (!stepUpId) {
          setMessage('Fresh authorization is required. No action was sent.');
          finish();
          return;
        }
        prepared.submitted = true;
        let acknowledged = false;
        let refused = false;
        try {
          const response = await adminApiFetch(ENDPOINT, { ...descriptor.body, stepUpId });
          refused = [400, 401, 403, 409].includes(response.status);
          const result = response.ok ? await response.json() : null;
          acknowledged = action === 'authorize_held' ? result?.status === 'authorized' && result.request_id === descriptor.body.requestId
            : action === 'reconcile_held' ? result?.status === 'applied' && result.transfer_id === descriptor.body.transferId
                && result.order_id === descriptor.body.orderId
              : action === 'repair_confirmation' ? result?.status === 'applied' && result.payment_id === descriptor.body.paymentId && result.transfer_id === descriptor.body.transferId
              : result?.status === 'configured' && typeof result.enabled === 'boolean'
                && result.enabled === (action === 'enroll' || action === 'enable');
        } catch { /* A request outcome may be unknown. Refresh; never retry it automatically. */ }
        if (!active.current || operation.current !== prepared) return;
        setReason(''); setEvidence(''); setAcceptance('');
        const verified = await refresh();
        if (!active.current || operation.current !== prepared) return;
        if (acknowledged && verified) setMessage('Operation acknowledged. Review the refreshed status.');
        else if (refused) setMessage('The test operation was refused. Verify your authorization, the test shop’s payout eligibility, provider setup and evidence before restarting.');
        else setMessage('Operation could not be confirmed. Review the current status before taking another action.');
        finish();
      },
    };
    operation.current = prepared;
    try {
      await stepUp.execute({
        actionType: descriptor.actionType, targetId: descriptor.targetId, params: descriptor.params,
        description: descriptor.description, onAuthorized: prepared.authorize,
      });
    } catch {
      if (active.current && operation.current === prepared) {
        setMessage('Fresh authorization could not be prepared. Start the operation again.');
        finish();
        reset();
      }
    }
  }

  async function checkProvider() {
    if (!status?.configuredBusiness || status.configuredIntegration === null || loading || operation.current || checkingProvider.current) return;
    const expected = status;
    const version = readVersion.current;
    checkingProvider.current = true;
    setProbing(true);
    setProviderObservation(null);
    setProviderMessage('');
    try {
      const response = await adminApiGet(`${ENDPOINT}?check=provider-readiness`);
      const observed = parseProviderObservation(await response.json());
      if (!active.current || readVersion.current !== version) return;
      if (!observed || (observed.result === 'unverified' ? response.status !== 503 : !response.ok)) {
        setProviderMessage('Test provider availability could not be verified. Check staging setup and try again.');
        return;
      }
      if (observed.businessId !== expected.configuredBusiness || observed.integrationId !== expected.configuredIntegration) {
        await refresh();
        if (active.current) setProviderMessage('Test provider identity changed. Review the refreshed status and check again.');
        return;
      }
      setProviderObservation(observed);
    } catch {
      if (active.current && readVersion.current === version) {
        setProviderMessage('Test provider availability could not be verified. Check staging setup and try again.');
      }
    } finally {
      if (active.current) {
        checkingProvider.current = false;
        setProbing(false);
      }
    }
  }

  async function verify(code: string) {
    const prepared = operation.current;
    if (!prepared || verificationInProgress.current || !stepUp.state.stepUpId) return;
    verificationInProgress.current = true;
    try { await stepUp.submitCode(code, prepared.authorize, () => active.current && operation.current === prepared); }
    finally { verificationInProgress.current = false; }
  }

  const actions: { id: Action; label: string }[] = [
    { id: 'configure', label: 'Record provider test certification' },
    { id: 'enroll', label: 'Enroll test shop' },
    { id: 'remove', label: 'Remove test shop' },
    { id: 'enable', label: 'Enable test rollout' },
    { id: 'pause', label: 'Pause test rollout' },
  ];
  const locked = loading || pending || probing;
  const inputClass = 'mt-1 block w-full rounded-lg border px-3 py-2 text-sm dark:bg-gray-900 disabled:opacity-50';

  return (
    <section className="mb-6 rounded-xl border border-amber-200 bg-white p-4 dark:bg-gray-900 sm:p-6" aria-labelledby="titan-test-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="titan-test-title" className="text-lg font-semibold">Titan test pilot</h2>
          <p className="text-sm text-amber-700 dark:text-amber-300">Staging only · Test funds</p>
        </div>
        <button ref={refreshButton} type="button" disabled={locked} onClick={() => { setMessage(''); void refresh(); }} className="rounded-lg border px-3 py-2 text-sm disabled:opacity-50">Refresh Titan status</button>
      </div>
      {loading && <p role="status" className="mt-3 text-sm">Loading Titan status…</p>}
      {unavailable && <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-300">Titan status unavailable. Refresh before making changes.</p>}
      {status && <>
        <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
          <div><dt className="text-gray-500">Configured test shop</dt><dd className="break-all">{status.configuredBusiness ?? 'Unavailable'}</dd></div>
          <div><dt className="text-gray-500">Configured test integration</dt><dd>{status.configuredIntegration ?? 'Unavailable'}</dd></div>
          <div><dt className="text-gray-500">Recorded test shop</dt><dd className="break-all">{status.recordedBusiness ?? 'Not recorded'}</dd></div>
          <div><dt className="text-gray-500">Recorded test integration</dt><dd>{status.recordedIntegration ?? 'Not recorded'}</dd></div>
          <ChoiceStatus label="Versioned fee policy ready" value={status.feeReady} />
          <ChoiceStatus label="Provider test certification recorded" value={status.certified} />
          <ChoiceStatus label="Test shop enrolled" value={status.enrolled} />
          <ChoiceStatus label="Test rollout enabled" value={status.enabled} />
          <ChoiceStatus label="Acceptance recorded" value={status.accepted} />
          <ChoiceStatus label="Refund dispatch certified" value={status.refundsCertified} />
          <div><dt className="text-gray-500">Live activation</dt><dd className="font-medium">Blocked</dd></div>
          <div><dt className="text-gray-500">Live blockers</dt><dd>{status.blockers.join(', ') || 'None listed'}</dd></div>
          <div><dt className="text-gray-500">Review items loaded (up to 100)</dt><dd>{status.reviewCount}</dd></div>
        </dl>
        {!status.feeReady && <p className="mt-3 text-sm text-amber-700 dark:text-amber-300">Versioned fee policy could not be verified. Configure, enroll and enable operations are unavailable.</p>}
        {(!status.configuredBusiness || status.configuredIntegration === null) && <p className="mt-3 text-sm text-amber-700 dark:text-amber-300">Test configuration is unavailable. Complete the approved staging setup before recording certification or enabling the rollout.</p>}
        {status.recordedBusiness && (status.recordedBusiness !== status.configuredBusiness || status.recordedIntegration !== status.configuredIntegration) && <p className="mt-3 text-sm text-amber-700 dark:text-amber-300">Configured and recorded test identities differ. Enrollment and activation are unavailable.</p>}
        <div className="mt-4 rounded-lg border border-gray-200 p-3 text-sm dark:border-gray-700">
          <button type="button" disabled={locked || !status.configuredBusiness || status.configuredIntegration === null}
            onClick={() => void checkProvider()} className="rounded-lg border px-3 py-2 text-sm font-medium disabled:opacity-50">Check test provider availability</button>
          {probing && <p role="status" className="mt-2">Checking the isolated test provider…</p>}
          {providerMessage && <p role="alert" className="mt-2 text-amber-700 dark:text-amber-300">{providerMessage}</p>}
          {providerObservation && <div role="status" className="mt-3 space-y-1">
            <p className="font-medium">{providerObservation.result === 'available' ? 'Test provider availability observed'
              : providerObservation.result === 'not_available' ? 'Test identity verified. Provider unavailable' : 'Test provider identity or availability could not be verified'}</p>
            <p className="break-all">Test shop {providerObservation.businessId} · Integration {providerObservation.integrationId} · Domain test</p>
            <p className="text-gray-500">Checked at {providerObservation.checkedAt} (UTC)</p>
            <p className="text-gray-500">Record certification separately after reviewing all required evidence.</p>
          </div>}
        </div>
        <p className="mt-4 text-sm text-gray-500">Record evidence only after the provider test has been verified. Enable the test rollout only after the test acceptance is approved.</p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="text-sm sm:col-span-2">Reason
            <input className={inputClass} value={reason} onChange={event => setReason(event.target.value)} maxLength={500} disabled={locked} />
          </label>
          <label className="text-sm">Provider evidence SHA-256
            <input className={inputClass} value={evidence} onChange={event => setEvidence(event.target.value)} maxLength={64} disabled={locked} autoComplete="off" spellCheck={false} />
          </label>
          <label className="text-sm">Approved acceptance SHA-256
            <input className={inputClass} value={acceptance} onChange={event => setAcceptance(event.target.value)} maxLength={64} disabled={locked} autoComplete="off" spellCheck={false} />
          </label>
        </div>
        {status.heldRecovery && <div className="mt-4 rounded-lg border border-amber-200 p-3 text-sm">
          <h3 className="font-medium">Original held test transfer</h3>
          <dl className="mt-2 grid gap-2 sm:grid-cols-2">
            <div><dt>Transfer</dt><dd className="break-all">{status.heldRecovery.transferId}</dd></div>
            <div><dt>Original order</dt><dd className="break-all">{status.heldRecovery.orderId}</dd></div>
            <div><dt>Amount</dt><dd>{new Intl.NumberFormat('en-NG', {style:'currency', currency:'NGN'}).format(status.heldRecovery.amountKobo / 100)}</dd></div>
            <div><dt>Recovery status</dt><dd>{status.heldRecovery.grantState ?? 'Awaiting authorization'}</dd></div>
          </dl>
          <div className="mt-3 flex flex-wrap gap-2">
            {(['authorize_held', 'reconcile_held'] as const).map(action => <button key={action} type="button"
              disabled={locked || !actionAvailable(status, action) || reason.trim().length < 3 || reason.trim().length > 500}
              onClick={event => void begin(action, event.currentTarget)}
              className="rounded-lg border px-3 py-2 font-medium disabled:opacity-50">
              {action === 'authorize_held' ? 'Authorize held test recovery' : 'Reconcile original test transfer'}
            </button>)}
          </div>
        </div>}
        {status.confirmationRepair && <div className="mt-4 rounded-lg border border-amber-200 p-3 text-sm">
          <h3 className="font-medium">Original finalized test payment confirmation</h3>
          <dl className="mt-2 grid gap-2 sm:grid-cols-2">
            <div><dt>Payment</dt><dd className="break-all">{status.confirmationRepair.paymentId}</dd></div>
            <div><dt>Repair status</dt><dd>{status.confirmationRepair.state}</dd></div>
          </dl>
          <button type="button" className="mt-3 rounded-lg border px-3 py-2 font-medium disabled:opacity-50"
            disabled={locked || !actionAvailable(status, 'repair_confirmation') || reason.trim().length < 3 || reason.trim().length > 500}
            onClick={event => void begin('repair_confirmation', event.currentTarget)}>
            Repair original test confirmation
          </button>
        </div>}
        <div className="mt-4 flex flex-wrap gap-2">
          {actions.map(action => <button key={action.id} type="button" disabled={locked || !describeOperation(status, action.id, reason.replace(/^ +| +$/g, ''), evidence.trim(), acceptance.trim())}
            onClick={event => void begin(action.id, event.currentTarget)} className="rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium hover:bg-gray-50 disabled:opacity-50 dark:hover:bg-gray-800">{action.label}</button>)}
        </div>
      </>}
      {message && <p role="status" className="mt-3 text-sm">{message}</p>}
      <StepUpDialog open={pending && (stepUp.state.phase === 'awaiting-code' || stepUp.state.phase === 'verifying')}
        description={stepUp.state.description} method={stepUp.state.method}
        error={stepUp.state.error ? (stepUp.state.stepUpId ? 'Authorization failed. Please try again or cancel.' : 'Authorization expired. Cancel and start again.') : ''}
        loading={stepUp.state.phase === 'verifying'} onSubmit={code => void verify(code)}
        onCancel={() => { finish(); reset(); }} />
    </section>
  );
}
