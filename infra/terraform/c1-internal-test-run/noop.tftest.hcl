# Credential-free proof that the default SHA creates zero Cloud Run resources.
# This is not apply and not Stage F cloud mutation.
#
# Every "_is_rejected" run below must expect a BLOCKING construct (var.*,
# a resource, an output). Never expect check.*: a check block only warns, so
# `terraform test` would pass while `terraform plan` still exits 0 (AUD-14).
# Required conditions live in variables.tf validations; a run that expects
# var.x fails with "Missing expected failure" if that validation stops blocking.

mock_provider "google" {}

run "default_sha_is_noop" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = ""
    api_image                 = ""
    worker_image              = ""
    secret_resource_version   = "not_granted"
  }

  assert {
    condition     = local.apply_enabled == false
    error_message = "C1 internal-test apply_enabled must be false when SHA is not_granted."
  }

  assert {
    condition     = length(google_cloud_run_v2_service.api) == 0
    error_message = "C1 internal-test must create zero API Cloud Run services when SHA is not_granted."
  }

  assert {
    condition     = length(google_cloud_run_v2_service.worker) == 0
    error_message = "C1 internal-test must create zero worker Cloud Run services when SHA is not_granted."
  }

  assert {
    condition     = length(google_cloud_run_v2_service.calendar_sync) == 0
    error_message = "C1 internal-test must create zero inbound Calendar services when SHA is not_granted."
  }

  assert {
    condition     = length(google_cloud_scheduler_job.calendar_invariants) == 0
    error_message = "C1 internal-test must create zero calendar-check schedulers when SHA is not_granted."
  }

  assert {
    condition     = length(google_service_account.calendar_sync) == 0
    error_message = "C1 internal-test must create zero inbound Calendar identities when SHA is not_granted."
  }

  assert {
    condition     = length(google_artifact_registry_repository.internal_test) == 0
    error_message = "C1 internal-test must create zero Artifact Registry repositories when SHA is not_granted."
  }

  assert {
    condition     = length(google_project_service.stage_f) == 0
    error_message = "C1 internal-test must enable zero APIs when SHA is not_granted."
  }

  assert {
    condition     = length(google_project_iam_custom_role.api_firebaseauth_session_runtime) == 0
    error_message = "C1 internal-test must create zero Firebase Auth session custom roles when SHA is not_granted."
  }

  assert {
    condition     = length(google_project_iam_member.api_firebaseauth_session_runtime) == 0
    error_message = "C1 internal-test must grant zero Firebase Auth session bindings when SHA is not_granted."
  }

  assert {
    condition     = length(local.api_secret_env_when_mounted) == 0
    error_message = "C1 internal-test must mount zero API secrets when SHA is not_granted."
  }

  assert {
    condition     = length(local.worker_secret_env_when_mounted) == 0
    error_message = "C1 internal-test must mount zero worker secrets when SHA is not_granted."
  }

  assert {
    condition     = length(google_project_iam_member.terraform_ci_stage_f) == 0
    error_message = "C1 internal-test must create zero Stage F CI project IAM grants when SHA is not_granted."
  }

  assert {
    condition     = length(google_service_account_iam_member.terraform_ci_act_as_runtime) == 0
    error_message = "C1 internal-test must create zero per-SA serviceAccountUser grants when SHA is not_granted."
  }

  assert {
    condition     = length(google_secret_manager_secret_iam_member.api_calendar_pilot_system_admin) == 0
    error_message = "C1 internal-test must grant zero maintainer allowlist bindings when SHA is not_granted."
  }
}

run "calendar_sync_prerequisites_without_sha_are_noop" {
  command = plan

  variables {
    calendar_sync_prerequisites_enabled = true
    project_id                          = "beauessence-clinic-stg-c1a01"
  }

  assert {
    condition     = length(google_service_account.calendar_sync) == 0 && length(google_secret_manager_secret.runtime) == 0
    error_message = "Calendar sync prerequisites must remain a zero-change plan without exact-SHA authority."
  }
}

run "named_sha_without_images_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-smoke1"
    firebase_auth_domain      = "beauessence-clinic-stg-c1a01.web.app"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  expect_failures = [
    var.api_image,
    var.worker_image
  ]
}

