# Isolated C1 Cloud Run / Artifact Registry (source only)

**Not applied.** Default `exact_apply_authority_sha = not_granted`
creates **zero** resources. `beauessence-clinic-staging` is refused.
Region is `asia-east1` (C1/C5 Firestore `locationId`, not guessed).

This module is the Stage F exact-SHA apply target for:

1. API enablement: `run`, `artifactregistry`, `cloudbuild`, `cloudscheduler`
2. Artifact Registry repository `internal-test`
3. Runtime service accounts `internal-test-api` and `internal-test-outbox`
4. Cloud Run services `internal-test-api` and `internal-test-outbox`
5. Empty Secret Manager containers (no versions; values never in git)
6. Paused Cloud Scheduler drain of the outbox worker
7. `roles/datastore.backupsViewer` for `internal-test-outbox` only: it lists and
   reads backups, so the worker can alert when none is recent
8. Only with `staff_step_up_key_enabled = true`: the Cloud KMS key for employee
   authenticators

Production-shaped defaults stay fail-closed: booking writes off, worker
processing off, scheduler paused, images must be digest-pinned, mutable
`latest` refused.

`firestore_database_id` is empty by default: no service gets
`FIRESTORE_DATABASE_ID`, every process opens `(default)`, and the plan is
unchanged. After a restore, set it to the restored database; the API, the
outbox worker and the inbound sync get the same value in one apply. Keep it in
the private tfvars from then on, or the next apply returns all of them to
`(default)`. Hosting pins `/v1/**` to one API revision, so redeploy Hosting
after that apply. Full procedure, not yet rehearsed:
[backup-and-restore.md](../../../docs/runbooks/backup-and-restore.md) section
4.3.1.

The step-up inputs are off by default: no key, no Cloud KMS API and no
`STAFF_STEP_UP_*` value on the API. The order of the change and its rollback are
in [staff-step-up.md](../../../docs/runbooks/staff-step-up.md).

- `staff_step_up_key_enabled = true` enables Cloud KMS, creates the key ring
  `c1-staff-step-up` with the key `authenticator-secrets` (software protection,
  90-day rotation), lets only `internal-test-api` encrypt and decrypt with that
  one key, and gives the API all three values.
- `staff_step_up_mode` (`firebase` or `server`) and
  `staff_step_up_enrollment_open` set the other two values. `server` or open
  enrollment without the key fails the plan.
- Keep `staff_step_up_key_enabled = true` from then on. With `false` the plan
  would delete the key, and `prevent_destroy` fails it.
