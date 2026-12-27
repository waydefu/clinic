import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  evaluateC1WindowPlan,
  parsePlanCheckArgs,
  runC1WindowPlanCheckCli
} from './c1-window-plan-check.mjs';
import { ISOLATED_C1_PROJECT_ID } from './internal-test-c1-identity.mjs';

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
    // A variable whose name is not known yet could be any of them.
    plan.resource_changes[1].change.after_unknown = {
      template: [{ containers: [{ env: [{}, { name: true }] }] }]
    };
    expect(evaluateC1WindowPlan(plan).findings).toEqual([
      'google_cloud_run_v2_service.worker[0]: environment is unknown at plan time and cannot be checked'
    ]);
    expect(evaluateC1WindowPlan(null).findings[0]).toMatch(
      /no resource_changes/
    );
  });
});

const PROJECT = ISOLATED_C1_PROJECT_ID;
const KEY = `projects/${PROJECT}/locations/asia-east1/keyRings/c1-staff-step-up/cryptoKeys/authenticator-secrets`;
const WRONG_PROJECT =
  'google_cloud_run_v2_service.api: not in the plan as a service of the registered test project, so step-up, database and IAM changes cannot be approved';
const account = (name, project = PROJECT) =>
  `serviceAccount:${name}@${project}.iam.gserviceaccount.com`;

/** A window plan whose API service carries the given step-up values. */
function stepUpPlan(values) {
  const plan = windowPlan();
  const api = plan.resource_changes[0].change;
  for (const service of [api.before, api.after]) service.project = PROJECT;
  for (const [name, value] of Object.entries(values))
    api.after.template[0].containers[0].env.push({ name, value });
  return plan;
}

const OPEN_FIREBASE = {
  STAFF_STEP_UP_MODE: 'firebase',
  STAFF_STEP_UP_ENROLLMENT: 'true',
  STAFF_STEP_UP_KMS_KEY: KEY
};

