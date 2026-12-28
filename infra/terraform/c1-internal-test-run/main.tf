locals {
  apply_enabled                      = var.exact_apply_authority_sha != "not_granted"
  calendar_sync_prerequisites_active = var.calendar_sync_prerequisites_enabled || var.calendar_sync_enabled
  numeric_secret_version             = "^[0-9]+$"
  # Independent per-service pins. var.secret_resource_version is retired and
  # must not appear on any mount. Whether each pin is numeric is enforced for
  # apply by the variable validations in variables.tf, not by a check block.
  business_delivery_maintenance_pin_numeric = can(regex(
    local.numeric_secret_version,
    var.business_delivery_maintenance_emails_secret_version
  ))
  business_delivery_maintenance_prerequisites_active = (
    var.business_delivery_maintenance_prerequisites_enabled ||
    local.business_delivery_maintenance_pin_numeric
  )
  # MAINTAINER-ROLE-2026-12-15: optional maintainer (system_admin) allowlist.
  # Same two-stage shape as the maintenance emails above; with the defaults it
  # adds no container, binding or env, so existing inputs plan unchanged.
  calendar_pilot_system_admin_pin_numeric = can(regex(
    local.numeric_secret_version,
    var.calendar_pilot_system_admin_secret_version
  ))
  calendar_pilot_system_admin_prerequisites_active = (
    var.calendar_pilot_system_admin_prerequisites_enabled ||
    local.calendar_pilot_system_admin_pin_numeric
  )
  resolved_google_calendar_id_secret_version = var.worker_secret_versions.GOOGLE_CALENDAR_ID
  # Source SHA follows the image, not the approval: re-approving a later
  # commit must not rewrite the env of an image built earlier.
  api_source_sha    = var.api_source_sha != "" ? var.api_source_sha : var.exact_apply_authority_sha
  worker_source_sha = var.worker_source_sha != "" ? var.worker_source_sha : var.exact_apply_authority_sha
  labels = {
    application = "c1-internal-test-run"
    data_class  = "synthetic-only"
    environment = "staging"
    slice       = "stage-f"
  }
  required_services = setunion(
    toset([
      "run.googleapis.com",
      "artifactregistry.googleapis.com",
      "cloudbuild.googleapis.com",
      "cloudscheduler.googleapis.com"
    ]),
    var.staff_step_up_key_enabled ? toset(["cloudkms.googleapis.com"]) : toset([])
  )
  # STAFF-STEP-UP-2026-12-17. The full key name is written out, not read from
  # google_kms_crypto_key.step_up: the plan that creates the key must already
  # show the name, or scripts/c1-window-plan-check.mjs stops on an unknown value.
  step_up_key_ring = "c1-staff-step-up"
  step_up_key      = "authenticator-secrets"
  step_up_key_name = "projects/${var.project_id}/locations/${var.region}/keyRings/${local.step_up_key_ring}/cryptoKeys/${local.step_up_key}"
  # c1-calendar-service-account-json is a leftover empty container from the
  # key-JSON attempt. It is not mounted. Stage F worker auth is CLOUD_ADC.
  runtime_secrets = setunion(
    toset([
      "c1-staff-firebase-web-api-key",
      "c1-staff-manager-allowlist",
      "c1-staff-front-desk-allowlist",
      "c1-calendar-service-account-json",
      "c1-synthetic-calendar-id"
    ]),
    local.business_delivery_maintenance_prerequisites_active ? toset(["c1-business-delivery-maintenance-emails"]) : toset([]),
    local.calendar_pilot_system_admin_prerequisites_active ? toset(["c1-staff-system-admin-allowlist"]) : toset([]),
    local.calendar_sync_prerequisites_active ? toset(["c1-calendar-pseudonym-key"]) : toset([])
  )
  api_secret_env = {
    CALENDAR_PILOT_FIREBASE_WEB_API_KEY = "c1-staff-firebase-web-api-key"
    CALENDAR_PILOT_MANAGER_EMAILS       = "c1-staff-manager-allowlist"
    CALENDAR_PILOT_FRONT_DESK_EMAILS    = "c1-staff-front-desk-allowlist"
  }
  worker_secret_env = {
    GOOGLE_CALENDAR_ID = "c1-synthetic-calendar-id"
  }
  api_secret_env_when_mounted = local.apply_enabled ? {
    for env_name, secret_id in local.api_secret_env :
    env_name => secret_id
    if can(regex(local.numeric_secret_version, var.api_secret_versions[env_name]))
  } : {}
  worker_secret_env_when_mounted = local.apply_enabled ? {
    for env_name, secret_id in local.worker_secret_env :
    env_name => secret_id
    if can(regex(local.numeric_secret_version, var.worker_secret_versions[env_name]))
  } : {}
  planned_api_secret_mount_versions = {
    for env_name, secret_id in local.api_secret_env_when_mounted :
    env_name => var.api_secret_versions[env_name]
  }
  planned_worker_secret_mount_versions = {
    for env_name, secret_id in local.worker_secret_env_when_mounted :
    env_name => var.worker_secret_versions[env_name]
  }
}

