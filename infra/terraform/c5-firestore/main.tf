locals {
  apply_enabled = var.exact_apply_authority_sha != "not_granted"
}

resource "google_project_service" "c5" {
  for_each           = toset(["firestore.googleapis.com"])
  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

resource "google_firestore_database" "synthetic" {
  project                           = var.project_id
  name                              = "(default)"
  location_id                       = var.region
  type                              = "FIRESTORE_NATIVE"
  concurrency_mode                  = "PESSIMISTIC"
  app_engine_integration_mode       = "DISABLED"
  point_in_time_recovery_enablement = "POINT_IN_TIME_RECOVERY_ENABLED"
  delete_protection_state           = "DELETE_PROTECTION_ENABLED"
  deletion_policy                   = "ABANDON"
  depends_on                        = [google_project_service.c5]

  lifecycle {
    # B-11: authority gates apply, never resource existence. A missing or
    # mismatched SHA fails the plan closed instead of planning destroys.
    precondition {
      condition     = local.apply_enabled
      error_message = "C5 requires exact_apply_authority_sha to be a granted 40-character SHA; resources are never removed by revoking it."
    }
  }
}

# C0-ENG-REC necessary baseline: same-location daily backup, 30-day retention.
# PITR is the 7-day window on the database. Apply is gated by the authority
# precondition on the database.
resource "google_firestore_backup_schedule" "daily" {
  project   = var.project_id
  database  = "(default)"
  retention = "2592000s"
  daily_recurrence {}
  depends_on = [google_firestore_database.synthetic]
}

# BACKUP-B-2026-11-15: weekly backup, 14-week retention (Firestore maximum).
resource "google_firestore_backup_schedule" "weekly" {
  project   = var.project_id
  database  = "(default)"
  retention = "8467200s"
  weekly_recurrence {
    day = "SUNDAY"
  }
  depends_on = [google_firestore_database.synthetic]
}

# CP-04 export staging (OWNER-BATCH-2026-09-29B item 2): export file chunks
# carry a `purgeAt` timestamp; Firestore TTL deletes them after it passes
# (policy: 7 days). TTL deletion is best-effort and usually within a day of
# purgeAt, so the API also refuses to serve any chunk past its purgeAt.
# Single-field indexing is disabled because nothing queries this field.
resource "google_firestore_field" "export_chunk_ttl" {
  project    = var.project_id
  database   = "(default)"
  collection = "bd_export_chunks"
  field      = "purgeAt"

  ttl_config {}
  index_config {}

  depends_on = [google_firestore_database.synthetic]
}

# Nightly calendar-check results (docs/architecture/calendar-invariants.md) carry
# a `purgeAt` timestamp 30 days after the run; Firestore TTL deletes them. Counts
# and codes only. Source only: deployment still needs the exact C5 apply authority.
resource "google_firestore_field" "invariant_run_ttl" {
  project    = var.project_id
  database   = "(default)"
  collection = "calendar_invariant_runs"
  field      = "purgeAt"

  ttl_config {}
  index_config {}

  depends_on = [google_firestore_database.synthetic]
}

# Patient return sessions expire logically after 15 minutes; their existing
# native Firestore purgeAt timestamp is set 24 hours beyond that expiry.
# This is source only: deployment still requires the exact C5 apply authority.
resource "google_firestore_field" "return_session_ttl" {
  project    = var.project_id
  database   = "(default)"
  collection = "return_sessions"
  field      = "purgeAt"

  ttl_config {}
  index_config {}

  depends_on = [google_firestore_database.synthetic]
}