describe('the approved step-up state', () => {
  const API = 'google_cloud_run_v2_service.api[0]';
  const expectStepUp = { mode: 'firebase', enrollment: 'open' };

  it.each([
    ['firebase', 'open', 'true'],
    ['firebase', 'closed', 'false'],
    ['server', 'open', 'true'],
    ['server', 'closed', 'false']
  ])('passes %s:%s, and only when it is asked for', (mode, enrollment, on) => {
    const plan = stepUpPlan({
      ...OPEN_FIREBASE,
      STAFF_STEP_UP_MODE: mode,
      STAFF_STEP_UP_ENROLLMENT: on
    });
    expect(
      evaluateC1WindowPlan(plan, { expectStepUp: { mode, enrollment } })
        .findings
    ).toEqual([]);
    expect(evaluateC1WindowPlan(plan).findings).toHaveLength(3);
  });

  it.each([
    ['another mode', { STAFF_STEP_UP_MODE: 'server' }, 'STAFF_STEP_UP_MODE'],
    [
      'another enrollment',
      { STAFF_STEP_UP_ENROLLMENT: 'false' },
      'STAFF_STEP_UP_ENROLLMENT'
    ],
    [
      'a key in another project',
      { STAFF_STEP_UP_KMS_KEY: KEY.replace(PROJECT, 'project-beta-demo') },
      'STAFF_STEP_UP_KMS_KEY'
    ],
    [
      'another key',
      { STAFF_STEP_UP_KMS_KEY: `${KEY}_two` },
      'STAFF_STEP_UP_KMS_KEY'
    ],
    // What a secret reference, or a value unknown at plan time, looks like.
    [
      'a value it cannot read',
      { STAFF_STEP_UP_KMS_KEY: undefined },
      'STAFF_STEP_UP_KMS_KEY'
    ]
  ])('stops on %s, without printing it', (_name, change, name) => {
    const { findings } = evaluateC1WindowPlan(
      stepUpPlan({ ...OPEN_FIREBASE, ...change }),
      { expectStepUp }
    );
    expect(findings).toEqual([`${API}: ${name} is not the approved value`]);
  });

  it('stops when a value is missing, given twice, or new', () => {
    expect(
      evaluateC1WindowPlan(stepUpPlan({}), { expectStepUp }).findings
    ).toHaveLength(3);
    const plan = stepUpPlan({ ...OPEN_FIREBASE, STAFF_STEP_UP_OTHER: 'x' });
    plan.resource_changes[0].change.after.template[0].containers[0].env.unshift(
      { name: 'STAFF_STEP_UP_MODE', value: 'server' }
    );
    expect(evaluateC1WindowPlan(plan, { expectStepUp }).findings).toEqual([
      `${API}: STAFF_STEP_UP_MODE is not the approved value`,
      `${API}: sets STAFF_STEP_UP_OTHER; step-up stays off this window`
    ]);
  });

  it('reads the values of an API service the plan leaves alone', () => {
    const plan = stepUpPlan(OPEN_FIREBASE);
    plan.resource_changes[0].change.actions = ['no-op'];
    expect(evaluateC1WindowPlan(plan, { expectStepUp }).ok).toBe(true);
    expect(
      evaluateC1WindowPlan(plan, {
        expectStepUp: { mode: 'server', enrollment: 'open' }
      }).findings
    ).toEqual([`${API}: STAFF_STEP_UP_MODE is not the approved value`]);
  });

  it('never lets another service have them', () => {
    const plan = stepUpPlan(OPEN_FIREBASE);
    plan.resource_changes[1].change.after.template[0].containers[0].env.push({
      name: 'STAFF_STEP_UP_MODE',
      value: 'firebase'
    });
    expect(evaluateC1WindowPlan(plan, { expectStepUp }).findings).toEqual([
      'google_cloud_run_v2_service.worker[0]: sets STAFF_STEP_UP_MODE; step-up stays off this window'
    ]);
  });

  it('stops when the API service or its project is not in the plan', () => {
    const plan = stepUpPlan(OPEN_FIREBASE);
    delete plan.resource_changes[0].change.after.project;
    for (const resource_changes of [plan.resource_changes, []])
      expect(
        evaluateC1WindowPlan({ resource_changes }, { expectStepUp }).findings
      ).toContain(WRONG_PROJECT);
  });

  // A later window whose private variables lost them would go back to the
  // Firebase check without a word.
  it('stops when a window that says nothing about step-up drops it', () => {
    const plan = stepUpPlan(OPEN_FIREBASE);
    const { change } = plan.resource_changes[0];
    [change.before.template, change.after.template] = [
      change.after.template,
      change.before.template
    ];
    expect(evaluateC1WindowPlan(plan).findings).toEqual([
      `${API}: drops STAFF_STEP_UP_MODE`,
      `${API}: drops STAFF_STEP_UP_ENROLLMENT`,
      `${API}: drops STAFF_STEP_UP_KMS_KEY`
    ]);
  });
});

const SERVICES = [
  'google_cloud_run_v2_service.api[0]',
  'google_cloud_run_v2_service.worker[0]',
  'google_cloud_run_v2_service.calendar_sync["enabled"]'
];
const RESTORED = 'restore-synthetic';

/**
 * A window plan whose services open the given database before and after it.
 * null is what C1 runs today: the setting is empty and no service has the
 * variable (noop.tftest.hcl, default_database_declares_no_env).
 */
function databasePlan(from, to) {
  const plan = stepUpPlan({});
  for (const { type, change } of plan.resource_changes) {
    if (type !== 'google_cloud_run_v2_service') continue;
    for (const [side, value] of [
      [change.before, from],
      [change.after, to]
    ])
      if (value !== null)
        side.template[0].containers[0].env.push({
          name: 'FIRESTORE_DATABASE_ID',
          value
        });
  }
  return plan;
}

