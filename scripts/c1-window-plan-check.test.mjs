import { describe, expect, it } from 'vitest';

import {
  evaluateC1WindowPlan,
  parsePlanCheckArgs,
  runC1WindowPlanCheckCli
} from './c1-window-plan-check.mjs';

const FROZEN = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

const OLD = 'c'.repeat(40);

function state(image, env, extra = {}) {
  return {
    ingress: 'INGRESS_TRAFFIC_ALL',
    template: [{ containers: [{ image, env: structuredClone(env) }] }],
    ...extra
  };
}

function service(address, env, actions = ['update']) {
  return {
    address,
    type: 'google_cloud_run_v2_service',
    change: {
      actions,
      before: state('registry/app@sha256:old', [
        { name: 'INTERNAL_TEST_SOURCE_SHA', value: OLD }
      ]),
      after: state('registry/app@sha256:new', env)
    }
  };
}

function scheduler(address, paused, actions = ['update']) {
  return {
    address,
    type: 'google_cloud_scheduler_job',
    change: { actions, after: { paused } }
  };
}

// The 12/9 and 12/14 window plans (0 to add, 4 to change, 0 to destroy).
function windowPlan(sha = FROZEN) {
  const env = [
    { name: 'INTERNAL_TEST_SOURCE_SHA', value: sha },
    { name: 'INTERNAL_TEST_BOOKING_ENABLED', value: 'true' },
    { name: 'CALENDAR_PILOT_MANAGER_EMAILS', value_source: [{}] }
  ];
  return {
    resource_changes: [
      service('google_cloud_run_v2_service.api[0]', env),
      service('google_cloud_run_v2_service.worker[0]', env),
      service('google_cloud_run_v2_service.calendar_sync["enabled"]', env),
      scheduler('google_cloud_scheduler_job.calendar_sync["enabled"]', true),
      scheduler('google_cloud_scheduler_job.outbox_drain[0]', true, ['no-op']),
      {
        address: 'google_service_account.api[0]',
        type: 'google_service_account',
        change: { actions: ['no-op'], after: {} }
      }
    ]
  };
}

const INVARIANTS = 'google_cloud_scheduler_job.calendar_invariants[0]';