run "named_sha_with_digest_plans_isolated_run" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-smoke1"
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain      = "beauessence-clinic-stg-c1a01.web.app"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  assert {
    condition     = local.apply_enabled == true
    error_message = "C1 internal-test apply_enabled must be true for a 40-character SHA."
  }

  assert {
    condition     = length(google_cloud_run_v2_service.api) == 1
    error_message = "C1 internal-test must plan the API Cloud Run service when SHA-gated apply is on."
  }

  assert {
    condition     = google_cloud_run_v2_service.api[0].name == "internal-test-api"
    error_message = "API service id must be internal-test-api."
  }

  assert {
    condition     = google_cloud_run_v2_service.api[0].location == "asia-east1"
    error_message = "API region must be asia-east1."
  }

  assert {
    condition     = google_cloud_run_v2_service.worker[0].name == "internal-test-outbox"
    error_message = "Worker service id must be internal-test-outbox."
  }

  assert {
    condition     = google_cloud_scheduler_job.outbox_drain[0].paused == true
    error_message = "Outbox scheduler must stay paused until a Stage F packet unpauses it."
  }

  assert {
    condition     = google_cloud_scheduler_job.calendar_invariants[0].paused == true
    error_message = "The nightly calendar check must stay paused by default even with apply authority."
  }

  assert {
    condition     = google_cloud_scheduler_job.calendar_invariants[0].schedule == "30 3 * * *" && google_cloud_scheduler_job.calendar_invariants[0].time_zone == "Asia/Taipei"
    error_message = "The nightly calendar check must run at 03:30 Taipei time."
  }

  assert {
    condition = contains(
      keys(google_project_service.stage_f),
      "run.googleapis.com"
    )
    error_message = "Stage F source must declare run.googleapis.com enablement."
  }

  assert {
    condition     = var.firebase_auth_domain == "beauessence-clinic-stg-c1a01.web.app"
    error_message = "C1 apply plan must keep firebase_auth_domain on the authorized isolated preview host."
  }

  assert {
    condition     = !strcontains(var.firebase_auth_domain, "firebaseapp.com")
    error_message = "C1 runtime authDomain must not be firebaseapp.com."
  }

  assert {
    condition     = length(google_project_iam_custom_role.api_firebaseauth_session_runtime) == 1
    error_message = "C1 API must receive exactly one Firebase Auth session custom role when SHA-gated apply is on."
  }

  assert {
    condition     = google_project_iam_custom_role.api_firebaseauth_session_runtime[0].role_id == "clinicC1FirebaseAuthSessionRuntime"
    error_message = "C1 Firebase Auth session custom role id must be clinicC1FirebaseAuthSessionRuntime."
  }

  assert {
    condition     = google_project_iam_custom_role.api_firebaseauth_session_runtime[0].title == "Clinic C1 Firebase Auth Session Runtime"
    error_message = "C1 Firebase Auth session custom role title must remain Clinic C1 Firebase Auth Session Runtime."
  }

  assert {
    condition = toset(google_project_iam_custom_role.api_firebaseauth_session_runtime[0].permissions) == toset([
      "firebaseauth.users.get",
      "firebaseauth.users.createSession",
      "firebaseauth.users.update",
    ])
    error_message = "C1 Firebase Auth session custom role must contain exactly users.get, users.createSession and users.update."
  }

  assert {
    condition     = length(google_project_iam_member.api_firebaseauth_session_runtime) == 1
    error_message = "C1 API must receive exactly one Firebase Auth session custom-role binding when SHA-gated apply is on."
  }

  assert {
    condition = toset(keys(google_project_iam_member.terraform_ci_stage_f)) == toset([
      "roles/run.admin",
      "roles/artifactregistry.admin",
      "roles/cloudscheduler.admin"
    ])
    error_message = "Stage F CI project IAM must contain only run.admin, artifactregistry.admin and cloudscheduler.admin."
  }

  assert {
    condition = !contains(
      keys(google_project_iam_member.terraform_ci_stage_f),
      "roles/iam.serviceAccountUser"
    )
    error_message = "Stage F CI must not hold project-wide roles/iam.serviceAccountUser."
  }

  assert {
    condition = toset(keys(google_service_account_iam_member.terraform_ci_act_as_runtime)) == toset([
      "api",
      "worker",
      "scheduler",
      "builder"
    ])
    error_message = "Without calendar_sync prerequisites, CI serviceAccountUser must bind only to api, worker, scheduler and builder."
  }

  assert {
    condition = alltrue([
      for _, binding in google_service_account_iam_member.terraform_ci_act_as_runtime :
      binding.role == "roles/iam.serviceAccountUser" &&
      binding.member == "serviceAccount:c1-terraform-ci@${var.project_id}.iam.gserviceaccount.com"
    ])
    error_message = "Every per-SA CI act-as binding must grant roles/iam.serviceAccountUser to c1-terraform-ci."
  }

  # MAINTAINER-ROLE-2026-12-15: existing inputs without the optional maintainer
  # variables must plan no maintainer container, binding or env.
  assert {
    condition     = !contains(keys(google_secret_manager_secret.runtime), "c1-staff-system-admin-allowlist")
    error_message = "The default maintainer pin must not create the maintainer allowlist container."
  }

  assert {
    condition     = length(google_secret_manager_secret_iam_member.api_calendar_pilot_system_admin) == 0
    error_message = "The default maintainer pin must not grant the API access to the maintainer allowlist."
  }

  assert {
    condition = length([
      for env in google_cloud_run_v2_service.api[0].template[0].containers[0].env : env
      if env.name == "CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS"
    ]) == 0
    error_message = "The default maintainer pin must leave CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS unset (no maintainer)."
  }
}

run "business_delivery_maintenance_prerequisites_without_sha_are_noop" {
  command = plan

  variables {
    exact_apply_authority_sha                           = "not_granted"
    project_id                                          = "beauessence-clinic-stg-c1a01"
    business_delivery_maintenance_prerequisites_enabled = true
    business_delivery_maintenance_emails_secret_version = "not_granted"
  }

  assert {
    condition     = length(google_secret_manager_secret.runtime) == 0
    error_message = "Business Delivery maintenance preparation must create no Secret Manager resources without exact-SHA authority."
  }

  assert {
    condition     = length(google_secret_manager_secret_iam_member.api_business_delivery_maintenance) == 0
    error_message = "Business Delivery maintenance preparation must create no API secret binding without exact-SHA authority."
  }

  assert {
    condition     = length(google_cloud_run_v2_service.api) == 0
    error_message = "Business Delivery maintenance preparation must create no Cloud Run API without exact-SHA authority."
  }
}

