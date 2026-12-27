import { readFileSync } from 'node:fs';

import {
  DEFAULT_FIRESTORE_DATABASE_ID,
  firestoreDatabaseId
} from '../packages/domain/src/firestore-database.node.ts';
import { isDirectRun } from './direct-run.mjs';
import {
  ISOLATED_C1_PROJECT_ID,
  ISOLATED_C1_REGION
} from './internal-test-c1-identity.mjs';

// Reads `terraform show -json <plan>` for the C1 internal-test run module and
// says whether the plan has the shape an approved window expects. A window
// only swaps images and the stage1/c6 environment: it updates Cloud Run
// services and scheduler jobs in place, and may create only the resources the
// approval names. Anything else — a delete or replace, an IAM change, a new
// resource nobody approved, a scheduler left unpaused, a staff step-up
// variable, another Firestore database, a service reporting a source SHA other
// than the frozen one, a new source SHA on an unchanged image — is a stop. It prints addresses and reasons
// only, never attribute values: the plan JSON stays in the private folder.
//
// Two IAM grants, the step-up state (docs/runbooks/staff-step-up.md) and the
// database (docs/runbooks/backup-and-restore.md, 4.3.1) can be approved by name,
// and only in the exact shape written here. Any of the four needs a plan of the
// registered test project: a plan that ran in another one agrees with itself
// everywhere.

export const PLAN_CHECK_USAGE =
  'Usage: node scripts/c1-window-plan-check.mjs <plan.json> [--allow-create <address>]... [--expect-sha <40-hex>] [--allow-unpaused <address>]... [--expect-step-up <firebase|server>:<open|closed>] [--allow-kms-iam-create <address>]... [--allow-backup-viewer-iam-create <address>]... [--expect-database <database id|default>]';

export const UPDATABLE_TYPES = Object.freeze([
  'google_cloud_run_v2_service',
  'google_cloud_scheduler_job'
]);
export const FORBIDDEN_ENV_PREFIXES = Object.freeze(['STAFF_STEP_UP_']);
export const SOURCE_SHA_ENV = 'INTERNAL_TEST_SOURCE_SHA';
export const DATABASE_ENV = 'FIRESTORE_DATABASE_ID';
/** What --expect-database calls (default): no service has the variable. */
const DEFAULT_DATABASE = 'default';
/** Fixed for good: Cloud KMS never lets the name of a deleted key be used again. */
export const STEP_UP_KEY_RING = 'c1-staff-step-up';
export const STEP_UP_KEY = 'authenticator-secrets';

// Calendar sync can be switched off, so its service is not required.
const REQUIRED_SERVICES = Object.freeze([
  'google_cloud_run_v2_service.api',
  'google_cloud_run_v2_service.worker'
]);
// Not IAM resources, but they decide who can reach a service.
const EXPOSURE_FIELDS = Object.freeze(['ingress', 'invoker_iam_disabled']);

const IAM_TYPE = /(^|_)iam(_|$)/;
const API_SERVICE = 'google_cloud_run_v2_service.api';
const isApiService = (address) =>
  [API_SERVICE, `${API_SERVICE}[0]`].includes(address);

export const STEP_UP_KEY_NAME = `projects/${ISOLATED_C1_PROJECT_ID}/locations/${ISOLATED_C1_REGION}/keyRings/${STEP_UP_KEY_RING}/cryptoKeys/${STEP_UP_KEY}`;

/** The three step-up values the approved state puts on the API service. */
const stepUpEnvOf = ({ mode, enrollment }) => ({
  STAFF_STEP_UP_MODE: mode,
  STAFF_STEP_UP_ENROLLMENT: enrollment === 'open' ? 'true' : 'false',
  STAFF_STEP_UP_KMS_KEY: STEP_UP_KEY_NAME
});

function stepUpFindings(address, service, approved) {
  const { names, values } = envOf(service);
  return Object.entries(approved)
    .filter(
      ([name, value]) =>
        values[name] !== value || names.filter((n) => n === name).length !== 1
    )
    .map(([name]) => `${address}: ${name} is not the approved value`);
}