# REQUIRED conditions are enforced by `validation` blocks in variables.tf
# (images, Calendar-sync project, booking expiry, authDomain, secret pins), so an
# invalid configuration makes `terraform plan` exit non-zero. A `check` block
# only reports a warning: plan still exits 0 and the configuration can be
# applied. Do not express a required condition as a `check` block;
# scripts/terraform-required-conditions.test.mjs refuses any `check` block that
# it does not list as advisory.

resource "google_project_service" "stage_f" {
  for_each           = local.apply_enabled ? local.required_services : toset([])
  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

resource "google_artifact_registry_repository" "internal_test" {
  count         = local.apply_enabled ? 1 : 0
  project       = var.project_id
  location      = var.region
  repository_id = "internal-test"
  description   = "Immutable SHA-tagged isolated internal-test images"
  format        = "DOCKER"
  labels        = local.labels
  depends_on    = [google_project_service.stage_f]
}

resource "google_service_account" "api" {
  count        = local.apply_enabled ? 1 : 0
  project      = var.project_id
  account_id   = "internal-test-api"
  display_name = "Isolated internal-test API"
  description  = "Least privilege runtime. No Owner/Editor. Public booking stays accountless at the API layer."
}

resource "google_service_account" "worker" {
  count        = local.apply_enabled ? 1 : 0
  project      = var.project_id
  account_id   = "internal-test-outbox"
  display_name = "Isolated internal-test outbox worker"
  description  = "Calendar projection worker. No unauthenticated invoke. No production Calendar."
}

resource "google_service_account" "calendar_sync" {
  for_each     = local.apply_enabled ? (local.calendar_sync_prerequisites_active ? toset(["enabled"]) : toset([])) : toset([])
  project      = var.project_id
  account_id   = "internal-test-calendar-sync"
  display_name = "Isolated synthetic Calendar inbound worker"
  description  = "Candidate detection only. Separate from the existing outbox worker."
}

resource "google_service_account" "scheduler" {
  count        = local.apply_enabled ? 1 : 0
  project      = var.project_id
  account_id   = "internal-test-scheduler"
  display_name = "Isolated internal-test outbox scheduler"
}

resource "google_service_account" "builder" {
  count        = local.apply_enabled ? 1 : 0
  project      = var.project_id
  account_id   = "internal-test-builder"
  display_name = "Isolated internal-test image builder"
}

resource "google_project_iam_member" "api_firestore" {
  count   = local.apply_enabled ? 1 : 0
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.api[0].email}"
}