describe('evaluateC1WindowPlan', () => {
  it('passes the image-and-environment window shape', () => {
    const result = evaluateC1WindowPlan(windowPlan(), { expectSha: FROZEN });
    expect(result.ok).toBe(true);
    expect(result.counts).toEqual({ add: 0, change: 4, destroy: 0 });
    expect(result.changed).toHaveLength(4);
  });

  it('allows only the creates the approval names, and they must stay paused', () => {
    const plan = windowPlan();
    plan.resource_changes.push(scheduler(INVARIANTS, true, ['create']));
    expect(evaluateC1WindowPlan(plan).findings).toEqual([
      `${INVARIANTS}: create not named by --allow-create`
    ]);
    const allowed = evaluateC1WindowPlan(plan, { allowCreate: [INVARIANTS] });
    expect(allowed.ok).toBe(true);
    expect(allowed.counts).toEqual({ add: 1, change: 4, destroy: 0 });

    plan.resource_changes.at(-1).change.after.paused = false;
    expect(
      evaluateC1WindowPlan(plan, { allowCreate: [INVARIANTS] }).findings
    ).toEqual([`${INVARIANTS}: scheduler would not be paused`]);
    expect(
      evaluateC1WindowPlan(plan, {
        allowCreate: [INVARIANTS],
        allowUnpaused: [INVARIANTS]
      }).ok
    ).toBe(true);
  });

  it('stops on delete, replace and any IAM change', () => {
    const plan = windowPlan();
    plan.resource_changes.push(
      scheduler('google_cloud_scheduler_job.outbox_drain[0]', true, ['delete']),
      service('google_cloud_run_v2_service.api[1]', [], ['delete', 'create']),
      {
        address: 'google_cloud_run_v2_service_iam_member.api_hosting_invoke[0]',
        type: 'google_cloud_run_v2_service_iam_member',
        change: { actions: ['update'], after: {} }
      },
      {
        address: 'google_project_iam_member.api_firestore[0]',
        type: 'google_project_iam_member',
        change: { actions: ['create'], after: {} }
      }
    );
    const result = evaluateC1WindowPlan(plan, {
      allowCreate: ['google_project_iam_member.api_firestore[0]']
    });
    expect(result.ok).toBe(false);
    expect(result.findings).toEqual([
      'google_cloud_scheduler_job.outbox_drain[0]: delete is never part of a window plan',
      'google_cloud_run_v2_service.api[1]: replace is never part of a window plan',
      'google_cloud_run_v2_service_iam_member.api_hosting_invoke[0]: IAM change',
      'google_project_iam_member.api_firestore[0]: IAM change'
    ]);
    expect(result.counts.destroy).toBe(2);
  });

  it('stops on an update outside services and schedulers', () => {
    const plan = windowPlan();
    plan.resource_changes.push({
      address: 'google_secret_manager_secret.runtime["X"]',
      type: 'google_secret_manager_secret',
      change: { actions: ['update'], after: {} }
    });
    expect(evaluateC1WindowPlan(plan).findings).toEqual([
      'google_secret_manager_secret.runtime["X"]: update of google_secret_manager_secret is outside a window plan'
    ]);
  });

  it('stops when a service sets a staff step-up variable, naming it without its value', () => {
    const plan = windowPlan();
    plan.resource_changes[0].change.after.template[0].containers[0].env.push({
      name: 'STAFF_STEP_UP_MODE',
      value: 'enforce-secret-value'
    });
    const result = evaluateC1WindowPlan(plan);
    expect(result.findings).toEqual([
      'google_cloud_run_v2_service.api[0]: sets STAFF_STEP_UP_MODE; step-up stays off this window'
    ]);
    expect(result.findings.join('\n')).not.toContain('enforce-secret-value');
  });

  it('stops when a service reports a source SHA other than the frozen one', () => {
    const plan = windowPlan();
    plan.resource_changes[1].change.after.template[0].containers[0].env[0].value =
      OTHER;
    expect(evaluateC1WindowPlan(plan, { expectSha: FROZEN }).findings).toEqual([
      'google_cloud_run_v2_service.worker[0]: INTERNAL_TEST_SOURCE_SHA is not the frozen SHA'
    ]);
  });

  it('stops when the source SHA moves but the image does not', () => {
    const plan = windowPlan();
    const [api, worker] = plan.resource_changes;
    api.change.after.template[0].containers[0].image =
      'registry/app@sha256:old';
    // An image the plan does not show cannot prove that it changed.
    delete worker.change.after.template[0].containers[0].image;
    delete worker.change.before.template[0].containers[0].image;
    const { findings } = evaluateC1WindowPlan(plan, { expectSha: FROZEN });
    expect(findings).toEqual([
      'google_cloud_run_v2_service.api[0]: INTERNAL_TEST_SOURCE_SHA changes but the image does not',
      'google_cloud_run_v2_service.worker[0]: INTERNAL_TEST_SOURCE_SHA changes but the image does not'
    ]);
  });

  it('allows an environment-only update that keeps the source SHA', () => {
    const plan = windowPlan();
    for (const rc of plan.resource_changes.slice(0, 3))
      rc.change.before = structuredClone(rc.change.after);
    expect(evaluateC1WindowPlan(plan, { expectSha: FROZEN }).ok).toBe(true);
  });

  it('checks the frozen SHA on services the plan leaves alone', () => {
    const plan = windowPlan();
    const worker = plan.resource_changes[1];
    worker.change.actions = ['no-op'];
    worker.change.after = structuredClone(worker.change.before);
    expect(evaluateC1WindowPlan(plan, { expectSha: FROZEN }).findings).toEqual([
      'google_cloud_run_v2_service.worker[0]: INTERNAL_TEST_SOURCE_SHA is not the frozen SHA'
    ]);
    expect(evaluateC1WindowPlan(plan).ok).toBe(true);
  });

  it('needs the api and worker services when a frozen SHA is expected', () => {
    expect(
      evaluateC1WindowPlan({ resource_changes: [] }, { expectSha: FROZEN })
        .findings
    ).toEqual([
      'google_cloud_run_v2_service.api: not in the plan, so its source SHA cannot be checked',
      'google_cloud_run_v2_service.worker: not in the plan, so its source SHA cannot be checked'
    ]);
    // Calendar sync can be off, so its service may be absent.
    const plan = windowPlan();
    plan.resource_changes.splice(2, 2);
    expect(evaluateC1WindowPlan(plan, { expectSha: FROZEN }).ok).toBe(true);
  });

  it('stops on a plan that terraform marks as errored', () => {
    expect(
      evaluateC1WindowPlan({ ...windowPlan(), errored: true }).findings
    ).toEqual(['terraform marked this plan as errored; it is incomplete']);
  });

  it('stops when an update changes who can reach a service', () => {
    const plan = windowPlan();
    Object.assign(plan.resource_changes[0].change.after, {
      invoker_iam_disabled: true
    });
    Object.assign(plan.resource_changes[1].change.after, {
      ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY',
      // Unset and false mean the same.
      invoker_iam_disabled: false
    });
    expect(evaluateC1WindowPlan(plan).findings).toEqual([
      'google_cloud_run_v2_service.api[0]: changes invoker_iam_disabled',
      'google_cloud_run_v2_service.worker[0]: changes ingress'
    ]);
  });

  it('stops when an approved new service would skip the invoker check', () => {
    const plan = windowPlan();
    const address = 'google_cloud_run_v2_service.extra[0]';
    const extra = service(address, [], ['create']);
    extra.change.before = null;
    extra.change.after.invoker_iam_disabled = true;
    plan.resource_changes.push(extra);
    const allowCreate = [address];
    expect(evaluateC1WindowPlan(plan, { allowCreate }).findings).toEqual([
      `${address}: changes invoker_iam_disabled`
    ]);
    extra.change.after.invoker_iam_disabled = false;
    expect(evaluateC1WindowPlan(plan, { allowCreate }).ok).toBe(true);
  });

  it('refuses input that is not terraform show -json output', () => {
    expect(evaluateC1WindowPlan({}).ok).toBe(false);
  });

  it('stops on any action other than update or an approved create', () => {
    const plan = windowPlan();
    plan.resource_changes.push(
      service('google_cloud_run_v2_service.api[2]', [], ['forget']),
      scheduler(INVARIANTS, true, ['create', 'forget'])
    );
    const result = evaluateC1WindowPlan(plan, {
      allowCreate: [INVARIANTS],
      allowUnpaused: [INVARIANTS]
    });
    expect(result.findings).toEqual([
      'google_cloud_run_v2_service.api[2]: forget is never part of a window plan',
      `${INVARIANTS}: forget is never part of a window plan`
    ]);
  });

  it('stops when a service environment is unknown at plan time', () => {
    const plan = windowPlan();
    plan.resource_changes[0].change.after_unknown = {
      template: [{ containers: [{ env: true }] }]
    };
    plan.resource_changes[1].change.after_unknown = { template: true };
    expect(evaluateC1WindowPlan(plan).findings).toEqual([
      'google_cloud_run_v2_service.api[0]: environment is unknown at plan time and cannot be checked',
      'google_cloud_run_v2_service.worker[0]: environment is unknown at plan time and cannot be checked'
    ]);
    plan.resource_changes[0].change.after_unknown = {
      template: [{ containers: [{ env: [{ value: false }] }] }]
    };
    plan.resource_changes[1].change.after_unknown = {};
    expect(evaluateC1WindowPlan(plan).ok).toBe(true);
    expect(evaluateC1WindowPlan(null).findings[0]).toMatch(
      /no resource_changes/
    );
  });
});