run "business_delivery_maintenance_prerequisites_create_container_without_mount" {
  command = plan

  variables {
    exact_apply_authority_sha                           = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                                          = "beauessence-clinic-stg-c1a01"
    api_image                                           = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image                                        = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain                                = "beauessence-clinic-stg-c1a01.web.app"
    business_delivery_enabled                           = false
    business_delivery_maintenance_emails_secret_version = "not_granted"
    business_delivery_maintenance_prerequisites_enabled = true
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  assert {
    condition     = contains(keys(google_secret_manager_secret.runtime), "c1-business-delivery-maintenance-emails")
    error_message = "The explicitly enabled preparation stage must create the empty maintenance allowlist container."
  }

  assert {
    condition     = length(google_secret_manager_secret_iam_member.api_business_delivery_maintenance) == 1
    error_message = "The preparation stage must grant the API identity access to the maintenance allowlist secret."
  }

  assert {
    condition = length([
      for env in google_cloud_run_v2_service.api[0].template[0].containers[0].env : env
      if env.name == "BUSINESS_DELIVERY_MAINTENANCE_EMAILS"
    ]) == 0
    error_message = "The maintenance allowlist env must remain unmounted while its version is not_granted."
  }

  assert {
    condition = one([
      for env in google_cloud_run_v2_service.api[0].template[0].containers[0].env : env.value
      if env.name == "BUSINESS_DELIVERY_ENABLED"
    ]) == "false"
    error_message = "The first preparation stage must leave Business Delivery report routes disabled."
  }
}

run "business_delivery_enable_mounts_only_the_api_with_the_numeric_pin" {
  command = plan

  variables {
    exact_apply_authority_sha                           = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                                          = "beauessence-clinic-stg-c1a01"
    api_image                                           = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image                                        = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain                                = "beauessence-clinic-stg-c1a01.web.app"
    business_delivery_enabled                           = true
    business_delivery_policy_version                    = "BD-POLICY-2026-09-29"
    business_delivery_scope                             = "internal_synthetic"
    business_delivery_observed_since                    = "2030-09-01T00:00:00Z"
    business_delivery_maintenance_emails_secret_version = "7"
    business_delivery_maintenance_prerequisites_enabled = true
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = { GOOGLE_CALENDAR_ID = "2" }
  }

  assert {
    condition = {
      for env in google_cloud_run_v2_service.api[0].template[0].containers[0].env : env.name => env.value
      if contains(["BUSINESS_DELIVERY_ENABLED", "BUSINESS_DELIVERY_POLICY_VERSION", "BUSINESS_DELIVERY_SCOPE", "BUSINESS_DELIVERY_OBSERVED_SINCE"], env.name)
      } == {
      BUSINESS_DELIVERY_ENABLED        = "true"
      BUSINESS_DELIVERY_POLICY_VERSION = "BD-POLICY-2026-09-29"
      BUSINESS_DELIVERY_SCOPE          = "internal_synthetic"
      BUSINESS_DELIVERY_OBSERVED_SINCE = "2030-09-01T00:00:00Z"
    }
    error_message = "The enable stage must wire all four approved Business Delivery inputs to the API."
  }

  assert {
    condition = one([
      for env in google_cloud_run_v2_service.api[0].template[0].containers[0].env : env.value_source[0].secret_key_ref[0].version
      if env.name == "BUSINESS_DELIVERY_MAINTENANCE_EMAILS"
    ]) == "7"
    error_message = "The API maintenance secret must use the explicit numeric version, never latest."
  }

  assert {
    condition = length([
      for env in google_cloud_run_v2_service.worker[0].template[0].containers[0].env : env
      if env.name == "BUSINESS_DELIVERY_MAINTENANCE_EMAILS"
    ]) == 0
    error_message = "The worker must never mount the Business Delivery maintenance allowlist."
  }
}

run "business_delivery_enable_without_a_numeric_maintenance_pin_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha                           = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                                          = "beauessence-clinic-stg-c1a01"
    api_image                                           = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image                                        = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain                                = "beauessence-clinic-stg-c1a01.web.app"
    business_delivery_enabled                           = true
    business_delivery_policy_version                    = "BD-POLICY-2026-09-29"
    business_delivery_scope                             = "internal_synthetic"
    business_delivery_observed_since                    = "2030-09-01T00:00:00Z"
    business_delivery_maintenance_emails_secret_version = "not_granted"
    business_delivery_maintenance_prerequisites_enabled = true
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = { GOOGLE_CALENDAR_ID = "2" }
  }

  expect_failures = [google_cloud_run_v2_service.api]
}

run "calendar_pilot_system_admin_prerequisites_create_container_without_mount" {
  command = plan

  variables {
    exact_apply_authority_sha                         = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                                        = "beauessence-clinic-stg-c1a01"
    api_image                                         = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image                                      = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain                              = "beauessence-clinic-stg-c1a01.web.app"
    calendar_pilot_system_admin_secret_version        = "not_granted"
    calendar_pilot_system_admin_prerequisites_enabled = true
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = { GOOGLE_CALENDAR_ID = "2" }
  }

  assert {
    condition     = contains(keys(google_secret_manager_secret.runtime), "c1-staff-system-admin-allowlist")
    error_message = "The explicitly enabled preparation stage must create the empty maintainer allowlist container."
  }

  assert {
    condition     = length(google_secret_manager_secret_iam_member.api_calendar_pilot_system_admin) == 1
    error_message = "The preparation stage must grant the API identity access to the maintainer allowlist secret."
  }

  assert {
    condition = length([
      for env in google_cloud_run_v2_service.api[0].template[0].containers[0].env : env
      if env.name == "CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS"
    ]) == 0
    error_message = "The maintainer allowlist env must remain unmounted while its version is not_granted."
  }
}