# Least-privilege Auth lookup, session-cookie mint and token revocation for
# isolated C1 API.
# verifyIdToken(idToken, true) needs firebaseauth.users.get.
# createSessionCookie needs firebaseauth.users.createSession.
# revokeRefreshTokens needs firebaseauth.users.update. Do not grant Auth
# Viewer/Editor/Admin, Identity Toolkit Editor/Admin, user creation/deletion,
# email-sending permissions, or this role to the worker.
resource "google_project_iam_custom_role" "api_firebaseauth_session_runtime" {
  count       = local.apply_enabled ? 1 : 0
  project     = var.project_id
  role_id     = "clinicC1FirebaseAuthSessionRuntime"
  title       = "Clinic C1 Firebase Auth Session Runtime"
  description = "Least-privilege Auth lookup, session-cookie mint and token revocation for isolated C1 API. The update permission is limited to Firebase token validity and does not grant user creation, deletion or email sending."
  permissions = [
    "firebaseauth.users.get",
    "firebaseauth.users.createSession",
    "firebaseauth.users.update",
  ]
}

resource "google_project_iam_member" "api_firebaseauth_session_runtime" {
  count   = local.apply_enabled ? 1 : 0
  project = var.project_id
  role    = google_project_iam_custom_role.api_firebaseauth_session_runtime[0].name
  member  = "serviceAccount:${google_service_account.api[0].email}"
  depends_on = [
    google_project_iam_custom_role.api_firebaseauth_session_runtime
  ]
}

resource "google_project_iam_member" "worker_firestore" {
  count   = local.apply_enabled ? 1 : 0
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.worker[0].email}"
}

# The drain looks for a recent backup and writes the line that alerts when there
# is none (apps/worker/src/backup-watch.ts). This role only lists and reads
# backups; it cannot restore or delete one.
resource "google_project_iam_member" "worker_backups_viewer" {
  count   = local.apply_enabled ? 1 : 0
  project = var.project_id
  role    = "roles/datastore.backupsViewer"
  member  = "serviceAccount:${google_service_account.worker[0].email}"
}

resource "google_project_iam_member" "calendar_sync_firestore" {
  for_each = local.apply_enabled ? (local.calendar_sync_prerequisites_active ? toset(["enabled"]) : toset([])) : toset([])
  project  = var.project_id
  role     = "roles/datastore.user"
  member   = "serviceAccount:${google_service_account.calendar_sync["enabled"].email}"
}

resource "google_project_iam_member" "builder_logging" {
  count   = local.apply_enabled ? 1 : 0
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.builder[0].email}"
}

resource "google_artifact_registry_repository_iam_member" "builder_images" {
  count      = local.apply_enabled ? 1 : 0
  project    = var.project_id
  location   = google_artifact_registry_repository.internal_test[0].location
  repository = google_artifact_registry_repository.internal_test[0].name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.builder[0].email}"
}

resource "google_artifact_registry_repository_iam_member" "runtime_images" {
  for_each = local.apply_enabled ? merge(
    {
      api    = google_service_account.api[0].email
      worker = google_service_account.worker[0].email
    },
    local.calendar_sync_prerequisites_active ? {
      calendar_sync = google_service_account.calendar_sync["enabled"].email
    } : {}
  ) : {}
  project    = var.project_id
  location   = google_artifact_registry_repository.internal_test[0].location
  repository = google_artifact_registry_repository.internal_test[0].name
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${each.value}"
}

resource "google_project_iam_member" "terraform_ci_stage_f" {
  for_each = local.apply_enabled ? toset([
    "roles/run.admin",
    "roles/artifactregistry.admin",
    "roles/cloudscheduler.admin"
  ]) : toset([])
  project = var.project_id
  role    = each.value
  member  = "serviceAccount:c1-terraform-ci@${var.project_id}.iam.gserviceaccount.com"
}

resource "google_service_account_iam_member" "terraform_ci_act_as_runtime" {
  for_each = local.apply_enabled ? merge(
    {
      api       = google_service_account.api[0].name
      worker    = google_service_account.worker[0].name
      scheduler = google_service_account.scheduler[0].name
      builder   = google_service_account.builder[0].name
    },
    local.calendar_sync_prerequisites_active ? {
      calendar_sync = google_service_account.calendar_sync["enabled"].name
    } : {}
  ) : {}
  service_account_id = each.value
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:c1-terraform-ci@${var.project_id}.iam.gserviceaccount.com"
}

