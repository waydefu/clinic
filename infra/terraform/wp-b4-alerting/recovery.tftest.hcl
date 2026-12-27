# Credential-free proof that every WP-B4 policy closes after sparse log data
# recovers and sends both opening and closure notifications.

mock_provider "google" {}

run "recovery_strategy_is_bounded" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-c1a01"
    alert_email_address       = "fixture\u0040example.invalid"
  }

  assert {
    condition = alltrue([
      for policy in google_monitoring_alert_policy.application :
      policy.conditions[0].condition_threshold[0].evaluation_missing_data == "EVALUATION_MISSING_DATA_INACTIVE"
    ])
    error_message = "Every WP-B4 application condition must close when sparse log data stops arriving."
  }

  assert {
    condition = alltrue([
      for policy in google_monitoring_alert_policy.application :
      policy.alert_strategy[0].auto_close == "1800s" &&
      length(policy.alert_strategy[0].notification_prompts) == 2 &&
      contains(policy.alert_strategy[0].notification_prompts, "OPENED") &&
      contains(policy.alert_strategy[0].notification_prompts, "CLOSED")
    ])
    error_message = "Every WP-B4 application policy must auto-close within 30 minutes and notify on open/close."
  }

  assert {
    condition = (
      google_monitoring_alert_policy.outbox_age[0].conditions[0].condition_threshold[0].evaluation_missing_data == "EVALUATION_MISSING_DATA_INACTIVE" &&
      google_monitoring_alert_policy.outbox_age[0].alert_strategy[0].auto_close == "1800s" &&
      contains(google_monitoring_alert_policy.outbox_age[0].alert_strategy[0].notification_prompts, "OPENED") &&
      contains(google_monitoring_alert_policy.outbox_age[0].alert_strategy[0].notification_prompts, "CLOSED")
    )
    error_message = "WP-B4 outbox-age recovery must be explicit and bounded."
  }

  assert {
    condition = (
      google_monitoring_alert_policy.iam_setiampolicy_application[0].conditions[0].condition_threshold[0].duration == "0s" &&
      google_monitoring_alert_policy.iam_setiampolicy_application[0].conditions[0].condition_threshold[0].evaluation_missing_data == null &&
      google_monitoring_alert_policy.iam_setiampolicy_application[0].alert_strategy[0].auto_close == "1800s" &&
      contains(google_monitoring_alert_policy.iam_setiampolicy_application[0].alert_strategy[0].notification_prompts, "OPENED") &&
      contains(google_monitoring_alert_policy.iam_setiampolicy_application[0].alert_strategy[0].notification_prompts, "CLOSED")
    )
    error_message = "WP-B4 IAM alert must open on one change and close by auto_close; Monitoring refuses evaluation_missing_data at 0s."
  }
}

run "silence_opens_an_alert_and_keeps_it_open" {
  command = plan

  variables {
    exact_apply_authority_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    project_id                = "beauessence-clinic-stg-c1a01"
    alert_email_address       = "fixture\u0040example.invalid"
  }

  assert {
    condition = (
      google_monitoring_alert_policy.outbox_silent[0].conditions[0].condition_threshold[0].comparison == "COMPARISON_LT" &&
      google_monitoring_alert_policy.outbox_silent[0].conditions[0].condition_threshold[0].threshold_value == 1 &&
      google_monitoring_alert_policy.outbox_silent[0].conditions[0].condition_threshold[0].evaluation_missing_data == "EVALUATION_MISSING_DATA_ACTIVE"
    )
    error_message = "No heartbeat at all, reported as zero or as no data, must violate the condition."
  }

  assert {
    condition = (
      google_monitoring_alert_policy.outbox_silent[0].conditions[0].condition_threshold[0].aggregations[0].alignment_period == "900s" &&
      google_monitoring_alert_policy.outbox_silent[0].conditions[0].condition_threshold[0].aggregations[0].cross_series_reducer == "REDUCE_SUM" &&
      google_monitoring_alert_policy.outbox_silent[0].conditions[0].condition_threshold[0].duration == "300s"
    )
    error_message = "One late line or a new revision must not look like silence."
  }

  assert {
    condition = (
      google_monitoring_alert_policy.outbox_silent[0].alert_strategy[0].auto_close == "604800s" &&
      contains(google_monitoring_alert_policy.outbox_silent[0].alert_strategy[0].notification_prompts, "OPENED") &&
      contains(google_monitoring_alert_policy.outbox_silent[0].alert_strategy[0].notification_prompts, "CLOSED")
    )
    error_message = "A silent worker must stay an open incident, with one message when it opens and one when it closes."
  }
}