run "calendar_pilot_system_admin_numeric_pin_mounts_only_the_api" {
  command = plan

  variables {
    exact_apply_authority_sha                         = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                                        = "beauessence-clinic-stg-c1a01"
    api_image                                         = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image                                      = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain                              = "beauessence-clinic-stg-c1a01.web.app"
    calendar_pilot_system_admin_secret_version        = "3"
    calendar_pilot_system_admin_prerequisites_enabled = true
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = { GOOGLE_CALENDAR_ID = "2" }
  }

  assert {
    condition     = length(google_secret_manager_secret_iam_member.api_calendar_pilot_system_admin) == 1
    error_message = "A numeric maintainer pin must keep the API-only access binding."
  }

  assert {
    condition = one([
      for env in google_cloud_run_v2_service.api[0].template[0].containers[0].env : env.value_source[0].secret_key_ref[0].secret
      if env.name == "CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS"
    ]) == "c1-staff-system-admin-allowlist"
    error_message = "The API maintainer allowlist must reference the c1-staff-system-admin-allowlist secret."
  }

  assert {
    condition = one([
      for env in google_cloud_run_v2_service.api[0].template[0].containers[0].env : env.value_source[0].secret_key_ref[0].version
      if env.name == "CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS"
    ]) == "3"
    error_message = "The API maintainer allowlist must use the explicit numeric version, never latest."
  }

  assert {
    condition = length([
      for env in google_cloud_run_v2_service.worker[0].template[0].containers[0].env : env
      if env.name == "CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS"
    ]) == 0
    error_message = "The worker must never mount the maintainer allowlist."
  }
}

run "latest_system_admin_pin_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha                  = "not_granted"
    firebase_auth_domain                       = ""
    calendar_pilot_system_admin_secret_version = "latest"
  }

  expect_failures = [
    var.calendar_pilot_system_admin_secret_version
  ]
}

run "calendar_sync_is_opt_in_keyless_and_paused" {
  command = plan

  variables {
    exact_apply_authority_sha              = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                             = "beauessence-clinic-stg-c1a01"
    api_image                              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image                           = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain                   = "beauessence-clinic-stg-c1a01.web.app"
    calendar_sync_enabled                  = true
    calendar_sync_pseudonym_secret_version = "1"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  assert {
    condition     = google_cloud_run_v2_service.calendar_sync["enabled"].name == "internal-test-calendar-sync"
    error_message = "C1 inbound sync must use the isolated service id."
  }

  assert {
    condition     = length(google_service_account.calendar_sync) == 1
    error_message = "C1 inbound sync must have a dedicated identity."
  }

  assert {
    condition     = google_cloud_run_v2_service.calendar_sync["enabled"].template[0].containers[0].args == tolist(["dist/calendar-sync/calendar-pilot-main.js"])
    error_message = "C1 inbound sync must override only the worker process entrypoint."
  }

  assert {
    condition     = length([for e in google_cloud_run_v2_service.calendar_sync["enabled"].template[0].containers[0].env : e if e.name == "CALENDAR_PILOT_WORKER_SERVICE_ACCOUNT_EMAIL"]) == 1
    error_message = "C1 inbound sync must expose exactly one worker service identity for ownership checks."
  }

  assert {
    condition     = google_cloud_run_v2_service.api[0].template[0].containers[0].resources[0].cpu_idle == true
    error_message = "The API must get CPU only while it handles a request."
  }

  assert {
    condition     = google_cloud_run_v2_service.worker[0].template[0].containers[0].resources[0].cpu_idle == true
    error_message = "The outbox worker must get CPU only while it handles a request."
  }

  assert {
    condition     = google_cloud_run_v2_service.calendar_sync["enabled"].template[0].containers[0].resources[0].cpu_idle == true
    error_message = "C1 inbound sync must get CPU only while it handles a request."
  }

  assert {
    condition     = google_cloud_scheduler_job.calendar_sync["enabled"].paused == true
    error_message = "C1 inbound sync scheduler must remain paused by default."
  }

  assert {
    condition     = google_cloud_scheduler_job.calendar_sync["enabled"].schedule == "*/5 * * * *"
    error_message = "C1 inbound sync scheduler must poll every 5 minutes."
  }

  assert {
    condition     = length(google_secret_manager_secret_iam_member.calendar_sync_pseudonym) == 1
    error_message = "C1 inbound sync must receive only its separately pinned pseudonym secret binding."
  }

  assert {
    condition     = length(google_secret_manager_secret_iam_member.calendar_sync_calendar_id) == 1
    error_message = "The inbound worker must get only its synthetic Calendar ID binding."
  }

  assert {
    condition = toset(keys(google_service_account_iam_member.terraform_ci_act_as_runtime)) == toset([
      "api",
      "worker",
      "scheduler",
      "builder",
      "calendar_sync"
    ])
    error_message = "With calendar_sync enabled, CI serviceAccountUser must bind to the five runtime service accounts only."
  }
}

run "calendar_sync_scheduler_may_be_unpaused" {
  command = plan

  variables {
    exact_apply_authority_sha              = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                             = "beauessence-clinic-stg-c1a01"
    api_image                              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image                           = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain                   = "beauessence-clinic-stg-c1a01.web.app"
    calendar_sync_enabled                  = true
    calendar_sync_schedule_paused          = false
    calendar_sync_pseudonym_secret_version = "1"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  assert {
    condition     = google_cloud_scheduler_job.calendar_sync["enabled"].paused == false
    error_message = "An approved window must be able to unpause the inbound sync scheduler."
  }

  assert {
    condition     = google_cloud_scheduler_job.calendar_sync["enabled"].schedule == "*/5 * * * *"
    error_message = "Unpaused inbound sync scheduler must poll every 5 minutes."
  }
}

run "calendar_sync_prerequisites_do_not_start_runtime" {
  command = plan

  variables {
    exact_apply_authority_sha           = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                          = "beauessence-clinic-stg-c1a01"
    api_image                           = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image                        = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain                = "beauessence-clinic-stg-c1a01.web.app"
    calendar_sync_prerequisites_enabled = true
    calendar_sync_enabled               = false
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  assert {
    condition     = length(google_service_account.calendar_sync) == 1
    error_message = "First stage must create the dedicated inbound identity."
  }

  assert {
    condition     = length(google_secret_manager_secret.runtime) == 6
    error_message = "First stage must create the pseudonym secret container."
  }

  assert {
    condition     = length(google_cloud_run_v2_service.calendar_sync) == 0
    error_message = "First stage must not mount a secret version or start inbound sync."
  }

  assert {
    condition     = length(google_cloud_scheduler_job.calendar_sync) == 0
    error_message = "First stage must not create the inbound Scheduler job."
  }

  assert {
    condition = toset(keys(google_service_account_iam_member.terraform_ci_act_as_runtime)) == toset([
      "api",
      "worker",
      "scheduler",
      "builder",
      "calendar_sync"
    ])
    error_message = "With calendar_sync prerequisites active, CI serviceAccountUser must bind to all five runtime service accounts."
  }
}

run "calendar_sync_refuses_another_staging_project" {
  command = plan

  variables {
    exact_apply_authority_sha              = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                             = "beauessence-clinic-stg-smoke1"
    api_image                              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image                           = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain                   = "beauessence-clinic-stg-c1a01.web.app"
    calendar_sync_enabled                  = true
    calendar_sync_pseudonym_secret_version = "1"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  expect_failures = [
    var.project_id
  ]
}

run "latest_image_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = ""
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/api:latest"
  }

  expect_failures = [
    var.api_image
  ]
}

run "staging_project_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = ""
    project_id                = "beauessence-clinic-staging"
  }

  expect_failures = [
    var.project_id
  ]
}