resource "google_secret_manager_secret" "runtime" {
  for_each  = local.apply_enabled ? local.runtime_secrets : toset([])
  project   = var.project_id
  secret_id = each.value
  labels    = local.labels
  replication {
    user_managed {
      replicas { location = var.region }
    }
  }

  lifecycle {
    # Secret versions hold values that are in neither Terraform state nor git.
    # A plan that would destroy or replace a container (for example the
    # maintenance-emails one once its prerequisites flag and numeric pin are
    # both off) must fail instead of deleting every version.
    prevent_destroy = true
  }
}

resource "google_secret_manager_secret_iam_member" "api" {
  for_each  = local.apply_enabled ? local.api_secret_env_when_mounted : {}
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime[each.value].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.api[0].email}"
}

resource "google_secret_manager_secret_iam_member" "api_business_delivery_maintenance" {
  for_each  = local.apply_enabled ? (local.business_delivery_maintenance_prerequisites_active ? toset(["enabled"]) : toset([])) : toset([])
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime["c1-business-delivery-maintenance-emails"].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.api[0].email}"
}

resource "google_secret_manager_secret_iam_member" "api_calendar_pilot_system_admin" {
  for_each  = local.apply_enabled ? (local.calendar_pilot_system_admin_prerequisites_active ? toset(["enabled"]) : toset([])) : toset([])
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime["c1-staff-system-admin-allowlist"].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.api[0].email}"
}

resource "google_secret_manager_secret_iam_member" "worker" {
  for_each  = local.apply_enabled ? local.worker_secret_env_when_mounted : {}
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime[each.value].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.worker[0].email}"
}

resource "google_secret_manager_secret_iam_member" "calendar_sync_pseudonym" {
  for_each  = local.apply_enabled ? (local.calendar_sync_prerequisites_active ? toset(["enabled"]) : toset([])) : toset([])
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime["c1-calendar-pseudonym-key"].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.calendar_sync["enabled"].email}"
}

resource "google_secret_manager_secret_iam_member" "calendar_sync_calendar_id" {
  for_each  = local.apply_enabled ? (local.calendar_sync_prerequisites_active ? toset(["enabled"]) : toset([])) : toset([])
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime["c1-synthetic-calendar-id"].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.calendar_sync["enabled"].email}"
}

# Encrypts the secret behind each employee's authenticator. Losing the key, or
# any of its versions, loses every authenticator: rotation encrypts new data with
# a new version and does not re-encrypt what is stored.
resource "google_kms_key_ring" "step_up" {
  for_each   = local.apply_enabled ? (var.staff_step_up_key_enabled ? toset(["enabled"]) : toset([])) : toset([])
  project    = var.project_id
  name       = local.step_up_key_ring
  location   = var.region
  depends_on = [google_project_service.stage_f]

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_kms_crypto_key" "step_up" {
  for_each        = local.apply_enabled ? (var.staff_step_up_key_enabled ? toset(["enabled"]) : toset([])) : toset([])
  name            = local.step_up_key
  key_ring        = google_kms_key_ring.step_up["enabled"].id
  purpose         = "ENCRYPT_DECRYPT"
  rotation_period = "7776000s" # 90 days
  labels          = local.labels

  version_template {
    algorithm        = "GOOGLE_SYMMETRIC_ENCRYPTION"
    protection_level = "SOFTWARE"
  }

  lifecycle {
    prevent_destroy = true
  }
}

# On this one key and only for the API. The worker and the owner's scripts never
# read an authenticator secret.
resource "google_kms_crypto_key_iam_member" "step_up_api" {
  for_each      = local.apply_enabled ? (var.staff_step_up_key_enabled ? toset(["enabled"]) : toset([])) : toset([])
  crypto_key_id = local.step_up_key_name
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = "serviceAccount:${google_service_account.api[0].email}"
  depends_on    = [google_kms_crypto_key.step_up]
}