describe('runC1WindowPlanCheckCli', () => {
  function run(argv, plan) {
    let out = '';
    let err = '';
    const code = runC1WindowPlanCheckCli({
      argv,
      readFile: () => (typeof plan === 'string' ? plan : JSON.stringify(plan)),
      stdout: { write: (chunk) => (out += chunk) },
      stderr: { write: (chunk) => (err += chunk) }
    });
    return { code, out, err };
  }

  it('prints a terraform-style summary and exits 0 on PASS', () => {
    const { code, out } = run(
      ['plan.json', '--expect-sha', FROZEN],
      windowPlan()
    );
    expect(code).toBe(0);
    expect(out).toMatch(
      /^C1 window plan PASS: 0 to add, 4 to change, 0 to destroy/
    );
  });

  it('exits 1 with STOP lines on a bad shape', () => {
    const { code, err } = run(
      ['plan.json', '--expect-sha', OTHER],
      windowPlan()
    );
    expect(code).toBe(1);
    expect(err).toMatch(/STOP google_cloud_run_v2_service\.api\[0\]/);
  });

  it('exits 2 on bad arguments or unreadable JSON', () => {
    expect(run([], windowPlan()).code).toBe(2);
    expect(run(['plan.json', '--expect-sha', 'short'], windowPlan()).code).toBe(
      2
    );
    expect(run(['plan.json', '--unknown'], windowPlan()).code).toBe(2);
    expect(run(['plan.json'], '{not json').code).toBe(2);
  });

  it('never echoes plan text from a JSON parse error', () => {
    const { code, err } = run(['plan.json'], '{"v":SUPERSECRETVALUE}');
    expect(code).toBe(2);
    expect(err).not.toContain('SUPERSECRET');
    expect(err).toMatch(/Cannot read plan JSON \(SyntaxError\)/);
  });

  it('parses repeated --allow-create and --allow-unpaused', () => {
    expect(
      parsePlanCheckArgs([
        'p.json',
        '--allow-create',
        'a',
        '--allow-create',
        'b',
        '--allow-unpaused',
        'c'
      ])
    ).toEqual({
      planPath: 'p.json',
      options: {
        allowCreate: ['a', 'b'],
        allowUnpaused: ['c'],
        expectSha: null
      }
    });
  });
});