run "wrong_region_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = ""
    region                    = "us-central1"
  }

  expect_failures = [
    var.region
  ]
}

run "production_service_name_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = ""
    api_service_id            = "production-api"
  }

  expect_failures = [
    var.api_service_id
  ]
}

run "named_sha_without_auth_domain_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-smoke1"
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain      = ""
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  expect_failures = [
    var.firebase_auth_domain
  ]
}

run "expired_preview_auth_domain_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = "beauessence-clinic-stg-c1a01--internal-preproduction-3u85hkcz.web.app"
  }

  expect_failures = [
    var.firebase_auth_domain
  ]
}

run "firebaseapp_auth_domain_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = "beauessence-clinic-stg-c1a01.firebaseapp.com"
  }

  expect_failures = [
    var.firebase_auth_domain
  ]
}

run "staging_auth_domain_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = "beauessence-clinic-staging.firebaseapp.com"
  }

  expect_failures = [
    var.firebase_auth_domain
  ]
}

run "production_auth_domain_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = "beauessence.com.tw"
  }

  expect_failures = [
    var.firebase_auth_domain
  ]
}

run "unrelated_auth_domain_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = "example.com"
  }

  expect_failures = [
    var.firebase_auth_domain
  ]
}

run "auth_domain_with_scheme_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = "https://beauessence-clinic-stg-c1a01.web.app"
  }

  expect_failures = [
    var.firebase_auth_domain
  ]
}

run "current_c1_input_pins_calendar_to_explicit_approved_version" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-smoke1"
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain      = "beauessence-clinic-stg-c1a01.web.app"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  assert {
    condition     = var.worker_secret_versions.GOOGLE_CALENDAR_ID == "2"
    error_message = "Current C1 fixture must supply Calendar pin 2 as an explicit input."
  }

  assert {
    condition     = local.resolved_google_calendar_id_secret_version == var.worker_secret_versions.GOOGLE_CALENDAR_ID
    error_message = "Resolved Calendar secret version must equal the explicit worker input."
  }

  assert {
    condition     = local.planned_worker_secret_mount_versions["GOOGLE_CALENDAR_ID"] == var.worker_secret_versions.GOOGLE_CALENDAR_ID
    error_message = "Worker Calendar mount must use the explicit worker input pin."
  }

  assert {
    condition     = local.planned_api_secret_mount_versions["CALENDAR_PILOT_FIREBASE_WEB_API_KEY"] == "1"
    error_message = "Current C1 fixture must mount the explicit API pin, not the Calendar pin."
  }
}

run "changing_another_pin_cannot_alter_calendar" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-smoke1"
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain      = "beauessence-clinic-stg-c1a01.web.app"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "4"
      CALENDAR_PILOT_MANAGER_EMAILS       = "5"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "6"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  assert {
    condition     = local.resolved_google_calendar_id_secret_version == var.worker_secret_versions.GOOGLE_CALENDAR_ID
    error_message = "Calendar pin must remain the explicit worker input when API pins change."
  }

  assert {
    condition     = local.planned_worker_secret_mount_versions["GOOGLE_CALENDAR_ID"] == var.worker_secret_versions.GOOGLE_CALENDAR_ID
    error_message = "Changing API pins must not alter the worker Calendar mount."
  }

  assert {
    condition     = local.planned_api_secret_mount_versions["CALENDAR_PILOT_FIREBASE_WEB_API_KEY"] == "4"
    error_message = "API web-api-key mount must follow its own pin."
  }

  assert {
    condition     = local.planned_api_secret_mount_versions["CALENDAR_PILOT_MANAGER_EMAILS"] == "5"
    error_message = "API manager-allowlist mount must follow its own pin."
  }

  assert {
    condition     = local.planned_api_secret_mount_versions["CALENDAR_PILOT_FRONT_DESK_EMAILS"] == "6"
    error_message = "API front-desk-allowlist mount must follow its own pin."
  }

  assert {
    condition     = local.planned_worker_secret_mount_versions["GOOGLE_CALENDAR_ID"] != local.planned_api_secret_mount_versions["CALENDAR_PILOT_FIREBASE_WEB_API_KEY"]
    error_message = "Calendar mount version must stay independent of the API web-api-key pin."
  }
}