resource "google_cloud_run_v2_service" "api" {
  count               = local.apply_enabled ? 1 : 0
  project             = var.project_id
  name                = var.api_service_id
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = true
  labels              = local.labels
  depends_on = [
    google_project_service.stage_f,
    google_secret_manager_secret_iam_member.api_business_delivery_maintenance,
    google_secret_manager_secret_iam_member.api_calendar_pilot_system_admin,
    google_kms_crypto_key_iam_member.step_up_api
  ]

  template {
    service_account                  = google_service_account.api[0].email
    timeout                          = "60s"
    max_instance_request_concurrency = 80
    execution_environment            = "EXECUTION_ENVIRONMENT_GEN2"
    scaling {
      min_instance_count = 0
      max_instance_count = 3
    }
    containers {
      name  = "api"
      image = var.api_image
      ports {
        container_port = 8080
      }
      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        # With a resources block, CPU stays allocated between requests unless this
        # is true
        # (https://github.com/hashicorp/terraform-provider-google/blob/v7.46.1/website/docs/r/cloud_run_v2_service.html.markdown,
        # 2026-12-28). So work has to end before the answer does.
        cpu_idle = true
      }
      startup_probe {
        http_get {
          path = "/v1/health/live"
          port = 8080
        }
        period_seconds    = 10
        timeout_seconds   = 3
        failure_threshold = 12
      }
      liveness_probe {
        http_get {
          path = "/v1/health/live"
          port = 8080
        }
        period_seconds  = 20
        timeout_seconds = 3
      }
      env {
        name  = "GOOGLE_CLOUD_PROJECT"
        value = var.project_id
      }
      env {
        name  = "HOST"
        value = "0.0.0.0"
      }
      # Cloud Run v2 reserves PORT and injects it from container_port.
      env {
        name  = "ALLOW_NON_LOOPBACK_BIND"
        value = "true"
      }
      # Firebase Hosting rewrite and the Cloud Run frontend are the two
      # controlled proxy hops. Trusting only the final hop fragments one
      # client across Google frontend addresses and defeats durable limits.
      env {
        name  = "TRUSTED_PROXY_HOPS"
        value = "2"
      }
      env {
        name  = "INTERNAL_TEST_BOOKING_ENABLED"
        value = var.internal_test_booking_enabled ? "true" : "false"
      }
      env {
        name  = "INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC"
        value = var.internal_test_booking_expires_at_utc
      }
      env {
        name  = "BUSINESS_DELIVERY_ENABLED"
        value = var.business_delivery_enabled ? "true" : "false"
      }
      env {
        name  = "BUSINESS_DELIVERY_POLICY_VERSION"
        value = var.business_delivery_policy_version
      }
      env {
        name  = "BUSINESS_DELIVERY_SCOPE"
        value = var.business_delivery_scope
      }
      env {
        name  = "BUSINESS_DELIVERY_OBSERVED_SINCE"
        value = var.business_delivery_observed_since
      }
      env {
        name  = "INTERNAL_TEST_SOURCE_SHA"
        value = local.api_source_sha
      }
      env {
        name  = "CALENDAR_PILOT_FIREBASE_AUTH_DOMAIN"
        value = var.firebase_auth_domain
      }
      dynamic "env" {
        for_each = local.apply_enabled ? local.api_secret_env_when_mounted : {}
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.runtime[env.value].secret_id
              version = var.api_secret_versions[env.key]
            }
          }
        }
      }

      # Absent by default: every process then opens (default), and the plan is
      # unchanged. One input for all services, so they cannot be split.
      dynamic "env" {
        for_each = toset(compact([var.firestore_database_id]))
        content {
          name  = "FIRESTORE_DATABASE_ID"
          value = env.value
        }
      }
      # All three or none: with the defaults the API gets no STAFF_STEP_UP_* and
      # the plan is unchanged.
      dynamic "env" {
        for_each = toset(var.staff_step_up_key_enabled ? [var.staff_step_up_mode] : [])
        content {
          name  = "STAFF_STEP_UP_MODE"
          value = env.value
        }
      }
      dynamic "env" {
        for_each = toset(var.staff_step_up_key_enabled ? [tostring(var.staff_step_up_enrollment_open)] : [])
        content {
          name  = "STAFF_STEP_UP_ENROLLMENT"
          value = env.value
        }
      }
      dynamic "env" {
        for_each = toset(var.staff_step_up_key_enabled ? [local.step_up_key_name] : [])
        content {
          name  = "STAFF_STEP_UP_KMS_KEY"
          value = env.value
        }
      }
      dynamic "env" {
        for_each = local.apply_enabled && local.business_delivery_maintenance_pin_numeric ? toset(["enabled"]) : toset([])
        content {
          name = "BUSINESS_DELIVERY_MAINTENANCE_EMAILS"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.runtime["c1-business-delivery-maintenance-emails"].secret_id
              version = var.business_delivery_maintenance_emails_secret_version
            }
          }
        }
      }
      dynamic "env" {
        for_each = local.apply_enabled && local.calendar_pilot_system_admin_pin_numeric ? toset(["enabled"]) : toset([])
        content {
          name = "CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.runtime["c1-staff-system-admin-allowlist"].secret_id
              version = var.calendar_pilot_system_admin_secret_version
            }
          }
        }
      }
    }
  }

  traffic {
    type    = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
    percent = 100
  }

  lifecycle {
    # Firebase Hosting pinTag adds a tagged 0% revision. Do not strip it.
    ignore_changes = [traffic]

    precondition {
      condition = (
        (!local.business_delivery_maintenance_prerequisites_active || var.project_id == "beauessence-clinic-stg-c1a01") &&
        (!var.business_delivery_enabled || (
          contains(["BD-POLICY-2026-09-29", "BD-POLICY-2026-11-24"], var.business_delivery_policy_version) &&
          var.business_delivery_scope == "internal_synthetic" &&
          var.business_delivery_observed_since != "" &&
          local.business_delivery_maintenance_pin_numeric
        ))
      )
      error_message = "Business Delivery maintenance prerequisites and report routes are restricted to the exact C1 synthetic project; enabling reports also requires the approved policy and scope, a valid UTC observed-since timestamp, and a numeric maintenance email Secret Manager version."
    }
  }
}

