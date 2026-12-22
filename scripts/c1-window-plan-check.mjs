import { readFileSync } from 'node:fs';

import { isDirectRun } from './direct-run.mjs';

// Reads `terraform show -json <plan>` for the C1 internal-test run module and
// says whether the plan has the shape an approved window expects. A window
// only swaps images and the stage1/c6 environment: it updates Cloud Run
// services and scheduler jobs in place, and may create only the resources the
// approval names. Anything else — a delete or replace, an IAM change, a new
// resource nobody approved, a scheduler left unpaused, a staff step-up
// variable, a service reporting a source SHA other than the frozen one, a new
// source SHA on an unchanged image — is a stop. It prints addresses and reasons only, never attribute values: the
// plan JSON stays in the private folder.

export const PLAN_CHECK_USAGE =
  'Usage: node scripts/c1-window-plan-check.mjs <plan.json> [--allow-create <address>]... [--expect-sha <40-hex>] [--allow-unpaused <address>]...';

export const UPDATABLE_TYPES = Object.freeze([
  'google_cloud_run_v2_service',
  'google_cloud_scheduler_job'
]);
export const FORBIDDEN_ENV_PREFIXES = Object.freeze(['STAFF_STEP_UP_']);
export const SOURCE_SHA_ENV = 'INTERNAL_TEST_SOURCE_SHA';

// Calendar sync can be switched off, so its service is not required.
const REQUIRED_SERVICES = Object.freeze([
  'google_cloud_run_v2_service.api',
  'google_cloud_run_v2_service.worker'
]);
// Not IAM resources, but they decide who can reach a service.
const EXPOSURE_FIELDS = Object.freeze(['ingress', 'invoker_iam_disabled']);

const IAM_TYPE = /(^|_)iam(_|$)/;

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
    }
  }
  return false;
}

export function evaluateC1WindowPlan(
  plan,
  { allowCreate = [], allowUnpaused = [], expectSha = null } = {}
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
  if (expectSha !== null) {
    for (const required of REQUIRED_SERVICES) {
      if (
        !resourceChanges.some((rc) =>
          [required, `${required}[0]`].includes(rc?.address)
        )
      )
        findings.push(
          `${required}: not in the plan, so its source SHA cannot be checked`
        );
    }
  }

  for (const rc of resourceChanges) {
    const address = String(rc?.address ?? '<unknown>');
    const type = String(rc?.type ?? '');
    const actions = rc?.change?.actions ?? [];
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
      for (const name of names) {
        if (FORBIDDEN_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) {
          findings.push(
            `${address}: sets ${name}; step-up stays off this window`
          );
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

export function parsePlanCheckArgs(argv) {
  const options = { allowCreate: [], allowUnpaused: [], expectSha: null };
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