- **Never disable or destroy an old key version.** Rotation encrypts new data
  with a new version; it does
  [not re-encrypt what is stored](https://docs.cloud.google.com/kms/docs/key-rotation)
  (2026-12-27). An authenticator set up under a destroyed version is lost and has
  to be set up again.

The full key name is written out from the project, the region and the two fixed
names, because a reference to a key that the same plan creates is unknown until
the apply and the window check refuses it. The provider
[documents](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/google_kms_crypto_key_iam)
the short form of `crypto_key_id`; its
[parser](https://github.com/hashicorp/terraform-provider-google/blob/main/google/services/kms/kms_utils.go)
(`ParseKmsCryptoKeyId`) takes the full name too (2026-12-27).

Business Delivery report routes also default off. Enabling them requires the
exact isolated C1 project, an accepted policy version, scope
`internal_synthetic`, and a valid UTC ISO-8601
`business_delivery_observed_since` instant recording when complete, classified
ingress capture began. The module refuses `business_delivery_enabled = true`
with an empty `business_delivery_observed_since`. Two policy versions are
accepted: `BD-POLICY-2026-11-24` is the current one (30-day trial, as in the
manager manual) and `BD-POLICY-2026-09-29` is the older one (20-day trial). Use
the current one unless the packet names the other. But that instant cannot be
known at plan time of a single enabling stage: it only exists after the
allowlist secret is mounted and the API has classified its first staff login or
booking. Prepare the maintenance/developer email allowlist in three separately
authorized full Stage F plans (Stage 1, Stage 2a, Stage 2b).
Do not use `-target`.

Stage 1 (create the container). For the first plan, keep
`business_delivery_enabled = false` and
`business_delivery_maintenance_emails_secret_version = "not_granted"`, then
set `business_delivery_maintenance_prerequisites_enabled = true`. The full
plan creates the empty Secret Manager container and API-only accessor binding;
the Cloud Run env remains unmounted.

After that stage is applied under fresh exact-SHA authority, add the
comma-separated allowlist as a Secret Manager version using the approved
private process. Keep those identities out of `terraform.tfvars` and other
Terraform values; the API receives them through the existing secret mount.
Never put the value in Terraform state, source control, shell history, logs,
plans, or outputs.

Stage 2a (mount the numeric pin, still disabled). For the second full plan,
set `business_delivery_maintenance_emails_secret_version` to that numeric
version (never `latest`) and keep `business_delivery_maintenance_prerequisites_enabled = true`.
Keep `business_delivery_enabled = false` and leave
`business_delivery_policy_version`, `business_delivery_scope` and
`business_delivery_observed_since` empty. The API now mounts the version and
classifies staff logins and bookings while the report routes stay off, so the
first complete classified capture can happen. Do not set the flag back to
`false`: with the flag `false`, a later return of the pin to `not_granted` (for
example the fail-closed rollback below) makes the plan destroy
`google_secret_manager_secret.runtime["c1-business-delivery-maintenance-emails"]`
and every secret version in it. While the pin is numeric the container and IAM
binding stay in the plan whatever the flag says; the flag keeps them there when
the pin is `not_granted`. The API service explicitly depends on that binding
before it mounts the version.

Stage 2b (enable). Only after that first complete classified capture exists, a
third full plan sets `business_delivery_enabled = true`, policy
`BD-POLICY-2026-11-24`, scope `internal_synthetic`, and
`business_delivery_observed_since` to the measured UTC instant of that capture.
Never use a deployment time, an estimate or a backfilled instant. Keep the
numeric pin and the prerequisites flag `true`.

Inspect and apply each complete plan under fresh authority. Do not enable this
gate in production or for real data.

The optional maintainer (`system_admin`) allowlist of
`MAINTAINER-ROLE-2026-12-15` follows the same two stages, without a report
gate. With the defaults (`calendar_pilot_system_admin_secret_version =
"not_granted"`, `calendar_pilot_system_admin_prerequisites_enabled = false`)
the plan has no `c1-staff-system-admin-allowlist` container, no binding and no
`CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS` env, which the API reads as "no
maintainer". Stage 1 sets the prerequisites flag `true` (empty container and
API-only accessor binding). Add the allowlist as a Secret Manager version
through the approved private process; never put it in Terraform values. Stage 2
sets `calendar_pilot_system_admin_secret_version` to that numeric version
(never `latest`) and keeps the flag `true`; only the API mounts it. To remove
the maintainer, return the pin to `not_granted` with the flag still `true`.

`CALENDAR_PILOT_FIREBASE_AUTH_DOMAIN` is the explicit non-secret input
`firebase_auth_domain`. There is no fallback to
`${project_id}.firebaseapp.com`. Empty is allowed only while
`exact_apply_authority_sha = not_granted`. Apply requires the exact
authorized isolated Hosting host (no scheme):

`beauessence-clinic-stg-c1a01.web.app`

This fixed host replaces the expired preview host under the
[source-only owner decision](https://github.com/waydefu/clinic/pull/268#issuecomment-6569852361).
It does not authorize Hosting publication, Firebase Auth domain changes or a
cloud apply. Keep the existing UTC booking-expiry gate; a fixed URL is not
an authentication boundary.

Scheme, wildcards, `firebaseapp.com`, `beauessence-clinic-staging`,
official `beauessence.com.tw` hosts, production domains, and arbitrary
hosts are refused. Do not infer authDomain from the request `Host`
header.

Secret Manager mounts use **independent per-service version inputs**:
`api_secret_versions` and `worker_secret_versions`. A missing required
pin fails closed on apply. `latest` is refused. The retired shared
`secret_resource_version` input cannot pin any mount.

Required conditions are `validation` blocks in `variables.tf`, not `check`
blocks: a failed `check` only prints a warning and `terraform plan` still exits 0. A named SHA without digest-pinned images for this project, without
`firebase_auth_domain`, or without a numeric pin for every mount, Calendar sync
outside the exact C1 project, and booking writes without an expiry therefore
fail `terraform plan` with a non-zero exit, and `noop.tftest.hcl` expects each
failure on its variable. This needs Terraform 1.9 or later.

Local `terraform.tfvars` migration: stop copying one numeric version
onto every secret. Delete or ignore leftover `secret_resource_version`
(including `= 1`). Set each API pin independently. Set
`worker_secret_versions.GOOGLE_CALENDAR_ID` to the current approved C1
Calendar input (`2` in `terraform.tfvars.example`). That `2` is an
input pin, not a permanent source invariant — a later authorized
rotation is `2` → `3` by changing the input only. Do not `terraform
apply` from this packet.

`INTERNAL_TEST_SOURCE_SHA` follows the image, not the approval. The API
reports `api_source_sha` and the outbox and inbound sync services report
`worker_source_sha`; each falls back to `exact_apply_authority_sha` when
empty. A reconciling apply whose images were built from earlier commits
must set both to their build commits, or the plan rewrites the env and
every service gets a new revision.

This source does not mutate the OAuth client
`clinic-c1-internal-preproduction-staff`. A future, separately
authorized cloud mutation must add

`https://beauessence-clinic-stg-c1a01.web.app/__/auth/handler`

to that client's Authorized Redirect URIs, then apply the env above.
`CLOUD_MUTATION = NONE` in this directory's source PR.

`allUsers` `run.invoker` on the API is **Hosting rewrite transport only**.
Staff/admin routes still require session + CSRF + RBAC. Public booking
stays accountless at the API layer. The worker uses `INGRESS_TRAFFIC_ALL`
so Cloud Scheduler can reach `run.app`, but IAM grants `run.invoker` only
to the scheduler service account. Unauthenticated drain is denied.

The API sets `TRUSTED_PROXY_HOPS=2` for the controlled Firebase Hosting
rewrite plus Cloud Run frontend chain. This selects the stable client address
without trusting an arbitrary leftmost `X-Forwarded-For` value; reducing it to
one hop fragments durable rate-limit keys across Google frontend addresses.

Calendar projection uses **keyless Cloud Run ADC**
(`GOOGLE_CALENDAR_AUTH=CLOUD_ADC`): attached `internal-test-outbox`
identity → metadata server short-lived token → Calendar API. Do not
create a user-managed service-account key and do not set
`GOOGLE_APPLICATION_CREDENTIALS`. Share the synthetic test calendar to
the worker identity. `DOMAIN_WIDE_DELEGATION_REQUIRED = NO`. Do not
enable `events.watch`.

Inbound candidate verification has two explicit stages. First apply with
`calendar_sync_prerequisites_enabled=true` and `calendar_sync_enabled=false`
to create the inbound component's dedicated keyless identity, secret
container, and bindings; this stage does not create the inbound service or
Scheduler and needs no pseudonym secret version. The module may still update
the existing API/outbox services according to the exact-SHA image inputs, so
inspect the whole saved plan before applying. In the separately authorized
cloud packet, add a
fresh random pseudonym value as a Secret Manager version without printing it,
record its numeric version, and grant only this identity access to the
synthetic Calendar. Then apply with `calendar_sync_enabled=true` and that
numeric `calendar_sync_pseudonym_secret_version`. This deploys
`internal-test-calendar-sync` from the same digest-pinned worker image and
overrides only the process entrypoint. The outbox worker gains no new secret
access. Its Scheduler runs every 5 minutes, is paused by default (an approved
window tfvars may set `calendar_sync_schedule_paused=false`), and has no
automatic retry. The C1 bootstrap script creates one bounded
synthetic source and refuses to overwrite existing state.

Do not `terraform apply` until a post-merge exact-SHA packet names this
directory. Agent sandbox does not apply. Do not re-apply
`exact_apply_authority_sha=not_granted` onto `c1-foundation` or
`c5-firestore`.

Rollback (future packet): route Cloud Run traffic to the previous
revision/digest; set `worker_processing_enabled=false` and keep the
scheduler paused; do not destroy the stack.
For Business Delivery, the fail-closed rollback reuses the Stage 1 inputs
(`business_delivery_enabled = false`, pin `not_granted`, prerequisites flag
`true`): it unmounts the secret and leaves the container and its versions in
place.

Window checks (local, read-only; run before handing the owner an apply or a
Hosting deploy):

- Plan shape: `terraform show -json <plan> > <private>/plan.json`, then
  `node scripts/c1-window-plan-check.mjs <private>/plan.json --expect-sha <frozen SHA>`
  plus one `--allow-create <address>` per create the approval names. It stops
  on an errored plan, any delete or replace, IAM change, unnamed create, update
  outside Cloud Run services and scheduler jobs, change of a service's
  `ingress` or `invoker_iam_disabled`, unpaused scheduler, `STAFF_STEP_UP_*`
  variable, `FIRESTORE_DATABASE_ID` that is set, dropped or changed, or a source
  SHA that changes while the image does not. A window
  builds both images from the one frozen SHA, so with `--expect-sha` every
  Cloud Run service in the plan must report that SHA, including the ones the
  plan leaves alone, and the api and worker services must be in the plan
  (calendar sync may be off). Without `--expect-sha` the SHA itself is not
  checked. Keep the JSON in the private folder; the script prints addresses
  only. Four options approve what it otherwise stops on, each in one exact shape
  and only for the registered test project: `--expect-step-up`,
  `--allow-kms-iam-create` and `--allow-backup-viewer-iam-create`, with the
  commands in [staff-step-up.md](../../../docs/runbooks/staff-step-up.md), and
  `--expect-database <database id|default>`, with the commands in
  [backup-and-restore.md](../../../docs/runbooks/backup-and-restore.md) section
  4.3.1. The last one needs every Cloud Run service in the plan to open that
  database; `default` means that none has the variable.
- Hosting payload: after the build, `node scripts/check-hosting-payload.mjs
--config firebase.isolated-api-preview.json` scans the whole public
  directory with the `check-tracked-secrets` path and content rules.

See [c1-local-execution-packet.md](../../../docs/runbooks/c1-local-execution-packet.md).