resource "google_cloud_run_v2_service" "worker" {
  count               = local.apply_enabled ? 1 : 0
  project             = var.project_id
  name                = var.worker_service_id
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = true
  labels              = local.labels
  depends_on          = [google_project_service.stage_f]

  # Scheduler OIDC hits run.app. IAM grants only the scheduler SA
  # run.invoker. Unauthenticated drain remains denied.

  template {
    service_account                  = google_service_account.worker[0].email
    timeout                          = "240s"
    max_instance_request_concurrency = 1
    execution_environment            = "EXECUTION_ENVIRONMENT_GEN2"
    scaling {
      min_instance_count = 0
      max_instance_count = 1
    }
    containers {
      name  = "worker"
      image = var.worker_image
      ports {
        container_port = 8080
      }
      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle = true
      }
      startup_probe {
        http_get {
          path = "/live"
          port = 8080
        }
        period_seconds    = 10
        timeout_seconds   = 3
        failure_threshold = 12
      }
      liveness_probe {
        http_get {
          path = "/live"
          port = 8080
        }
        period_seconds  = 20
        timeout_seconds = 3
      }
      env {
        name  = "GOOGLE_CLOUD_PROJECT"
        value = var.project_id
      }
      env {
        name  = "HOST"
        value = "0.0.0.0"
      }
      # Cloud Run v2 reserves PORT and injects it from container_port.
      env {
        name  = "INTERNAL_TEST_OUTBOX_EXECUTION"
        value = "cloud"
      }
      env {
        name  = "INTERNAL_TEST_OUTBOX_PROCESSING_ENABLED"
        value = var.worker_processing_enabled ? "true" : "false"
      }
      env {
        name  = "GOOGLE_CALENDAR_INTEGRATION_MODE"
        value = "test"
      }
      env {
        name  = "GOOGLE_CALENDAR_AUTH"
        value = "CLOUD_ADC"
      }
      env {
        name  = "INTERNAL_TEST_SOURCE_SHA"
        value = local.worker_source_sha
      }
      dynamic "env" {
        for_each = local.apply_enabled ? local.worker_secret_env_when_mounted : {}
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.runtime[env.value].secret_id
              version = var.worker_secret_versions[env.key]
            }
          }
        }
      }

      dynamic "env" {
        for_each = toset(compact([var.firestore_database_id]))
        content {
          name  = "FIRESTORE_DATABASE_ID"
          value = env.value
        }
      }
    }
  }

  traffic {
    type    = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
    percent = 100
  }

  lifecycle {
    ignore_changes = [traffic]
  }
}