run "future_calendar_pin_follows_explicit_input_only" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-smoke1"
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain      = "beauessence-clinic-stg-c1a01.web.app"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "3"
    }
  }

  assert {
    condition     = var.worker_secret_versions.GOOGLE_CALENDAR_ID == "3"
    error_message = "Future-version fixture must supply Calendar pin 3 as an explicit input."
  }

  assert {
    condition     = local.resolved_google_calendar_id_secret_version == var.worker_secret_versions.GOOGLE_CALENDAR_ID
    error_message = "A later authorized Calendar rotation must resolve from the worker input only."
  }

  assert {
    condition     = local.planned_worker_secret_mount_versions["GOOGLE_CALENDAR_ID"] == var.worker_secret_versions.GOOGLE_CALENDAR_ID
    error_message = "Worker Calendar mount must follow a future explicit input without a source invariant."
  }

  assert {
    condition     = local.planned_api_secret_mount_versions["CALENDAR_PILOT_FIREBASE_WEB_API_KEY"] == "1"
    error_message = "A Calendar input change must not rewrite API secret pins."
  }
}

run "retired_shared_pin_cannot_govern_all_mounts" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-smoke1"
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain      = "beauessence-clinic-stg-c1a01.web.app"
    secret_resource_version   = "1"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "4"
      CALENDAR_PILOT_MANAGER_EMAILS       = "4"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "4"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  assert {
    condition     = var.secret_resource_version == "1"
    error_message = "This fixture keeps the retired shared pin set to 1 to prove it cannot govern mounts."
  }

  assert {
    condition     = local.planned_worker_secret_mount_versions["GOOGLE_CALENDAR_ID"] == var.worker_secret_versions.GOOGLE_CALENDAR_ID
    error_message = "Retired secret_resource_version must not pin worker Calendar."
  }

  assert {
    condition     = local.planned_worker_secret_mount_versions["GOOGLE_CALENDAR_ID"] != var.secret_resource_version
    error_message = "Worker Calendar mount must not equal the retired shared pin."
  }

  assert {
    condition     = local.planned_api_secret_mount_versions["CALENDAR_PILOT_FIREBASE_WEB_API_KEY"] == "4"
    error_message = "API mounts must follow api_secret_versions, not the retired shared pin."
  }

  assert {
    condition     = local.planned_api_secret_mount_versions["CALENDAR_PILOT_FIREBASE_WEB_API_KEY"] != var.secret_resource_version
    error_message = "API mounts must not equal the retired shared pin."
  }
}

run "missing_calendar_pin_on_apply_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-smoke1"
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain      = "beauessence-clinic-stg-c1a01.web.app"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "not_granted"
    }
  }

  # The variable validation blocks the plan, so nothing can be mounted at all.
  # That is stronger than the former assertion that only the missing mount was
  # skipped, and Terraform no longer evaluates mount locals after a blocked plan.
  expect_failures = [
    var.worker_secret_versions
  ]
}

run "missing_calendar_sync_pseudonym_pin_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-c1a01"
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain      = "beauessence-clinic-stg-c1a01.web.app"
    calendar_sync_enabled     = true
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  expect_failures = [
    var.calendar_sync_pseudonym_secret_version
  ]
}

run "missing_api_pin_on_apply_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-smoke1"
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain      = "beauessence-clinic-stg-c1a01.web.app"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "not_granted"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  expect_failures = [
    var.api_secret_versions
  ]

  assert {
    condition     = local.resolved_google_calendar_id_secret_version == var.worker_secret_versions.GOOGLE_CALENDAR_ID
    error_message = "A missing API pin must not rewrite the Calendar input."
  }
}

run "latest_calendar_pin_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = ""
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "latest"
    }
  }

  expect_failures = [
    var.worker_secret_versions
  ]
}

run "latest_api_pin_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = ""
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "latest"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
  }

  expect_failures = [
    var.api_secret_versions
  ]
}

run "latest_retired_shared_pin_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = ""
    secret_resource_version   = "latest"
  }

  expect_failures = [
    var.secret_resource_version
  ]
}

run "source_sha_defaults_to_the_apply_authority" {
  command = plan

  variables {
    exact_apply_authority_sha              = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                             = "beauessence-clinic-stg-c1a01"
    api_image                              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image                           = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain                   = "beauessence-clinic-stg-c1a01.web.app"
    calendar_sync_enabled                  = true
    calendar_sync_pseudonym_secret_version = "1"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  assert {
    condition     = one([for e in google_cloud_run_v2_service.api[0].template[0].containers[0].env : e.value if e.name == "INTERNAL_TEST_SOURCE_SHA"]) == var.exact_apply_authority_sha
    error_message = "Without an API source SHA, the API must report the apply authority SHA."
  }

  assert {
    condition     = one([for e in google_cloud_run_v2_service.worker[0].template[0].containers[0].env : e.value if e.name == "INTERNAL_TEST_SOURCE_SHA"]) == var.exact_apply_authority_sha
    error_message = "Without a worker source SHA, the outbox must report the apply authority SHA."
  }

  assert {
    condition     = one([for e in google_cloud_run_v2_service.calendar_sync["enabled"].template[0].containers[0].env : e.value if e.name == "INTERNAL_TEST_SOURCE_SHA"]) == var.exact_apply_authority_sha
    error_message = "Without a worker source SHA, inbound sync must report the apply authority SHA."
  }
}

run "each_image_reports_the_commit_it_was_built_from" {
  command = plan

  variables {
    exact_apply_authority_sha              = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    api_source_sha                         = "cccccccccccccccccccccccccccccccccccccccc"
    worker_source_sha                      = "dddddddddddddddddddddddddddddddddddddddd"
    project_id                             = "beauessence-clinic-stg-c1a01"
    api_image                              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image                           = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain                   = "beauessence-clinic-stg-c1a01.web.app"
    calendar_sync_enabled                  = true
    calendar_sync_pseudonym_secret_version = "1"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  assert {
    condition     = one([for e in google_cloud_run_v2_service.api[0].template[0].containers[0].env : e.value if e.name == "INTERNAL_TEST_SOURCE_SHA"]) == var.api_source_sha
    error_message = "The API must report the commit its image was built from, not the apply authority SHA."
  }

  assert {
    condition     = one([for e in google_cloud_run_v2_service.worker[0].template[0].containers[0].env : e.value if e.name == "INTERNAL_TEST_SOURCE_SHA"]) == var.worker_source_sha
    error_message = "The outbox must report the commit the worker image was built from."
  }

  assert {
    condition     = one([for e in google_cloud_run_v2_service.calendar_sync["enabled"].template[0].containers[0].env : e.value if e.name == "INTERNAL_TEST_SOURCE_SHA"]) == var.worker_source_sha
    error_message = "Inbound sync runs the worker image and must report the worker build commit."
  }
}

run "abbreviated_source_sha_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "not_granted"
    firebase_auth_domain      = ""
    api_source_sha            = "ffa5d33"
    worker_source_sha         = "latest"
  }

  expect_failures = [
    var.api_source_sha,
    var.worker_source_sha
  ]
}