describe('the Firestore database', () => {
  const stops = (what, addresses = SERVICES) =>
    addresses.map((address) => `${address}: ${what}`);
  const CHANGES = 'changes FIRESTORE_DATABASE_ID';
  const NOT_APPROVED = 'FIRESTORE_DATABASE_ID is not the approved value';
  const envOfService = (plan, index) =>
    plan.resource_changes[index].change.after.template[0].containers[0].env;

  it('lets the next ordinary window through, with or without the option', () => {
    const plan = databasePlan(null, null);
    expect(evaluateC1WindowPlan(plan, { expectSha: FROZEN }).findings).toEqual(
      []
    );
    expect(
      evaluateC1WindowPlan(plan, { expectDatabase: 'default' }).findings
    ).toEqual([]);
    // After a switch, a window that keeps the restored database is ordinary.
    const switched = databasePlan(RESTORED, RESTORED);
    expect(evaluateC1WindowPlan(switched).findings).toEqual([]);
    expect(
      evaluateC1WindowPlan(switched, { expectDatabase: RESTORED }).findings
    ).toEqual([]);
  });

  it.each([
    ['set', null, RESTORED],
    ['dropped', RESTORED, null],
    ['changed', RESTORED, 'restore-other'],
    // What a value unknown at plan time looks like.
    ['unknown', RESTORED, undefined]
  ])('stops when it is %s and nobody asked for it', (_name, from, to) => {
    expect(evaluateC1WindowPlan(databasePlan(from, to)).findings).toEqual(
      stops(CHANGES)
    );
  });

  it('stops when one new service opens another database', () => {
    const plan = databasePlan(null, null);
    const { change } = plan.resource_changes[2];
    change.actions = ['create'];
    change.before = null;
    envOfService(plan, 2).push({
      name: 'FIRESTORE_DATABASE_ID',
      value: RESTORED
    });
    expect(
      evaluateC1WindowPlan(plan, { allowCreate: [SERVICES[2]] }).findings
    ).toEqual(stops(CHANGES, [SERVICES[2]]));
  });

  it('passes a switch and the way back only to the database that was named', () => {
    const there = databasePlan(null, RESTORED);
    const back = databasePlan(RESTORED, null);
    const check = (plan, expectDatabase) =>
      evaluateC1WindowPlan(plan, { expectDatabase }).findings;
    expect(check(there, RESTORED)).toEqual([]);
    expect(check(back, 'default')).toEqual([]);
    for (const [plan, name] of [
      [there, 'default'],
      [there, 'restore-other'],
      [back, RESTORED],
      [databasePlan(null, undefined), RESTORED],
      [databasePlan(null, undefined), 'default'],
      // "default" says that the variable is absent, not that it holds the word.
      [databasePlan(null, 'default'), 'default'],
      [databasePlan(null, '(default)'), 'default']
    ])
      expect(check(plan, name)).toEqual(stops(NOT_APPROVED));
  });

  it('stops when any service is left behind or left out', () => {
    for (const [index, address] of SERVICES.entries()) {
      const plan = databasePlan(null, RESTORED);
      envOfService(plan, index).pop();
      expect(
        evaluateC1WindowPlan(plan, { expectDatabase: RESTORED }).findings
      ).toEqual(stops(NOT_APPROVED, [address]));
      // Also a service that the plan does not touch.
      plan.resource_changes[index].change.actions = ['no-op'];
      expect(
        evaluateC1WindowPlan(plan, { expectDatabase: RESTORED }).findings
      ).toEqual(stops(NOT_APPROVED, [address]));
    }
    const plan = databasePlan(null, RESTORED);
    plan.resource_changes.splice(1, 1);
    expect(
      evaluateC1WindowPlan(plan, { expectDatabase: RESTORED }).findings
    ).toEqual([
      'google_cloud_run_v2_service.worker: not in the plan, so its database cannot be checked'
    ]);
  });

  it('stops when a service has it twice', () => {
    const plan = databasePlan(RESTORED, RESTORED);
    envOfService(plan, 0).unshift({
      name: 'FIRESTORE_DATABASE_ID',
      value: 'restore-other'
    });
    expect(evaluateC1WindowPlan(plan).findings).toEqual(
      stops(CHANGES, [SERVICES[0]])
    );
    expect(
      evaluateC1WindowPlan(plan, { expectDatabase: RESTORED }).findings
    ).toEqual(stops(NOT_APPROVED, [SERVICES[0]]));
  });
});

