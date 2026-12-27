locals {
  apply_enabled = var.exact_apply_authority_sha != "not_granted"
  labels = {
    application = "c1-foundation"
    data_class  = "synthetic-only"
    environment = "staging"
    slice       = "c1"
  }
  # Keep in lockstep with docs/architecture/c0-engineering-recommendations.json
  # c1.apiAllowlist. C1 must not enable Firestore, Identity Platform, Cloud Run,
  # Scheduler or Artifact Registry.
  allowed_services = toset([
    "billingbudgets.googleapis.com",
    "cloudbilling.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com",
    "pubsub.googleapis.com",
    "secretmanager.googleapis.com",
    "storage.googleapis.com",
    "sts.googleapis.com"
  ])
  empty_secrets = toset([
    "c1-bootstrap-reserved"
  ])
}

data "google_project" "c1" {
  project_id = var.project_id

  lifecycle {
    # B-11: authority gates apply, never resource existence. A missing or
    # mismatched SHA fails the plan closed instead of planning destroys.
    precondition {
      condition     = local.apply_enabled
      error_message = "C1 requires exact_apply_authority_sha to be a granted 40-character SHA; resources are never removed by revoking it."
    }
  }
}

resource "google_project_service" "c1" {
  for_each           = local.allowed_services
  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

resource "google_service_account" "terraform_ci" {
  project      = var.project_id
  account_id   = "c1-terraform-ci"
  display_name = "C1 Terraform CI via WIF"
  description  = "Least-privilege CI account. No Owner/Editor. No datastore.user."
  disabled     = var.terraform_ci_disabled
}

resource "google_iam_workload_identity_pool" "github" {
  project                   = var.project_id
  workload_identity_pool_id = "c1-github"
  display_name              = "C1 GitHub WIF"
  description               = "GitHub Actions OIDC for waydefu/clinic. No long-lived keys."
  depends_on                = [google_project_service.c1]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-oidc"
  display_name                       = "GitHub OIDC"
  attribute_mapping = {
    "google.subject"                = "assertion.sub"
    "attribute.repository"          = "assertion.repository"
    "attribute.repository_id"       = "assertion.repository_id"
    "attribute.repository_owner_id" = "assertion.repository_owner_id"
    "attribute.ref"                 = "assertion.ref"
    "attribute.workflow_ref"        = "assertion.workflow_ref"
  }
  # B-02: the repository name alone can be re-registered after a rename or
  # transfer, so also pin the immutable numeric repository and owner ids and
  # the approved refs. The ids are required before any apply (variables.tf).
  attribute_condition = join(" && ", [
    "assertion.repository == '${var.github_repository}'",
    "assertion.repository_id == '${var.github_repository_id}'",
    "assertion.repository_owner_id == '${var.github_repository_owner_id}'",
    "assertion.ref in [${join(", ", [for ref in var.github_allowed_refs : "'${ref}'"])}]"
  ])
  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account_iam_member" "terraform_ci_wif" {
  for_each           = var.github_wif_binding_enabled ? toset(["enabled"]) : toset([])
  service_account_id = google_service_account.terraform_ci.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository_id/${var.github_repository_id}"
}

resource "google_project_iam_member" "terraform_ci" {
  for_each = toset([
    "roles/serviceusage.serviceUsageAdmin",
    "roles/iam.serviceAccountAdmin",
    "roles/iam.workloadIdentityPoolAdmin",
    "roles/secretmanager.admin",
    "roles/logging.admin",
    "roles/monitoring.admin",
    "roles/pubsub.admin"
  ])
  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.terraform_ci.email}"
}

resource "google_secret_manager_secret" "reserved" {
  for_each  = local.empty_secrets
  project   = var.project_id
  secret_id = each.value
  labels    = local.labels
  replication {
    user_managed {
      replicas { location = var.region }
    }
  }
  depends_on = [google_project_service.c1]
}

resource "google_logging_project_bucket_config" "c1" {
  project        = var.project_id
  location       = var.region
  bucket_id      = "c1-foundation"
  retention_days = 30
  depends_on     = [google_project_service.c1]
}

resource "google_pubsub_topic" "budget" {
  project    = var.project_id
  name       = "c1-budget-notifications"
  labels     = local.labels
  depends_on = [google_project_service.c1]
}