# AUD-14: required conditions block the plan instead of warning.

run "calendar_sync_prerequisites_without_sha_on_another_project_are_rejected" {
  command = plan

  variables {
    calendar_sync_prerequisites_enabled = true
    project_id                          = "beauessence-clinic-stg-smoke1"
  }

  expect_failures = [
    var.project_id
  ]
}

run "named_sha_with_worker_image_from_another_project_is_rejected" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-smoke1"
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-smoke1/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-other1/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain      = "beauessence-clinic-stg-c1a01.web.app"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  expect_failures = [
    var.worker_image
  ]
}

run "booking_enabled_without_expiry_is_rejected" {
  command = plan

  variables {
    internal_test_booking_enabled        = true
    internal_test_booking_expires_at_utc = ""
  }

  expect_failures = [
    var.internal_test_booking_expires_at_utc
  ]
}

run "booking_enabled_with_expiry_is_accepted" {
  command = plan

  variables {
    internal_test_booking_enabled        = true
    internal_test_booking_expires_at_utc = "2030-01-01T00:00:00Z"
  }

  assert {
    condition     = var.internal_test_booking_enabled == true && local.apply_enabled == false
    error_message = "Booking with an expiry must plan, and without a SHA it stays a no-op."
  }
}

run "default_database_declares_no_env" {
  command = plan

  variables {
    exact_apply_authority_sha              = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                             = "beauessence-clinic-stg-c1a01"
    api_image                              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image                           = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain                   = "beauessence-clinic-stg-c1a01.web.app"
    calendar_sync_enabled                  = true
    calendar_sync_pseudonym_secret_version = "1"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  assert {
    condition = length(flatten([
      for service in [
        google_cloud_run_v2_service.api[0],
        google_cloud_run_v2_service.worker[0],
        google_cloud_run_v2_service.calendar_sync["enabled"]
      ] : [for env in service.template[0].containers[0].env : env.value if env.name == "FIRESTORE_DATABASE_ID"]
    ])) == 0
    error_message = "Without firestore_database_id no service may get FIRESTORE_DATABASE_ID, or the plan changes."
  }
}

run "restored_database_reaches_every_service" {
  command = plan

  variables {
    exact_apply_authority_sha              = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                             = "beauessence-clinic-stg-c1a01"
    api_image                              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image                           = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain                   = "beauessence-clinic-stg-c1a01.web.app"
    calendar_sync_enabled                  = true
    calendar_sync_pseudonym_secret_version = "1"
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
    firestore_database_id = "restore-synthetic"
  }

  assert {
    condition = join(",", flatten([
      for service in [
        google_cloud_run_v2_service.api[0],
        google_cloud_run_v2_service.worker[0],
        google_cloud_run_v2_service.calendar_sync["enabled"]
      ] : [for env in service.template[0].containers[0].env : env.value if env.name == "FIRESTORE_DATABASE_ID"]
    ])) == "restore-synthetic,restore-synthetic,restore-synthetic"
    error_message = "The API, the outbox worker and the inbound sync must open the same restored database."
  }
}

run "malformed_database_id_is_rejected" {
  command = plan

  variables {
    firestore_database_id = "Restore_Synthetic"
  }

  expect_failures = [
    var.firestore_database_id
  ]
}

run "uuid_like_database_id_is_rejected" {
  command = plan

  variables {
    firestore_database_id = "f47ac10b-58cc-4372-a567-0e02b2c3d479"
  }

  expect_failures = [
    var.firestore_database_id
  ]
}

run "default_step_up_adds_only_the_backup_list_grant" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-c1a01"
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain      = run.named_sha_with_digest_plans_isolated_run.firebase_auth_domain
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
  }

  assert {
    condition = length(concat(
      values(google_kms_key_ring.step_up),
      values(google_kms_crypto_key.step_up),
      values(google_kms_crypto_key_iam_member.step_up_api)
    )) == 0
    error_message = "Without staff_step_up_key_enabled there must be no key ring, key or key grant."
  }

  assert {
    condition = length(google_project_service.stage_f) == 4 && length([
      for env in google_cloud_run_v2_service.api[0].template[0].containers[0].env : env.name
      if startswith(env.name, "STAFF_STEP_UP_")
    ]) == 0
    error_message = "With the defaults the API must get no STAFF_STEP_UP_* value and no new Google API may be enabled."
  }

  assert {
    condition = (
      google_project_iam_member.worker_backups_viewer[0].role == "roles/datastore.backupsViewer" &&
      google_project_iam_member.worker_backups_viewer[0].project == "beauessence-clinic-stg-c1a01"
    )
    error_message = "The outbox worker needs the read-only role on the backup list."
  }
}