resource "google_cloud_run_v2_service" "calendar_sync" {
  for_each            = local.apply_enabled ? (var.calendar_sync_enabled ? toset(["enabled"]) : toset([])) : toset([])
  project             = var.project_id
  name                = var.calendar_sync_service_id
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = true
  labels              = local.labels
  depends_on          = [google_project_service.stage_f]

  template {
    service_account                  = google_service_account.calendar_sync["enabled"].email
    timeout                          = "240s"
    max_instance_request_concurrency = 1
    execution_environment            = "EXECUTION_ENVIRONMENT_GEN2"
    scaling {
      min_instance_count = 0
      max_instance_count = 1
    }
    containers {
      name    = "calendar-sync"
      image   = var.worker_image
      command = ["node"]
      args    = ["dist/calendar-sync/calendar-pilot-main.js"]
      ports {
        container_port = 8080
      }
      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle = true
      }
      startup_probe {
        http_get {
          path = "/live"
          port = 8080
        }
        period_seconds    = 10
        timeout_seconds   = 3
        failure_threshold = 12
      }
      liveness_probe {
        http_get {
          path = "/live"
          port = 8080
        }
        period_seconds  = 20
        timeout_seconds = 3
      }
      env {
        name  = "GOOGLE_CLOUD_PROJECT"
        value = var.project_id
      }
      env {
        name  = "HOST"
        value = "0.0.0.0"
      }
      env {
        name  = "CALENDAR_PILOT_RUNTIME_MODE"
        value = "C1_SYNTHETIC_ADC"
      }
      env {
        name  = "CALENDAR_PILOT_WORKER_SERVICE_ACCOUNT_EMAIL"
        value = google_service_account.calendar_sync["enabled"].email
      }
      env {
        name  = "GOOGLE_CALENDAR_AUTH"
        value = "CLOUD_ADC"
      }
      env {
        name  = "INTERNAL_TEST_SOURCE_SHA"
        value = local.worker_source_sha
      }
      dynamic "env" {
        for_each = local.apply_enabled ? local.worker_secret_env_when_mounted : {}
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.runtime[env.value].secret_id
              version = var.worker_secret_versions[env.key]
            }
          }
        }
      }

      dynamic "env" {
        for_each = toset(compact([var.firestore_database_id]))
        content {
          name  = "FIRESTORE_DATABASE_ID"
          value = env.value
        }
      }
      env {
        name = "CALENDAR_PILOT_PSEUDONYM_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.runtime["c1-calendar-pseudonym-key"].secret_id
            version = var.calendar_sync_pseudonym_secret_version
          }
        }
      }
    }
  }

  traffic {
    type    = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
    percent = 100
  }

  lifecycle {
    ignore_changes = [traffic]
  }
}