/** null: no variable, so (default). undefined: the plan does not say which. */
function databaseOf(service) {
  const { names, values } = envOf(service);
  const given = names.filter((name) => name === DATABASE_ENV).length;
  if (given === 0) return null;
  return given === 1 ? values[DATABASE_ENV] : undefined;
}

/**
 * Losing the variable sends a service back to (default), and a service that
 * differs from the others splits the data over two databases.
 */
function databaseFindings({ address, change }, expected) {
  const after = databaseOf(change?.after);
  if (expected !== null)
    return after === (expected === DEFAULT_DATABASE ? null : expected)
      ? []
      : [`${address}: ${DATABASE_ENV} is not the approved value`];
  return after !== undefined && after === databaseOf(change?.before)
    ? []
    : [`${address}: changes ${DATABASE_ENV}`];
}

/**
 * The only IAM changes a window may approve: a new grant of one role to one
 * account, at an address the approval names. A value unknown at plan time does
 * not match, so it stays a stop.
 */
function isApprovedGrant(rc, { allowKmsIam, allowBackupViewerIam }) {
  const { actions, after } = rc.change;
  const isNewGrant = (type, role, account) =>
    rc.type === type &&
    actions.join() === 'create' &&
    after?.role === role &&
    after.member ===
      `serviceAccount:${account}@${ISOLATED_C1_PROJECT_ID}.iam.gserviceaccount.com`;
  return (
    (allowKmsIam.includes(rc.address) &&
      isNewGrant(
        'google_kms_crypto_key_iam_member',
        'roles/cloudkms.cryptoKeyEncrypterDecrypter',
        'internal-test-api'
      ) &&
      after.crypto_key_id === STEP_UP_KEY_NAME) ||
    (allowBackupViewerIam.includes(rc.address) &&
      isNewGrant(
        'google_project_iam_member',
        'roles/datastore.backupsViewer',
        'internal-test-outbox'
      ) &&
      after.project === ISOLATED_C1_PROJECT_ID)
  );
}

function imagesOf(service) {
  return (service?.template ?? [])
    .flatMap((template) => template?.containers ?? [])
    .map((container) => container?.image ?? null)
    .join();
}

function envOf(service) {
  const templates = service?.template ?? [];
  const names = [];
  const values = {};
  for (const template of templates) {
    for (const container of template?.containers ?? []) {
      for (const env of container?.env ?? []) {
        if (typeof env?.name !== 'string') continue;
        names.push(env.name);
        if (typeof env.value === 'string') values[env.name] = env.value;
      }
    }
  }
  return { names, values };
}

function envUnknown(afterUnknown) {
  if (afterUnknown?.template === true) return true;
  for (const template of afterUnknown?.template ?? []) {
    if (template === true || template?.containers === true) return true;
    for (const container of template?.containers ?? []) {
      if (container === true || container?.env === true) return true;
      if ((container?.env || []).some((env) => env?.name === true)) return true;
    }
  }
  return false;
}