run "step_up_without_sha_is_noop" {
  command = plan

  variables {
    staff_step_up_key_enabled     = true
    staff_step_up_mode            = "server"
    staff_step_up_enrollment_open = true
  }

  assert {
    condition = length(concat(
      values(google_kms_key_ring.step_up),
      values(google_kms_crypto_key.step_up),
      values(google_kms_crypto_key_iam_member.step_up_api)
    )) == 0
    error_message = "The step-up inputs must remain a zero-change plan without exact-SHA authority."
  }

  assert {
    condition     = length(google_project_iam_member.worker_backups_viewer) == 0
    error_message = "The backup list grant must not exist without exact-SHA authority."
  }
}

run "step_up_key_is_created_and_named_in_one_plan" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-c1a01"
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain      = run.named_sha_with_digest_plans_isolated_run.firebase_auth_domain
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
    staff_step_up_key_enabled     = true
    staff_step_up_enrollment_open = true
  }

  assert {
    condition = (
      contains(keys(google_project_service.stage_f), "cloudkms.googleapis.com") &&
      google_kms_key_ring.step_up["enabled"].name == "c1-staff-step-up" &&
      google_kms_key_ring.step_up["enabled"].location == "asia-east1"
    )
    error_message = "The key ring must be c1-staff-step-up in asia-east1, with the Cloud KMS API enabled."
  }

  assert {
    condition = (
      google_kms_crypto_key.step_up["enabled"].name == "authenticator-secrets" &&
      google_kms_crypto_key.step_up["enabled"].purpose == "ENCRYPT_DECRYPT" &&
      google_kms_crypto_key.step_up["enabled"].rotation_period == "7776000s" &&
      google_kms_crypto_key.step_up["enabled"].version_template[0].algorithm == "GOOGLE_SYMMETRIC_ENCRYPTION" &&
      google_kms_crypto_key.step_up["enabled"].version_template[0].protection_level == "SOFTWARE"
    )
    error_message = "The key must be one software-protected symmetric key that rotates every 90 days."
  }

  # Known at plan time although this plan creates the key; the window check
  # stops on a value that is not.
  assert {
    condition = (
      google_kms_crypto_key_iam_member.step_up_api["enabled"].crypto_key_id == "projects/beauessence-clinic-stg-c1a01/locations/asia-east1/keyRings/c1-staff-step-up/cryptoKeys/authenticator-secrets" &&
      google_kms_crypto_key_iam_member.step_up_api["enabled"].role == "roles/cloudkms.cryptoKeyEncrypterDecrypter"
    )
    error_message = "The API must get encrypt and decrypt on that one key, by its full name."
  }

  assert {
    condition = {
      for env in google_cloud_run_v2_service.api[0].template[0].containers[0].env : env.name => env.value
      if startswith(env.name, "STAFF_STEP_UP_")
      } == {
      STAFF_STEP_UP_MODE       = "firebase"
      STAFF_STEP_UP_ENROLLMENT = "true"
      STAFF_STEP_UP_KMS_KEY    = "projects/beauessence-clinic-stg-c1a01/locations/asia-east1/keyRings/c1-staff-step-up/cryptoKeys/authenticator-secrets"
    }
    error_message = "The API must get exactly the three step-up values."
  }

  assert {
    condition = length({
      for env in google_cloud_run_v2_service.worker[0].template[0].containers[0].env : env.name => env.value
      if startswith(env.name, "STAFF_STEP_UP_")
    }) == 0
    error_message = "The worker must get no step-up value."
  }
}

run "step_up_server_mode_keeps_enrollment_closed_unless_opened" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-c1a01"
    api_image                 = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker_image              = "asia-east1-docker.pkg.dev/beauessence-clinic-stg-c1a01/internal-test/worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    firebase_auth_domain      = run.named_sha_with_digest_plans_isolated_run.firebase_auth_domain
    api_secret_versions = {
      CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "1"
      CALENDAR_PILOT_MANAGER_EMAILS       = "1"
      CALENDAR_PILOT_FRONT_DESK_EMAILS    = "1"
    }
    worker_secret_versions = {
      GOOGLE_CALENDAR_ID = "2"
    }
    staff_step_up_key_enabled = true
    staff_step_up_mode        = "server"
  }

  assert {
    condition = [
      for env in google_cloud_run_v2_service.api[0].template[0].containers[0].env : "${env.name}=${env.value}"
      if contains(["STAFF_STEP_UP_ENROLLMENT", "STAFF_STEP_UP_MODE"], env.name)
    ] == ["STAFF_STEP_UP_ENROLLMENT=false", "STAFF_STEP_UP_MODE=server"]
    error_message = "Server mode must say that enrollment is closed."
  }
}

run "step_up_server_mode_without_key_is_rejected" {
  command = plan

  variables {
    staff_step_up_mode = "server"
  }

  expect_failures = [
    var.staff_step_up_mode
  ]
}

run "step_up_unknown_mode_is_rejected" {
  command = plan

  variables {
    staff_step_up_key_enabled = true
    staff_step_up_mode        = "off"
  }

  expect_failures = [
    var.staff_step_up_mode
  ]
}

run "step_up_enrollment_without_key_is_rejected" {
  command = plan

  variables {
    staff_step_up_enrollment_open = true
  }

  expect_failures = [
    var.staff_step_up_enrollment_open
  ]
}