resource "google_cloud_run_v2_service_iam_member" "api_hosting_invoke" {
  count    = local.apply_enabled ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.api[0].name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

resource "google_cloud_run_v2_service_iam_member" "worker_scheduler_invoke" {
  count    = local.apply_enabled ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.worker[0].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.scheduler[0].email}"
}

resource "google_cloud_run_v2_service_iam_member" "calendar_sync_scheduler_invoke" {
  for_each = local.apply_enabled ? (var.calendar_sync_enabled ? toset(["enabled"]) : toset([])) : toset([])
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.calendar_sync["enabled"].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.scheduler[0].email}"
}

resource "google_cloud_scheduler_job" "outbox_drain" {
  count            = local.apply_enabled ? 1 : 0
  project          = var.project_id
  region           = var.region
  name             = "internal-test-outbox-drain"
  description      = "Isolated outbox drain; paused until a Stage F packet unpauses processing."
  schedule         = "* * * * *"
  time_zone        = "UTC"
  paused           = var.worker_schedule_paused
  attempt_deadline = "240s"
  retry_config {
    retry_count          = 2
    min_backoff_duration = "10s"
    max_backoff_duration = "60s"
    max_doublings        = 2
  }
  http_target {
    uri         = "${google_cloud_run_v2_service.worker[0].uri}/tasks/outbox-drain"
    http_method = "POST"
    oidc_token {
      service_account_email = google_service_account.scheduler[0].email
      audience              = google_cloud_run_v2_service.worker[0].uri
    }
  }
  depends_on = [google_project_service.stage_f]
}

# Nightly read-only check that the calendar still matches the bookings
# (docs/architecture/calendar-invariants.md). Reads Google Calendar and
# Firestore only; writes one small result document. Paused by default: enabling
# it needs an approved window. One retry covers a run that stored no result at
# all (the worker was not reachable); a run that could not read everything
# stores an incomplete result, answers 200 and is not tried again.
resource "google_cloud_scheduler_job" "calendar_invariants" {
  count            = local.apply_enabled ? 1 : 0
  project          = var.project_id
  region           = var.region
  name             = "internal-test-calendar-invariants"
  description      = "Nightly read-only calendar invariants check, 03:30 Asia/Taipei; paused unless an approved window sets calendar_invariants_schedule_paused=false."
  schedule         = "30 3 * * *"
  time_zone        = "Asia/Taipei"
  paused           = var.calendar_invariants_schedule_paused
  attempt_deadline = "240s"
  retry_config {
    retry_count          = 1
    min_backoff_duration = "300s"
    max_backoff_duration = "300s"
    max_doublings        = 0
  }
  http_target {
    uri         = "${google_cloud_run_v2_service.worker[0].uri}/calendar/invariants"
    http_method = "POST"
    oidc_token {
      service_account_email = google_service_account.scheduler[0].email
      audience              = google_cloud_run_v2_service.worker[0].uri
    }
  }
  depends_on = [google_project_service.stage_f]
}

resource "google_cloud_scheduler_job" "calendar_sync" {
  for_each         = local.apply_enabled ? (var.calendar_sync_enabled ? toset(["enabled"]) : toset([])) : toset([])
  project          = var.project_id
  region           = var.region
  name             = "internal-test-calendar-sync"
  description      = "Bounded C1 synthetic inbound sync every 5 minutes; paused unless an approved window sets calendar_sync_schedule_paused=false."
  schedule         = "*/5 * * * *"
  time_zone        = "UTC"
  paused           = var.calendar_sync_schedule_paused
  attempt_deadline = "240s"
  retry_config {
    retry_count          = 0
    min_backoff_duration = "10s"
    max_backoff_duration = "10s"
    max_doublings        = 0
  }
  http_target {
    uri         = "${google_cloud_run_v2_service.calendar_sync["enabled"].uri}/tasks/calendar-sync"
    http_method = "POST"
    oidc_token {
      service_account_email = google_service_account.scheduler[0].email
      audience              = google_cloud_run_v2_service.calendar_sync["enabled"].uri
    }
  }
  depends_on = [google_project_service.stage_f]
}