export function evaluateC1WindowPlan(
  plan,
  {
    allowCreate = [],
    allowUnpaused = [],
    allowKmsIam = [],
    allowBackupViewerIam = [],
    expectSha = null,
    expectStepUp = null,
    expectDatabase = null
  } = {}
) {
  const findings = [];
  const counts = { add: 0, change: 0, destroy: 0 };
  const changed = [];

  const resourceChanges = plan?.resource_changes;
  if (!Array.isArray(resourceChanges)) {
    return {
      ok: false,
      counts,
      changed,
      findings: [
        'plan JSON has no resource_changes; pass `terraform show -json` output'
      ]
    };
  }

  if (plan.errored === true)
    findings.push('terraform marked this plan as errored; it is incomplete');
  const checked = [
    ...(expectSha === null ? [] : ['source SHA']),
    ...(expectDatabase === null ? [] : ['database'])
  ];
  for (const required of REQUIRED_SERVICES) {
    if (
      !resourceChanges.some((rc) =>
        [required, `${required}[0]`].includes(rc?.address)
      )
    )
      findings.push(
        ...checked.map(
          (what) =>
            `${required}: not in the plan, so its ${what} cannot be checked`
        )
      );
  }

  const apiService = resourceChanges.find((rc) => isApiService(rc?.address));
  const approvesByName =
    expectStepUp !== null ||
    expectDatabase !== null ||
    allowKmsIam.length + allowBackupViewerIam.length > 0;
  if (
    approvesByName &&
    apiService?.change?.after?.project !== ISOLATED_C1_PROJECT_ID
  )
    findings.push(
      `${API_SERVICE}: not in the plan as a service of the registered test project, so step-up, database and IAM changes cannot be approved`
    );
  const approvedStepUp = expectStepUp === null ? {} : stepUpEnvOf(expectStepUp);
  if (expectStepUp !== null && apiService !== undefined)
    findings.push(
      ...stepUpFindings(
        apiService.address,
        apiService.change?.after,
        approvedStepUp
      )
    );

  for (const rc of resourceChanges) {
    const address = String(rc?.address ?? '<unknown>');
    const type = String(rc?.type ?? '');
    const actions = rc?.change?.actions ?? [];
    if (type === 'google_cloud_run_v2_service' && !actions.includes('delete'))
      findings.push(...databaseFindings(rc, expectDatabase));
    if (
      actions.length === 0 ||
      actions.every((a) => a === 'no-op' || a === 'read')
    ) {
      if (
        expectSha !== null &&
        type === 'google_cloud_run_v2_service' &&
        envOf(rc?.change?.after).values[SOURCE_SHA_ENV] !== expectSha
      )
        findings.push(`${address}: ${SOURCE_SHA_ENV} is not the frozen SHA`);
      continue;
    }

    const creates = actions.includes('create');
    const deletes = actions.includes('delete');
    if (creates) counts.add += 1;
    if (deletes) counts.destroy += 1;
    if (actions.includes('update')) counts.change += 1;
    changed.push(`${actions.join('+')} ${address}`);

    if (deletes) {
      findings.push(
        `${address}: ${creates ? 'replace' : 'delete'} is never part of a window plan`
      );
      continue;
    }
    const unexpected = actions.filter((a) => a !== 'create' && a !== 'update');
    if (unexpected.length > 0) {
      // e.g. `forget` (a `removed` block): only in-place updates and the
      // approved creates belong in a window.
      findings.push(
        `${address}: ${unexpected.join('+')} is never part of a window plan`
      );
      continue;
    }
    if (IAM_TYPE.test(type)) {
      if (!isApprovedGrant(rc, { allowKmsIam, allowBackupViewerIam }))
        findings.push(`${address}: IAM change`);
      continue;
    }
    if (creates && !allowCreate.includes(address)) {
      findings.push(`${address}: create not named by --allow-create`);
      continue;
    }
    if (!creates && !UPDATABLE_TYPES.includes(type)) {
      findings.push(`${address}: update of ${type} is outside a window plan`);
      continue;
    }

    const after = rc?.change?.after ?? {};
    if (type === 'google_cloud_run_v2_service') {
      if (envUnknown(rc?.change?.after_unknown)) {
        findings.push(
          `${address}: environment is unknown at plan time and cannot be checked`
        );
      }
      const { names, values } = envOf(after);
      const isStepUp = (name) =>
        FORBIDDEN_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
      // On the API service the approved names were compared above.
      const approved = isApiService(address) ? Object.keys(approvedStepUp) : [];
      for (const name of names) {
        if (isStepUp(name) && !approved.includes(name)) {
          findings.push(
            `${address}: sets ${name}; step-up stays off this window`
          );
        }
      }
      // Losing a value is a change too: without a mode the API goes back to the
      // Firebase check.
      for (const name of envOf(rc?.change?.before).names) {
        if (
          isStepUp(name) &&
          !names.includes(name) &&
          !approved.includes(name)
        ) {
          findings.push(`${address}: drops ${name}`);
        }
      }
      if (expectSha !== null && values[SOURCE_SHA_ENV] !== expectSha) {
        findings.push(`${address}: ${SOURCE_SHA_ENV} is not the frozen SHA`);
      }
      if (creates) {
        if (after.invoker_iam_disabled === true)
          findings.push(`${address}: changes invoker_iam_disabled`);
      } else {
        const before = rc?.change?.before ?? {};
        if (
          envOf(before).values[SOURCE_SHA_ENV] !== values[SOURCE_SHA_ENV] &&
          imagesOf(before) === imagesOf(after)
        ) {
          findings.push(
            `${address}: ${SOURCE_SHA_ENV} changes but the image does not`
          );
        }
        for (const field of EXPOSURE_FIELDS) {
          // Unset and false mean the same.
          if ((before[field] || null) !== (after[field] || null))
            findings.push(`${address}: changes ${field}`);
        }
      }
    }
    if (
      type === 'google_cloud_scheduler_job' &&
      after.paused !== true &&
      !allowUnpaused.includes(address)
    ) {
      findings.push(`${address}: scheduler would not be paused`);
    }
  }

  return { ok: findings.length === 0, counts, changed, findings };
}

