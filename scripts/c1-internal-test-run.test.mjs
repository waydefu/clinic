import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { firestoreDatabaseId } from '../packages/domain/src/firestore-database.node.ts';
import { STEP_UP_KEY, STEP_UP_KEY_RING } from './c1-window-plan-check.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function read(relativePath) {
  return readFileSync(join(root, relativePath), 'utf8');
}

describe('C1 internal-test Cloud Run Terraform source', () => {
  const main = read('infra/terraform/c1-internal-test-run/main.tf');
  const variables = read('infra/terraform/c1-internal-test-run/variables.tf');
  const example = read(
    'infra/terraform/c1-internal-test-run/terraform.tfvars.example'
  );

  it('defaults to a no-op SHA and refuses staging, latest, and production names', () => {
    expect(variables).toContain('default     = "not_granted"');
    expect(variables).toContain(
      'var.project_id != "beauessence-clinic-staging"'
    );
    expect(variables).toContain('var.region == "asia-east1"');
    expect(variables).toContain('internal-test-api');
    expect(variables).toContain('internal-test-outbox');
    expect(variables).toContain(':latest');
    expect(main).toMatch(
      /apply_enabled\s*=\s*var\.exact_apply_authority_sha\s*!=\s*"not_granted"/
    );
    expect(main).not.toMatch(/roles\/owner/);
    expect(main).not.toMatch(/roles\/editor/);
    expect(main).toContain(
      'resource "google_project_iam_custom_role" "api_firebaseauth_session_runtime"'
    );
    expect(main).toContain(
      'resource "google_project_iam_member" "api_firebaseauth_session_runtime"'
    );
    expect(main).toContain('clinicC1FirebaseAuthSessionRuntime');
    expect(main).toContain('Clinic C1 Firebase Auth Session Runtime');
    expect(main).toContain('firebaseauth.users.get');
    expect(main).toContain('firebaseauth.users.createSession');
    expect(main).toContain('firebaseauth.users.update');
    expect(main).not.toContain('roles/firebaseauth.viewer');
    expect(main).not.toContain('roles/firebaseauth.editor');
    expect(main).not.toContain('roles/firebaseauth.admin');
    expect(main).not.toContain('roles/firebase.admin');
    expect(main).not.toContain('roles/identitytoolkit.editor');
    expect(main).not.toContain('roles/identitytoolkit.admin');
    expect(main).not.toContain('roles/identityplatform.admin');
    expect(main).not.toContain('firebaseauth.users.create"');
    expect(main).not.toContain('firebaseauth.users.delete');
    expect(main).not.toContain('firebaseauth.users.sendEmail');
    expect(main).not.toContain('firebaseauth.configs.');
    expect(main).not.toMatch(/["']identitytoolkit\./);
    expect(main).not.toContain('roles/identitytoolkit');
    const customRoleBlock = main.match(
      /resource "google_project_iam_custom_role" "api_firebaseauth_session_runtime" \{[\s\S]*?\n\}/
    )?.[0];
    expect(customRoleBlock).toBeDefined();
    expect(customRoleBlock).toContain('firebaseauth.users.get');
    expect(customRoleBlock).toContain('firebaseauth.users.createSession');
    expect(customRoleBlock).toContain('firebaseauth.users.update');
    expect(customRoleBlock.match(/firebaseauth\.[a-zA-Z.]+/g)?.sort()).toEqual([
      'firebaseauth.users.createSession',
      'firebaseauth.users.get',
      'firebaseauth.users.update'
    ]);
    const sessionMemberBlock = main.match(
      /resource "google_project_iam_member" "api_firebaseauth_session_runtime" \{[\s\S]*?\n\}/
    )?.[0];
    expect(sessionMemberBlock).toBeDefined();
    expect(sessionMemberBlock).toContain(
      'member  = "serviceAccount:${google_service_account.api[0].email}"'
    );
    expect(sessionMemberBlock).not.toContain('google_service_account.worker');
    expect(sessionMemberBlock).toContain(
      'google_project_iam_custom_role.api_firebaseauth_session_runtime[0].name'
    );
    expect(main).not.toContain('google_secret_manager_secret_version');
    expect(main).toContain('internal-test-api');
    expect(main).toContain('internal-test-outbox');
    expect(main).toContain('/v1/health/live');
    expect(main).toContain('INGRESS_TRAFFIC_ALL');
    expect(main).not.toContain(
      'INGRESS_TRAFFIC_INTERNAL_AND_CLOUD_LOAD_BALANCING'
    );
    expect(main).toContain('GOOGLE_CALENDAR_INTEGRATION_MODE');
    expect(main).toContain('value = "test"');
    expect(main).toContain('GOOGLE_CALENDAR_AUTH');
    expect(main).toContain('CLOUD_ADC');
    expect(main).not.toMatch(
      /GOOGLE_SERVICE_ACCOUNT_JSON\s*=\s*"c1-calendar-service-account-json"/
    );
    expect(main).not.toMatch(/name\s*=\s*"PORT"/);
    expect(main).toContain('Cloud Run v2 reserves PORT');
    expect(main).toMatch(
      /name\s*=\s*"TRUSTED_PROXY_HOPS"[\s\S]*?value\s*=\s*"2"/
    );
    expect(main).toContain(
      'Firebase Hosting rewrite and the Cloud Run frontend are the two'
    );
    expect(main).toContain(
      'resource "google_cloud_run_v2_service" "calendar_sync"'
    );
    expect(main).toContain(
      'calendar_sync_prerequisites_active = var.calendar_sync_prerequisites_enabled || var.calendar_sync_enabled'
    );
    expect(main).toContain('resource "google_service_account" "calendar_sync"');
    expect(main).toContain(
      'service_account                  = google_service_account.calendar_sync["enabled"].email'
    );
    expect(main).toContain(
      'resource "google_secret_manager_secret_iam_member" "calendar_sync_pseudonym"'
    );
    expect(main).toContain(
      'member    = "serviceAccount:${google_service_account.calendar_sync["enabled"].email}"'
    );
    expect(main).toContain('value = "C1_SYNTHETIC_ADC"');
    expect(main).toContain(
      'args    = ["dist/calendar-sync/calendar-pilot-main.js"]'
    );
    expect(main).toContain(
      'resource "google_cloud_scheduler_job" "calendar_sync"'
    );
    expect(main).toContain(
      'paused           = var.calendar_sync_schedule_paused'
    );
    const variablesTf = read(
      'infra/terraform/c1-internal-test-run/variables.tf'
    );
    const pausedVariable = variablesTf.slice(
      variablesTf.indexOf('variable "calendar_sync_schedule_paused"'),
      variablesTf.indexOf('variable "calendar_sync_pseudonym_secret_version"')
    );
    // Paused by default; an approved window tfvars may set it to false.
    expect(pausedVariable).toContain('default     = true');
    expect(pausedVariable).not.toContain('validation');
    const schedulerBlock = main.slice(
      main.indexOf('resource "google_cloud_scheduler_job" "calendar_sync"')
    );
    expect(schedulerBlock).toContain('schedule         = "*/5 * * * *"');
    expect(main).not.toContain('CALENDAR_PILOT_READER_SERVICE_ACCOUNT_JSON');
    expect(main).not.toContain('CALENDAR_PILOT_WRITER_SERVICE_ACCOUNT_JSON');
    expect(main).toContain('ignore_changes = [traffic]');
    expect(main).toContain('GOOGLE_CALENDAR_ID = "c1-synthetic-calendar-id"');
    expect(main).toContain('c1-calendar-service-account-json');
    expect(
      read('infra/terraform/c1-internal-test-run/terraform.tfvars.example')
    ).toContain('exact_apply_authority_sha            = "not_granted"');
  });

  it('parameterizes firebase_auth_domain and does not hardcode firebaseapp.com', () => {
    expect(variables).toContain('variable "firebase_auth_domain"');
    expect(variables).toContain('beauessence-clinic-stg-c1a01.web.app');
    expect(variables).toContain('firebaseapp.com');
    expect(variables).toContain('beauessence-clinic-staging');
    expect(variables).toContain('beauessence.com.tw');
    expect(main).toContain('value = var.firebase_auth_domain');
    expect(variables).toContain(
      'Applying C1 internal-test Cloud Run requires firebase_auth_domain set to an authorized isolated Hosting host.'
    );
    expect(main).not.toContain('check "auth_domain_required_on_apply"');
    expect(main).not.toContain('${var.project_id}.firebaseapp.com');
    expect(example).toContain(
      'firebase_auth_domain                 = "beauessence-clinic-stg-c1a01.web.app"'
    );
    expect(example).toContain(
      'Do not substitute ${project_id}.firebaseapp.com.'
    );
    expect(example).toContain('worker_processing_enabled            = false');
    expect(example).toContain('worker_schedule_paused               = true');
    expect(
      read('infra/terraform/c1-internal-test-run/noop.tftest.hcl')
    ).toContain('exact_apply_authority_sha = "not_granted"');
    expect(
      read('infra/terraform/c1-internal-test-run/noop.tftest.hcl')
    ).toContain('named_sha_without_auth_domain_is_rejected');
  });

  it('pins secrets per service and does not let the retired shared input govern mounts', () => {
    const tftest = read('infra/terraform/c1-internal-test-run/noop.tftest.hcl');
    const readme = read('infra/terraform/c1-internal-test-run/README.md');

    expect(variables).toContain('variable "api_secret_versions"');
    expect(variables).toContain('variable "worker_secret_versions"');
    expect(variables).toContain('GOOGLE_CALENDAR_ID = "not_granted"');
    expect(variables).toContain('latest is refused');
    expect(variables).toContain('Retired shared pin');
    expect(variables).not.toMatch(
      /GOOGLE_CALENDAR_ID\s*==\s*"2"|GOOGLE_CALENDAR_ID\s*=\s*"2"/
    );

    expect(main).toContain('version = var.api_secret_versions[env.key]');
    expect(main).toContain('version = var.worker_secret_versions[env.key]');
    expect(main).toContain('resolved_google_calendar_id_secret_version');
    expect(variables).toContain(
      'Applying C1 internal-test Cloud Run requires a numeric Secret Manager version pin for every API mount'
    );
    expect(variables).toContain(
      'Applying C1 internal-test Cloud Run requires a numeric Secret Manager version pin for every worker mount'
    );
    expect(variables).toContain(
      'calendar_sync_pseudonym_secret_version. Missing pins fail closed'
    );
    expect(main).not.toContain('check "secret_pins_required_on_apply"');
    expect(main).not.toContain('version = var.secret_resource_version');
    expect(main).not.toContain(
      'mount_secrets = local.apply_enabled && var.secret_resource_version'
    );

    expect(example).toContain('api_secret_versions');
    expect(example).toContain('worker_secret_versions');
    expect(example).toContain('GOOGLE_CALENDAR_ID = "2"');
    expect(example).not.toMatch(/^\s*secret_resource_version\s*=/m);

    expect(readme).toContain('api_secret_versions');
    expect(readme).toContain('worker_secret_versions');
    expect(readme).toContain('secret_resource_version');
    expect(readme).toContain('input pin, not a permanent source invariant');

    expect(tftest).toContain(
      'current_c1_input_pins_calendar_to_explicit_approved_version'
    );
    expect(tftest).toContain('changing_another_pin_cannot_alter_calendar');
    expect(tftest).toContain('future_calendar_pin_follows_explicit_input_only');
    expect(tftest).toContain('GOOGLE_CALENDAR_ID = "3"');
    expect(tftest).toContain('retired_shared_pin_cannot_govern_all_mounts');
    expect(tftest).toContain('secret_resource_version   = "1"');
    expect(tftest).toContain('missing_calendar_pin_on_apply_is_rejected');
    expect(tftest).toContain('latest_calendar_pin_is_rejected');
    expect(tftest).toContain('GOOGLE_CALENDAR_ID = "latest"');
    expect(tftest).not.toMatch(
      /condition\s*=\s*var\.worker_secret_versions\.GOOGLE_CALENDAR_ID\s*==\s*"2"\s*\n\s*error_message = ".*must remain 2/
    );
  });

  it('wires fail-closed Business Delivery inputs and secret-backed maintenance identities', () => {
    const readme = read('infra/terraform/c1-internal-test-run/README.md');
    const outputs = read('infra/terraform/c1-internal-test-run/outputs.tf');

    expect(variables).toMatch(
      /variable "business_delivery_enabled" \{[\s\S]*?type\s*=\s*bool[\s\S]*?default\s*=\s*false/
    );
    expect(variables).toContain(
      'var.business_delivery_policy_version == "BD-POLICY-2026-09-29"'
    );
    expect(variables).toContain(
      'can(formatdate("YYYY-MM-DD\'T\'hh:mm:ssZ", var.business_delivery_observed_since))'
    );
    expect(variables).toContain('\\\\.[0-9]+)?Z$');
    expect(variables).toContain(
      'var.business_delivery_scope == "internal_synthetic"'
    );
    expect(variables).toContain('variable "business_delivery_observed_since"');
    expect(variables).toContain(
      'Business Delivery observed-since must be empty or a valid UTC ISO-8601 timestamp ending in Z.'
    );
    expect(variables).toContain(
      'variable "business_delivery_maintenance_emails_secret_version"'
    );
    expect(variables).toContain('latest is refused');
    expect(variables).toMatch(
      /variable "business_delivery_maintenance_prerequisites_enabled" \{[\s\S]*?type\s*=\s*bool[\s\S]*?default\s*=\s*false/
    );

    expect(main).toContain('precondition {');
    expect(main).toContain(
      'Business Delivery maintenance prerequisites and report routes are restricted to the exact C1 synthetic project'
    );
    expect(main).toContain('var.project_id == "beauessence-clinic-stg-c1a01"');
    for (const name of [
      'BUSINESS_DELIVERY_ENABLED',
      'BUSINESS_DELIVERY_POLICY_VERSION',
      'BUSINESS_DELIVERY_SCOPE',
      'BUSINESS_DELIVERY_OBSERVED_SINCE'
    ]) {
      expect(main).toContain(`name  = "${name}"`);
    }
    expect(main).toContain(
      'value = var.business_delivery_enabled ? "true" : "false"'
    );
    expect(main).toContain('value = var.business_delivery_policy_version');
    expect(main).toContain('value = var.business_delivery_scope');
    expect(main).toContain('value = var.business_delivery_observed_since');
    expect(main).toContain('name = "BUSINESS_DELIVERY_MAINTENANCE_EMAILS"');
    expect(main).toContain(
      'secret  = google_secret_manager_secret.runtime["c1-business-delivery-maintenance-emails"].secret_id'
    );
    expect(main).toContain(
      'version = var.business_delivery_maintenance_emails_secret_version'
    );
    expect(main).not.toContain(
      'value = var.business_delivery_maintenance_emails'
    );
    expect(main).toContain(
      'business_delivery_maintenance_prerequisites_active = ('
    );
    expect(main).toContain(
      'local.business_delivery_maintenance_prerequisites_active ? toset(["c1-business-delivery-maintenance-emails"])'
    );
    expect(main).toContain(
      'for_each  = local.apply_enabled ? (local.business_delivery_maintenance_prerequisites_active ? toset(["enabled"])'
    );
    expect(main).toContain(
      'for_each = local.apply_enabled && local.business_delivery_maintenance_pin_numeric ? toset(["enabled"])'
    );
    expect(main).toMatch(
      /resource "google_cloud_run_v2_service" "api" \{[\s\S]*?depends_on = \[\s*google_project_service\.stage_f,\s*google_secret_manager_secret_iam_member\.api_business_delivery_maintenance,\s*google_secret_manager_secret_iam_member\.api_calendar_pilot_system_admin,\s*google_kms_crypto_key_iam_member\.step_up_api\s*\]/
    );
    expect(outputs).not.toContain('business_delivery');

    expect(example).toContain('business_delivery_enabled');
    expect(example).toContain(
      'business_delivery_maintenance_emails_secret_version = "not_granted"'
    );
    expect(example).toContain(
      'business_delivery_maintenance_prerequisites_enabled = false'
    );
    const tftest = read('infra/terraform/c1-internal-test-run/noop.tftest.hcl');
    expect(tftest).toContain(
      'business_delivery_maintenance_prerequisites_without_sha_are_noop'
    );
    expect(tftest).toContain(
      'business_delivery_maintenance_prerequisites_create_container_without_mount'
    );
    expect(readme).toContain('For the first plan, keep');
    expect(readme).toContain('Do not use `-target`.');
    expect(readme).toContain('private process.');
    expect(readme).toContain('Keep those identities out of `terraform.tfvars`');
    expect(readme).toContain(
      'the API receives them through the existing secret mount.'
    );
  });

  it('keeps the maintenance-emails container once it exists: flag stays true and secrets cannot be destroyed', () => {
    const readme = read('infra/terraform/c1-internal-test-run/README.md');
    const packet = read('docs/plans/2026-10-01-c1-batch-deployment-packet.md');

    // With the flag false, returning the pin to not_granted removes the
    // container (and every secret version). The README must not tell the
    // operator to turn it off, and must agree with the deployment packet.
    expect(readme).not.toMatch(/set the prerequisites flag back to `false`/);
    expect(readme).toContain(
      'keep `business_delivery_maintenance_prerequisites_enabled = true`'
    );
    expect(packet).toMatch(
      /\| `business_delivery_maintenance_prerequisites_enabled` \| `true`[^|]*\| `true`/
    );

    const start = main.indexOf(
      'resource "google_secret_manager_secret" "runtime"'
    );
    expect(start).toBeGreaterThanOrEqual(0);
    const next = main.indexOf('\nresource "', start + 1);
    const runtimeSecret = main.slice(start, next === -1 ? undefined : next);
    expect(runtimeSecret).toMatch(
      /lifecycle \{[\s\S]*?prevent_destroy\s*=\s*true[\s\S]*?\}/
    );
  });

  it('gives every service the one database input, under the same rule as the code', () => {
    // noop.tftest.hcl checks the planned values; this pins what it cannot see.
    const block = variables.slice(
      variables.indexOf('variable "firestore_database_id"')
    );
    expect(block).toMatch(/^\s*default\s*=\s*""$/m);
    const [id, uuidLike] = [...block.matchAll(/regex\("([^"]+)"/g)].map(
      ([, pattern]) => new RegExp(pattern)
    );
    const accepts = (check) => {
      try {
        check();
        return true;
      } catch {
        return false;
      }
    };
    for (const value of [
      'restore-20261227',
      'abc',
      'abcd',
      `a${'b'.repeat(62)}`,
      `a${'b'.repeat(63)}`,
      'Restore-20261227',
      '2026-restore',
      'restore-',
      'restore_20261227',
      'f47ac10b-58cc-4372-a567-0e02b2c3d479'
    ])
      expect(id.test(value) && !uuidLike.test(value), value).toBe(
        accepts(() => firestoreDatabaseId(value))
      );
    // One input for all of them: a second one could split API and worker.
    for (const service of ['api', 'worker', 'calendar_sync']) {
      const start = main.indexOf(
        `resource "google_cloud_run_v2_service" "${service}"`
      );
      expect(start, service).toBeGreaterThanOrEqual(0);
      const resource = main.slice(start, main.indexOf('\nresource "', start));
      expect(resource, service).toMatch(
        /for_each = toset\(compact\(\[var\.firestore_database_id\]\)\)\s+content \{\s+name\s+= "FIRESTORE_DATABASE_ID"\s+value = env\.value\s/
      );
    }
    expect(example).toMatch(/^firestore_database_id\s*=\s*""$/m);
  });

  // noop.tftest.hcl checks the planned values; these pin what a plan without a
  // provider cannot show: accounts, references and lifecycle.
  const resource = (type, name) => {
    const block = main.match(
      new RegExp(`^resource "${type}" "${name}" \\{\\n[\\s\\S]*?^\\}`, 'mu')
    )?.[0];
    expect(block, `${type}.${name}`).toBeDefined();
    return block;
  };

  it('gives every service CPU only while it handles a request', () => {
    // Read from the source, so a service added later is held to it as well.
    const names = [
      ...main.matchAll(
        /^resource "google_cloud_run_v2_service" "([a-z_]+)" \{$/gmu
      )
    ].map(([, name]) => name);
    expect(names).toEqual(['api', 'worker', 'calendar_sync']);
    for (const name of names) {
      const limits = resource('google_cloud_run_v2_service', name).match(
        /^ {6}resources \{\n[\s\S]*?^ {6}\}/mu
      )?.[0];
      expect(limits, name).toMatch(/^ {8}cpu_idle = true$/mu);
    }
  });

  it('lets only the outbox worker read the backup list, and nothing more', () => {
    const grant = resource(
      'google_project_iam_member',
      'worker_backups_viewer'
    );
    expect(grant).toContain('google_service_account.worker[0].email');
    expect(grant).not.toMatch(/service_account\.(api|calendar_sync)/u);
    expect(main.match(/"roles\/datastore\.[A-Za-z]+"/gu).sort()).toEqual([
      '"roles/datastore.backupsViewer"',
      '"roles/datastore.user"',
      '"roles/datastore.user"',
      '"roles/datastore.user"'
    ]);
  });

  it('gives the authenticator key to the API only, and never lets a plan delete it', () => {
    const grant = resource('google_kms_crypto_key_iam_member', 'step_up_api');
    expect(grant).toContain('google_service_account.api[0].email');
    // The name is written out: read from the new key, it is unknown until the
    // apply and the window check stops.
    expect(grant).toMatch(/crypto_key_id\s+= local\.step_up_key_name$/mu);
    expect(grant).toMatch(
      /depends_on\s+= \[google_kms_crypto_key\.step_up\]$/mu
    );
    expect(main.match(/^resource "google_kms_[a-z_]+" "[a-z_]+"/gmu)).toEqual([
      'resource "google_kms_key_ring" "step_up"',
      'resource "google_kms_crypto_key" "step_up"',
      'resource "google_kms_crypto_key_iam_member" "step_up_api"'
    ]);
    expect(main.match(/roles\/cloudkms\.[A-Za-z]+/gu)).toEqual([
      'roles/cloudkms.cryptoKeyEncrypterDecrypter'
    ]);
    for (const type of ['google_kms_key_ring', 'google_kms_crypto_key'])
      expect(resource(type, 'step_up'), type).toMatch(
        /lifecycle \{\s+prevent_destroy = true\s+\}/u
      );
  });

  it('names the key as the window check expects it', () => {
    expect(main).toContain(`step_up_key_ring = "${STEP_UP_KEY_RING}"`);
    expect(main).toContain(`step_up_key      = "${STEP_UP_KEY}"`);
    expect(main).toContain(
      '"projects/${var.project_id}/locations/${var.region}/keyRings/${local.step_up_key_ring}/cryptoKeys/${local.step_up_key}"'
    );
  });

  it('creates every address that step 1 of the runbook approves', () => {
    const runbook = read('docs/runbooks/staff-step-up.md');
    const addresses = new Set(
      [...runbook.matchAll(/--allow-[a-z-]*create '([^']+)'/gu)].map(
        ([, address]) => address
      )
    );
    expect(addresses.size).toBe(5);
    for (const address of addresses) {
      const [, type, name, key] = /^(\w+)\.(\w+)\[(.+)\]$/u.exec(address);
      const block = resource(type, name);
      if (key === '0') expect(block, address).toMatch(/^\s+count\s+=/mu);
      else if (name === 'stage_f')
        expect(main).toContain(
          `var.staff_step_up_key_enabled ? toset([${key}]) : toset([])`
        );
      else expect(block, address).toContain(`toset([${key}])`);
    }
  });

  it('sends no value that the config contract does not allow', () => {
    const { entries } = JSON.parse(
      read('infra/config/c1-internal-test-config-contract.json')
    );
    // A bool gives both strings; for a text variable, what its validation lists.
    const valuesOf = (expression) => {
      const [, name] = /\bvar\.(\w+)/u.exec(expression);
      const block = variables.slice(variables.indexOf(`variable "${name}"`));
      if (/^\s*type\s+= (\w+)$/mu.exec(block)[1] === 'bool')
        return ['true', 'false'];
      const condition = /condition\s+= ([\s\S]*?)error_message/u.exec(block)[1];
      return [...condition.matchAll(/"([^"]*)"/gu)].map(([, value]) => value);
    };
    const limited = entries.filter((entry) => entry.allowedValues);
    expect(limited.map(({ name }) => name)).toContain(
      'STAFF_STEP_UP_ENROLLMENT'
    );
    for (const { name, allowedValues } of limited) {
      const [before, value] = main.split(
        new RegExp(`^\\s+name\\s+= "${name}"\\n\\s+value\\s+= `, 'mu')
      );
      expect(value, name).toBeDefined();
      // A dynamic block takes its value from the list in its for_each.
      const expression = value.startsWith('env.value')
        ? /.*\? \[(.+)\] : \[\]\)$/mu.exec(
            before.slice(before.lastIndexOf('for_each'))
          )[1]
        : value.slice(0, value.indexOf('\n'));
      const sent = valuesOf(expression);
      expect(sent.length, name).toBeGreaterThan(1);
      expect(allowedValues, name).toEqual(expect.arrayContaining(sent));
    }
  });

  it('keeps step-up off by default', () => {
    expect(example).toMatch(/^staff_step_up_key_enabled\s*= false$/mu);
    expect(example).toMatch(/^staff_step_up_mode\s*= "firebase"$/mu);
    expect(example).toMatch(/^staff_step_up_enrollment_open\s*= false$/mu);
    for (const [name, value] of [
      ['staff_step_up_key_enabled', 'false'],
      ['staff_step_up_mode', '"firebase"'],
      ['staff_step_up_enrollment_open', 'false']
    ])
      expect(variables, name).toMatch(
        new RegExp(
          `^variable "${name}" \\{\\n(?:  .*\\n)*?  default\\s+= ${value}$`,
          'mu'
        )
      );
  });

  it('wires the optional maintainer allowlist (MAINTAINER-ROLE-2026-12-15) without a new required input', () => {
    // Defaults keep the module plan unchanged: no container, binding or env.
    expect(variables).toMatch(
      /variable "calendar_pilot_system_admin_secret_version" \{[\s\S]*?type\s*=\s*string[\s\S]*?default\s*=\s*"not_granted"[\s\S]*?can\(regex\("\^\[0-9\]\+\$", var\.calendar_pilot_system_admin_secret_version\)\)/
    );
    expect(variables).toMatch(
      /variable "calendar_pilot_system_admin_prerequisites_enabled" \{[\s\S]*?type\s*=\s*bool[\s\S]*?default\s*=\s*false/
    );
    // The API pin object and its every-mount validation stay untouched, so
    // existing private tfvars keep type-checking.
    const apiPins = variables.slice(
      variables.indexOf('variable "api_secret_versions"'),
      variables.indexOf('variable "worker_secret_versions"')
    );
    expect(apiPins).not.toContain('SYSTEM_ADMIN');
    expect(main).not.toMatch(
      /api_secret_env = \{[^}]*CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS/
    );

    expect(main).toContain(
      'local.calendar_pilot_system_admin_prerequisites_active ? toset(["c1-staff-system-admin-allowlist"]) : toset([])'
    );
    expect(main).toContain(
      'for_each  = local.apply_enabled ? (local.calendar_pilot_system_admin_prerequisites_active ? toset(["enabled"]) : toset([])) : toset([])'
    );
    expect(main).toContain(
      'for_each = local.apply_enabled && local.calendar_pilot_system_admin_pin_numeric ? toset(["enabled"]) : toset([])'
    );
    expect(main).toContain('name = "CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS"');
    expect(main).toContain(
      'version = var.calendar_pilot_system_admin_secret_version'
    );
    expect(example).toMatch(
      /calendar_pilot_system_admin_secret_version\s*=\s*"not_granted"/
    );
    expect(example).toMatch(
      /calendar_pilot_system_admin_prerequisites_enabled\s*=\s*false/
    );

    const tftest = read('infra/terraform/c1-internal-test-run/noop.tftest.hcl');
    for (const run of [
      'calendar_pilot_system_admin_prerequisites_create_container_without_mount',
      'calendar_pilot_system_admin_numeric_pin_mounts_only_the_api',
      'latest_system_admin_pin_is_rejected'
    ]) {
      expect(tftest).toContain(`run "${run}"`);
    }
  });

  it('documents Stage 1, 2a (mount the pin) and 2b (enable) because observed_since only exists after the mount', () => {
    const readme = read('infra/terraform/c1-internal-test-run/README.md');
    const packet = read('docs/plans/2026-10-01-c1-batch-deployment-packet.md');

    // The enabling precondition needs a non-empty observed_since, which is the
    // first complete classified capture and so cannot exist before the
    // allowlist is mounted: the mount and the enable are separate plans.
    expect(main).toContain('var.business_delivery_observed_since != ""');
    for (const document of [readme, packet]) {
      expect(document).toContain('Stage 2a');
      expect(document).toContain('Stage 2b');
    }
    // The owner has filled each stage's cap; the cap does not grant an exact
    // plan. Keep the approved one-apply limit and the pending plan authority.
    expect(packet).toContain('以下由 `wayde.fu` 在本次對話核准');
    for (const row of ['Stage 2a mount-pin apply', 'Stage 2b enable apply']) {
      const line = packet
        .split('\n')
        .find((candidate) => candidate.startsWith(`| C1 ${row}`));
      expect(line).toBeDefined();
      expect(line.split('|')[2].trim()).toBe('1 次');
      expect(line).toContain('plan');
      expect(line).toContain('核准');
      expect(line).toContain('`BLOCKED`');
    }
    expect(packet).toContain('上限不是 artifact、plan 或 fixture 已就緒的證明');
    expect(packet).toContain('失敗與重試計入同類上限，不自動補額');
    expect(packet).toContain('<OWNER_FILLED_MEASURED_UTC_INSTANT>');
  });

  it('blocks build submission until the approved machine and source input are verified', () => {
    const packet = read('docs/plans/2026-10-01-c1-batch-deployment-packet.md');

    expect(packet).toContain('BLOCKED_MACHINE_TYPE_UNVERIFIED');
    expect(packet).not.toContain('gcloud builds submit');
    expect(packet).toContain('git worktree add --detach');
    expect(packet).toContain(
      'test "$(git rev-parse HEAD)" = "$APPROVED_SOURCE_SHA"'
    );
    expect(packet).toContain('BUILD_SOURCE_SHA="$(git rev-parse HEAD)"');
    expect(packet).toContain('tracked-source archive');
    expect(packet).not.toContain('--expires 7d');
  });

  it('scopes CI serviceAccountUser to explicit runtime service accounts instead of project-wide (B-01)', () => {
    const projectGrantBlock = main.match(
      /resource "google_project_iam_member" "terraform_ci_stage_f" \{[\s\S]*?\n\}/
    )?.[0];
    expect(projectGrantBlock).toBeDefined();
    expect(projectGrantBlock).not.toContain('roles/iam.serviceAccountUser');
    expect(projectGrantBlock).toContain('roles/run.admin');
    expect(projectGrantBlock).toContain('roles/artifactregistry.admin');
    expect(projectGrantBlock).toContain('roles/cloudscheduler.admin');

    const perSaGrantBlock = main.match(
      /resource "google_service_account_iam_member" "terraform_ci_act_as_runtime" \{[\s\S]*?\n\}/
    )?.[0];
    expect(perSaGrantBlock).toBeDefined();
    expect(perSaGrantBlock).toContain('roles/iam.serviceAccountUser');
    expect(perSaGrantBlock).toContain('google_service_account.api[0].name');
    expect(perSaGrantBlock).toContain('google_service_account.worker[0].name');
    expect(perSaGrantBlock).toContain(
      'google_service_account.scheduler[0].name'
    );
    expect(perSaGrantBlock).toContain('google_service_account.builder[0].name');
    expect(perSaGrantBlock).toContain(
      'google_service_account.calendar_sync["enabled"].name'
    );
  });
});

const revisionValidator =
  'if (!/^[0-9a-f]{40}$/.test(process.argv[1] ?? "")) process.exit(1)';
const verifiedNodeReference =
  'node:24.20.0-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e';

describe('B-26 container source provenance without image build', () => {
  it.each([
    'containers/api.Dockerfile',
    'containers/worker.Dockerfile',
    'containers/internal-test-outbox.Dockerfile'
  ])('pins every stage and a non-empty revision in %s', (path) => {
    const source = read(path);
    const stages = [...source.matchAll(/^FROM\s+(\S+)/gm)];
    expect(stages.length).toBe(2);
    for (const stage of stages) expect(stage[1]).toBe(verifiedNodeReference);
    const finalStage = source.slice(source.lastIndexOf('\nFROM ') + 1);
    expect(finalStage).toMatch(/^ARG SOURCE_SHA$/m);
    expect(finalStage).toContain(
      `RUN node -e '${revisionValidator}' "$SOURCE_SHA"`
    );
    expect(finalStage).toMatch(
      /^LABEL org\.opencontainers\.image\.revision="\$\{SOURCE_SHA\}"$/m
    );
    expect(finalStage.indexOf('ARG SOURCE_SHA')).toBeLessThan(
      finalStage.indexOf('LABEL ')
    );
    expect(finalStage).toMatch(/^USER node$/m);
  });

  it('passes source identity independently of display tags', () => {
    const source = read('containers/internal-test.cloudbuild.yaml');
    expect([...source.matchAll(/SOURCE_SHA=\$\{_SOURCE_SHA\}/g)]).toHaveLength(
      2
    );
    expect(source).toMatch(/^ {2}_SOURCE_SHA: unset$/m);
    expect(source).not.toContain('SOURCE_SHA=${_TAG}');
  });

  it('bounds the C1 image build to the default worker for 10 minutes', () => {
    const source = read('containers/internal-test.cloudbuild.yaml');
    expect(source).toMatch(/^timeout: 600s$/m);
    expect(source).not.toMatch(/machineType|pool:/);
  });

  it.each([
    ['a'.repeat(40), 0],
    ['', 1],
    ['unset', 1],
    ['A'.repeat(40), 1],
    ['f'.repeat(39), 1],
    ['f'.repeat(41), 1],
    ['a'.repeat(40) + '\n', 1],
    ['a'.repeat(40) + '\r\n', 1],
    ['$(synthetic-command)', 1]
  ])(
    'the trusted fixed SHA validator handles input %s with exit %s',
    (value, status) => {
      // This is a fixed trusted test program. Never evaluate a command extracted
      // from arbitrary Dockerfile text or a mutated source fixture.
      const result = spawnSync(
        process.execPath,
        ['-e', revisionValidator, value],
        {
          encoding: 'utf8',
          timeout: 10000,
          windowsHide: true
        }
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(status);
    }
  );
});