resource "google_pubsub_topic_iam_member" "budget_publisher" {
  project = var.project_id
  topic   = google_pubsub_topic.budget.name
  role    = "roles/pubsub.publisher"
  # Live Billing Budgets publishes as this system agent. The project-numbered
  # gcp-sa-billingbudgets agent is not provisioned on a new C1 project
  # (Pub/Sub IAM 400: service account does not exist).
  member = "serviceAccount:billing-budget-alert@system.gserviceaccount.com"
  depends_on = [
    google_project_service.c1,
    google_pubsub_topic.budget
  ]
}

resource "google_pubsub_topic_iam_member" "monitoring_publisher" {
  project = var.project_id
  topic   = google_pubsub_topic.budget.name
  role    = "roles/pubsub.publisher"
  # Monitoring creates this agent together with the project's first Pub/Sub
  # channel, so the channel comes first.
  member = "serviceAccount:service-${data.google_project.c1.number}@gcp-sa-monitoring-notification.iam.gserviceaccount.com"
  depends_on = [
    google_project_service.c1,
    google_monitoring_notification_channel.budget_pubsub
  ]
}

resource "google_billing_budget" "c1" {
  billing_account = var.billing_account_id
  display_name    = "C1 synthetic staging alerting budget"
  budget_filter {
    projects = ["projects/${data.google_project.c1.number}"]
  }
  amount {
    specified_amount {
      currency_code = "TWD"
      units         = tostring(var.budget_amount_twd)
    }
  }
  dynamic "threshold_rules" {
    for_each = toset([0.5, 0.8, 1.0])
    content {
      threshold_percent = threshold_rules.value
      spend_basis       = "CURRENT_SPEND"
    }
  }
  all_updates_rule {
    pubsub_topic                   = google_pubsub_topic.budget.id
    schema_version                 = "1.0"
    disable_default_iam_recipients = false
  }
  depends_on = [
    google_project_service.c1,
    google_pubsub_topic_iam_member.budget_publisher
  ]

  lifecycle {
    precondition {
      condition     = can(regex("^[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$", var.billing_account_id))
      error_message = "C1 apply requires a billing account via local tfvars; do not commit it."
    }
    precondition {
      condition     = var.project_id != "beauessence-clinic-stg-unapplied"
      error_message = "C1 apply requires a real isolated project id, not the unapplied placeholder."
    }
  }
}

resource "google_monitoring_notification_channel" "budget_pubsub" {
  project      = var.project_id
  display_name = "C1 budget Pub/Sub"
  type         = "pubsub"
  labels = {
    topic = google_pubsub_topic.budget.id
  }
  depends_on = [google_project_service.c1]
}

resource "google_logging_metric" "iam_setiampolicy" {
  project = var.project_id
  name    = "c1-iam-setiampolicy"
  # Each service writes its own method name (google.iam.admin.v1.SetIAMPolicy,
  # google.cloud.run.v2.Services.SetIamPolicy, storage.setIamPermissions); ":"
  # matches a substring and ignores case.
  filter = "protoPayload.methodName:\"SetIamPolicy\" OR protoPayload.methodName:\"setIamPermissions\""
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
  }
  depends_on = [google_project_service.c1]
}

# Uses the existing budget Pub/Sub channel — no email recipients
# in the repository (C0-ENG-REC). Apply is gated by the authority precondition. Do not invent named people.
resource "google_monitoring_alert_policy" "iam_setiampolicy" {
  project      = var.project_id
  display_name = "C1 IAM SetIamPolicy"
  combiner     = "OR"
  enabled      = true
  notification_channels = [
    google_monitoring_notification_channel.budget_pubsub.name
  ]
  # An open incident hides the next change to the same resource. The next zero
  # closes it; this does when no data arrives.
  alert_strategy {
    auto_close = "1800s"
  }
  conditions {
    display_name = "c1-iam-setiampolicy above zero"
    condition_threshold {
      # One change is enough: do not wait for a second one.
      filter          = "metric.type=\"logging.googleapis.com/user/c1-iam-setiampolicy\" AND resource.type=one_of(\"project\", \"audited_resource\", \"cloud_run_revision\", \"pubsub_topic\", \"pubsub_subscription\", \"service_account\", \"gcs_bucket\")"
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      aggregations {
        alignment_period   = "60s"
        per_series_aligner = "ALIGN_DELTA"
      }
      trigger {
        count = 1
      }
    }
  }
  documentation {
    content   = "C1 IAM SetIamPolicy log-based alert. Notify through the existing budget Pub/Sub topic. Email recipients stay out of the repository."
    mime_type = "text/markdown"
  }
  depends_on = [
    google_logging_metric.iam_setiampolicy,
    google_monitoring_notification_channel.budget_pubsub
  ]
}