/** The plan-check commands of a runbook, as the words a shell would pass. */
const commandsOf = (runbook, placeholders) =>
  [
    ...readFileSync(
      new URL(`../docs/runbooks/${runbook}`, import.meta.url),
      'utf8'
    ).matchAll(/node scripts\/c1-window-plan-check\.mjs(.*?)```/gsu)
  ].map(([, text]) =>
    Object.entries({ '<計畫.json>': 'plan.json', ...placeholders })
      .reduce((line, [from, to]) => line.replace(from, to), text)
      .match(/'[^']*'|[^\s\\]+/gu)
      .map((word) => word.replaceAll("'", ''))
  );
const findingsOf = (command, plan) =>
  evaluateC1WindowPlan(plan, parsePlanCheckArgs(command).options).findings;

describe('section 4.3.1 of docs/runbooks/backup-and-restore.md', () => {
  const commands = commandsOf('backup-and-restore.md', {
    '<新 database 的名稱>': RESTORED
  });

  /** Only the database moves; step 1 also pauses the three schedules. */
  function switchPlan(from, to) {
    const plan = databasePlan(from, to);
    for (const { type, change } of plan.resource_changes)
      if (type === 'google_cloud_run_v2_service') {
        const [before] = change.before.template[0].containers;
        const [after] = change.after.template[0].containers;
        before.image = after.image;
        before.env[0] = structuredClone(after.env[0]);
      }
    plan.resource_changes.push(scheduler(INVARIANTS, true));
    return plan;
  }

  it('passes each command on its own plan, and neither on the other', () => {
    expect(commands).toHaveLength(2);
    const plans = [switchPlan(null, RESTORED), switchPlan(RESTORED, null)];
    for (const [step, command] of commands.entries()) {
      expect(findingsOf(command, plans[step])).toEqual([]);
      expect(findingsOf(command, plans[1 - step])).toHaveLength(3);
      expect(findingsOf(['plan.json'], plans[step])).toHaveLength(3);
    }
  });
});

describe('the approved IAM grants', () => {
  const kms = {
    address: 'google_kms_crypto_key_iam_member.step_up_api["enabled"]',
    type: 'google_kms_crypto_key_iam_member',
    option: 'allowKmsIam',
    after: {
      crypto_key_id: KEY,
      role: 'roles/cloudkms.cryptoKeyEncrypterDecrypter',
      member: account('internal-test-api')
    }
  };
  const viewer = {
    address: 'google_project_iam_member.worker_backups_viewer[0]',
    type: 'google_project_iam_member',
    option: 'allowBackupViewerIam',
    after: {
      project: PROJECT,
      role: 'roles/datastore.backupsViewer',
      member: account('internal-test-outbox')
    }
  };

  function check(grant, options, { after = {}, ...change } = {}) {
    const plan = stepUpPlan({});
    plan.resource_changes.push({
      address: grant.address,
      type: change.type ?? grant.type,
      change: {
        actions: change.actions ?? ['create'],
        before: null,
        after: { ...grant.after, ...after }
      }
    });
    return evaluateC1WindowPlan(plan, options).findings;
  }

  it.each([kms, viewer])('passes $type only at the named address', (grant) => {
    expect(check(grant, { [grant.option]: [grant.address] })).toEqual([]);
    const stop = [`${grant.address}: IAM change`];
    expect(check(grant, {})).toEqual(stop);
    expect(check(grant, { [grant.option]: ['another.address'] })).toEqual(stop);
    // Neither the general approval nor the other grant's opens it.
    expect(check(grant, { allowCreate: [grant.address] })).toEqual(stop);
    const other = grant === kms ? viewer.option : kms.option;
    expect(check(grant, { [other]: [grant.address] })).toEqual(stop);
  });

  it.each([
    [
      'the key for the worker',
      kms,
      { after: { member: account('internal-test-outbox') } }
    ],
    [
      'the key for an account of another project',
      kms,
      { after: { member: account('internal-test-api', 'project-beta-demo') } }
    ],
    [
      'the key for everybody',
      kms,
      { after: { member: 'allAuthenticatedUsers' } }
    ],
    [
      'the owner role on the key',
      kms,
      { after: { role: 'roles/cloudkms.admin' } }
    ],
    [
      'a key in another project',
      kms,
      {
        after: { crypto_key_id: KEY.replace(PROJECT, 'project-beta-demo') }
      }
    ],
    [
      'a key unknown at plan time',
      kms,
      { after: { crypto_key_id: undefined } }
    ],
    [
      'the key role on the whole project',
      kms,
      { type: 'google_project_iam_member', after: { project: PROJECT } }
    ],
    [
      'the key role on the whole key ring',
      kms,
      { type: 'google_kms_key_ring_iam_member' }
    ],
    ['a changed key grant', kms, { actions: ['update'] }],
    [
      'the backup list for the API',
      viewer,
      { after: { member: account('internal-test-api') } }
    ],
    [
      'the database owner role',
      viewer,
      { after: { role: 'roles/datastore.owner' } }
    ],
    [
      'the import and export role',
      viewer,
      { after: { role: 'roles/datastore.importExportAdmin' } }
    ],
    [
      'the backup list of another project',
      viewer,
      { after: { project: 'project-beta-demo' } }
    ],
    ['a changed backup grant', viewer, { actions: ['update'] }]
  ])('stops on %s even when the address is named', (_name, grant, change) => {
    expect(check(grant, { [grant.option]: [grant.address] }, change)).toEqual([
      `${grant.address}: IAM change`
    ]);
  });

  it.each([kms, viewer])('stops on removing or replacing $type', (grant) => {
    for (const actions of [['delete'], ['delete', 'create']])
      expect(
        check(grant, { [grant.option]: [grant.address] }, { actions })
      ).toHaveLength(1);
  });
});

// A plan that ran in another project agrees with itself on every name.
describe('a plan of another project', () => {
  const elsewhere = (plan) =>
    JSON.parse(JSON.stringify(plan).replaceAll(PROJECT, 'project-beta-demo'));

  it.each([
    [
      'the step-up state',
      { expectStepUp: { mode: 'firebase', enrollment: 'open' } }
    ],
    ['a key grant', { allowKmsIam: ['a.b'] }],
    ['a backup-list grant', { allowBackupViewerIam: ['a.b'] }],
    ['a database', { expectDatabase: 'default' }]
  ])('stops when the approval names %s', (_name, options) => {
    const plan = stepUpPlan(OPEN_FIREBASE);
    expect(evaluateC1WindowPlan(plan, options).findings).not.toContain(
      WRONG_PROJECT
    );
    expect(evaluateC1WindowPlan(elsewhere(plan), options).findings).toContain(
      WRONG_PROJECT
    );
  });
});

// Step 1 makes the key in the same plan that already names it, so Terraform has
// to write the name out: a reference to the new key is unknown at plan time.
describe('step 1 of docs/runbooks/staff-step-up.md', () => {
  const commands = commandsOf('staff-step-up.md', {
    '<凍結的 40 碼 commit>': FROZEN
  });
  const create = (address, after, after_unknown = {}) => ({
    address,
    type: address.split('.')[0],
    change: { actions: ['create'], before: null, after, after_unknown }
  });
  const viewer = create('google_project_iam_member.worker_backups_viewer[0]', {
    project: PROJECT,
    role: 'roles/datastore.backupsViewer',
    member: account('internal-test-outbox')
  });

  function stepOnePlan(keyGrant = { crypto_key_id: KEY }, unknown = {}) {
    const plan = stepUpPlan(OPEN_FIREBASE);
    plan.resource_changes.push(
      create('google_project_service.stage_f["cloudkms.googleapis.com"]', {
        project: PROJECT,
        service: 'cloudkms.googleapis.com'
      }),
      create('google_kms_key_ring.step_up["enabled"]', { project: PROJECT }),
      create(
        'google_kms_crypto_key.step_up["enabled"]',
        { name: 'authenticator-secrets' },
        { id: true, key_ring: true }
      ),
      create(
        'google_kms_crypto_key_iam_member.step_up_api["enabled"]',
        {
          ...keyGrant,
          role: 'roles/cloudkms.cryptoKeyEncrypterDecrypter',
          member: account('internal-test-api')
        },
        unknown
      )
    );
    return plan;
  }

  it('passes with the written command, and stops without it', () => {
    expect(commands).toHaveLength(2);
    expect(findingsOf(commands[0], stepOnePlan())).toEqual([]);
    expect(findingsOf(['plan.json'], stepOnePlan()).length).toBeGreaterThan(5);
  });

  it('needs the longer command when the backup grant is in the plan', () => {
    const plan = stepOnePlan();
    plan.resource_changes.push(viewer);
    expect(findingsOf(commands[1], plan)).toEqual([]);
    expect(findingsOf(commands[0], plan)).toEqual([
      `${viewer.address}: IAM change`
    ]);
  });

  it('stops when the key name is unknown until the apply', () => {
    expect(
      findingsOf(commands[0], stepOnePlan({}, { crypto_key_id: true }))
    ).toEqual([
      'google_kms_crypto_key_iam_member.step_up_api["enabled"]: IAM change'
    ]);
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

  it('takes the step-up state and the two grants from the command line', () => {
    const plan = stepUpPlan(OPEN_FIREBASE);
    expect(
      run(['plan.json', '--expect-step-up', 'firebase:open'], plan).code
    ).toBe(0);
    const { code, err } = run(
      ['plan.json', '--expect-step-up', 'server:open'],
      plan
    );
    expect(code).toBe(1);
    expect(err).not.toContain(KEY);
    for (const state of ['server', 'server:maybe', 'Firebase:open', 'x:open'])
      expect(run(['plan.json', '--expect-step-up', state], plan).code).toBe(2);
    expect(
      parsePlanCheckArgs([
        'p.json',
        '--allow-kms-iam-create',
        'a',
        '--allow-backup-viewer-iam-create',
        'b',
        '--expect-step-up',
        'server:closed'
      ]).options
    ).toMatchObject({
      allowKmsIam: ['a'],
      allowBackupViewerIam: ['b'],
      expectStepUp: { mode: 'server', enrollment: 'closed' }
    });
  });

  it('takes the database from the command line', () => {
    const plan = databasePlan(null, RESTORED);
    const option = '--expect-database';
    expect(run(['plan.json', option, RESTORED], plan).code).toBe(0);
    const { code, err } = run(['plan.json', option, 'default'], plan);
    expect(code).toBe(1);
    expect(err).not.toContain(RESTORED);
    // Only what the services accept, by the same rule; (default) is not a name
    // that a plan can carry.
    for (const name of ['(default)', 'Restore-1', 'abc', '--expect-sha'])
      expect(run(['plan.json', option, name], plan).code, name).toBe(2);
    expect(run(['plan.json', option], plan).code).toBe(2);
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
        allowKmsIam: [],
        allowBackupViewerIam: [],
        expectSha: null,
        expectStepUp: null,
        expectDatabase: null
      }
    });
  });
});