/** The names the services accept, but for (default), which no plan writes. */
function isDatabaseName(name) {
  try {
    return firestoreDatabaseId(name) !== DEFAULT_FIRESTORE_DATABASE_ID;
  } catch {
    return false;
  }
}

export function parsePlanCheckArgs(argv) {
  const options = {
    allowCreate: [],
    allowUnpaused: [],
    allowKmsIam: [],
    allowBackupViewerIam: [],
    expectSha: null,
    expectStepUp: null,
    expectDatabase: null
  };
  let planPath = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === '--allow-create' && next) {
      options.allowCreate.push(next);
      index += 1;
    } else if (arg === '--allow-unpaused' && next) {
      options.allowUnpaused.push(next);
      index += 1;
    } else if (arg === '--allow-kms-iam-create' && next) {
      options.allowKmsIam.push(next);
      index += 1;
    } else if (arg === '--allow-backup-viewer-iam-create' && next) {
      options.allowBackupViewerIam.push(next);
      index += 1;
    } else if (arg === '--expect-step-up' && next) {
      const [, mode, enrollment] =
        /^(firebase|server):(open|closed)$/.exec(next) ?? [];
      if (mode === undefined) return null;
      options.expectStepUp = { mode, enrollment };
      index += 1;
    } else if (arg === '--expect-database' && next) {
      if (!isDatabaseName(next)) return null;
      options.expectDatabase = next;
      index += 1;
    } else if (arg === '--expect-sha' && next) {
      if (!/^[a-f0-9]{40}$/.test(next)) return null;
      options.expectSha = next;
      index += 1;
    } else if (!arg.startsWith('--') && planPath === null) {
      planPath = arg;
    } else {
      return null;
    }
  }
  return planPath === null ? null : { planPath, options };
}

export function runC1WindowPlanCheckCli({
  argv,
  readFile = (file) => readFileSync(file, 'utf8'),
  stdout = process.stdout,
  stderr = process.stderr
}) {
  const parsed = parsePlanCheckArgs(argv);
  if (parsed === null) {
    stderr.write(`${PLAN_CHECK_USAGE}\n`);
    return 2;
  }
  let plan;
  try {
    plan = JSON.parse(readFile(parsed.planPath));
  } catch (error) {
    // JSON.parse messages quote the text around a bad token; print the kind only.
    stderr.write(`Cannot read plan JSON (${error?.name ?? 'Error'}).\n`);
    return 2;
  }
  const result = evaluateC1WindowPlan(plan, parsed.options);
  const summary = `${result.counts.add} to add, ${result.counts.change} to change, ${result.counts.destroy} to destroy`;
  const out = result.ok ? stdout : stderr;
  out.write(`C1 window plan ${result.ok ? 'PASS' : 'STOP'}: ${summary}\n`);
  for (const line of result.changed) out.write(`  ${line}\n`);
  for (const finding of result.findings) out.write(`  STOP ${finding}\n`);
  return result.ok ? 0 : 1;
}

if (isDirectRun(import.meta.url)) {
  process.exit(runC1WindowPlanCheckCli({ argv: process.argv.slice(2) }));
}
