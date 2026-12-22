# CAL-PILOT synthetic-only foundation

Review-only until the final exact deployment confirmation. This configuration
creates service identities, least-privilege IAM, empty Secret Manager
containers, a deny-direct-browser Firestore database, a five-minute Scheduler
job and the NT$30 50/80/100% alert budget. The budget uses one static
custom period from 2026-08-30 through 2026-11-28, so it does not reset monthly.
The API `end_date` is therefore 2026-11-29 because Google treats that field as
exclusive. The `expires` label, the budget display name and the `end_date`
all derive from `local.approved_end_date` in `main.tf` (not extended; owner
decision 2026-11-24).
The Scheduler job is `paused = false` in `main.tf`: applying this configuration
with a real worker URL starts the five-minute schedule. The pilot ended on
2026-11-28 and was not renewed, so do not apply it for clean-up without pausing
the job first.
It does not create secret versions, Calendar ACLs, Cloud Run revisions or
Hosting releases.

The default `https://cal-pilot-worker.invalid` placeholder cannot be applied: a
precondition on the unpaused Scheduler job requires the exact worker URL.

The Firestore and Identity Platform resources are one-per-project. Before the
first plan, import any existing `(default)` database and Identity configuration;
never allow Terraform to replace them. State must use a reviewed encrypted
GCS backend before any apply; pass its bucket and a staging-only prefix to
`terraform init -backend-config`, and enable uniform access, public-access
prevention and object versioning on that bucket. The approved
`2026-12-31T04:51:37Z` expiry (extended 2026-11-14, see APPROVAL-RC-2026-11-14; the original `2026-11-28T04:51:37Z` is historical) remains an application kill switch even if
cleanup is delayed.

For the CAL-PILOT staging project itself, the owner decided on 2026-11-24 not to renew: its labels and budget end on 2026-11-28 (`local.approved_end_date` in `main.tf`). The 2026-12-31 value is the approval ceiling that the C1 calendar configuration continues under.

Pass the owner-approved billing account through the sensitive
`TF_VAR_billing_account_id` environment variable for every plan and apply. The
configuration never infers or commits a billing account identifier.

Release sequencing is owned by `scripts/cal-pilot-release.ps1`: after the
reviewed foundation has been applied, it accepts immutable image digests,
deploys 0% revisions, runs authenticated synthetic smoke, moves the exact
revision traffic, points the Scheduler at the resulting private Worker URL,
publishes an expiring Hosting preview, configures Identity Platform, then enables
the application switches and resumes the Scheduler. The script never pauses the
Scheduler: pause it yourself before you start. Secret values are piped
directly from local files or generated memory to Secret Manager and are never
Terraform inputs or outputs. The final Terraform plan must pass the exact
Worker URL so the reviewed state agrees with the release update.

The 2026-08-31 extension does not rerun the release script or seed. Use
`scripts/cal-pilot-extend.ps1` only from the exact approved extension commit;
it verifies the frozen Cloud Run and Hosting baseline before changing only the
application expiry plus its anonymous audit. Firebase preview channels still
expire within 30 days, so `scripts/cal-pilot-renew-hosting.ps1` changes only the
channel `expireTime` in the final seven days and verifies that the Hosting
release version did not change.

The Scheduler declaration now records `paused = false` because the reviewed
2026-08-30 release already enabled that exact five-minute job. This is state
reconciliation only: an extension plan is acceptable only when it contains no
Scheduler action and exactly one in-place budget update.

After the extension and budget are applied, subsequent reviewed runtime updates
use `scripts/cal-pilot-update.ps1`, not the first-release script. The update
path verifies the prior rollback revisions／Hosting version and all six enabled
Secret versions, pauses Scheduler, disables both application switches, waits
for the expired-processing recovery index, runs 0% authenticated smoke,
performs the guarded legacy-candidate rebuild and full-sync verification,
publishes the matching Hosting build, then resumes Scheduler. Any failure
leaves the pilot stopped; it never reseeds, rotates secrets or changes Identity.
