import { createHash } from 'node:crypto';
import { access, readFile, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import process from 'node:process';

import { isDirectRun } from './direct-run.mjs';
import { reviewNodeEngine } from './check-node-engine.mjs';

const isDirectInvocation = isDirectRun(import.meta.url);

const requiredPaths = [
  'README.md',
  'AGENTS.md',
  'GOVERNANCE.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  '.github/CODEOWNERS',
  'docs/INDEX.md',
  'docs/state/current.json',
  'docs/state/current.md',
  'docs/state/conflicts.md',
  'docs/governance/waivers.json',
  '.env.example',
  'docs/README.md',
  'docs/HISTORY.md',
  'docs/document-lifecycle.md',
  'docs/enterprise-appointment-project-plan.md',
  'docs/archive/clinic-zerocost-proposal.md',
  'docs/product/open-decisions.md',
  'docs/product/test-only-sandbox-baseline.md',
  'docs/product/test-only-scheduling-follow-up-workbench.md',
  'docs/architecture/domain-boundaries.md',
  'docs/architecture/production-target-architecture-2026-07-23.md',
  'docs/architecture/api-v1-contract.md',
  'docs/architecture/web-quality-gates-2026-07-24.md',
  'docs/architecture/infrastructure-and-operations-plan-2026-07-24.md',
  'docs/architecture/worker-runtime-and-reconciliation-plan-2026-07-24.md',
  'docs/runbooks/manual-accessibility-test.md',
  'docs/runbooks/backup-and-restore.md',
  'docs/runbooks/incident-response.md',
  'docs/architecture/firestore-local-baseline.md',
  'docs/architecture/first-stage-c0-authority.md',
  'docs/architecture/first-stage-c1-c6-execution.md',
  'docs/architecture/c0-engineering-recommendations.md',
  'docs/architecture/c0-engineering-recommendations.json',
  'docs/reviews/2026-09-11-c0-engineering-acceptance.md',
  'docs/runbooks/c1-local-execution-packet.md',
  'docs/runbooks/c2-c6-local-execution-packet.md',
  'docs/phase-0-local-development.md',
  'docs/phase-1-execution-plan.md',
  'docs/implementation/phase-1-booking-mvp-execution-log.md',
  'docs/integration/booking-web-vendor-evaluation.md',
  'docs/reviews/2026-08-22-booking-mvp-final-ui-owner-acceptance.md',
  'docs/reviews/2026-08-22-booking-mvp-final-ui-synthetic-preview-deployment.md',
  'docs/legal/privacy-policy-draft.md',
  'docs/design/test-only-operations-ui.md',
  'docs/legal/phase-1-privacy-approval-packet.md',
  'docs/product/phase-1-decision-register.md',
  'docs/product/phase-1-owner-words.md',
  'docs/product/luna-local-project-completion-master-plan.md',
  'docs/product/luna-local-authorized-playbook.md',
  'docs/product/current-execution-and-approval-plan.md',
  'docs/product/full-project-master-plan-2026-07-31.md',
  'docs/product/full-project-execution-book-2026-07-31.md',
  'docs/product/owner-requests-consolidated-2026-07-31.md',
  'docs/product/production-readiness-delivery-plan-2026-07-23.md',
  'docs/product/phase-1-chinese-approval-checklist.md',
  'docs/product/phase-1-appointment-operations-approval-packet.md',
  'docs/product/phase-1-case-management-payroll-approval-packet.md',
  'docs/product/phase-1-integration-launch-approval-packet.md',
  'docs/security/privacy-policy-checklist.md',
  'docs/security/taiwan-privacy-legal-baseline.md',
  'docs/payroll/month-close-spec.md',
  'docs/runbooks/calendar-sync-failure.md',
  'docs/runbooks/stage-e-operational.md',
  'docs/architecture/stage-e-monitoring.md',
  'docs/architecture/stage-f-deployed-acceptance-matrix.md',
  'docs/architecture/stage-f-source-readiness.md',
  'docs/templates/stage-f-exact-sha-authority-packet.md',
  'docs/reviews/2026-09-15-stage-f-e1-e7-source-closeout.md',
  'docs/reviews/2026-09-15-stage-f-source-remediation.md',
  'docs/reviews/2026-09-16-c1-firebase-auth-domain-parameterization.md',
  'docs/reviews/2026-09-16-cal-pilot-totp-enroll-reauth.md',
  'docs/architecture/synthetic-web-modular-architecture.md',
  'docs/reviews/manager-workflow-analysis-and-remediation-2026-07-21.md',
  'docs/reviews/codebase-analysis-and-remediation-2026-07-21.md',
  'docs/runbooks/synthetic-online-preview.md',
  'docs/reviews/2026-07-20-implementation-readiness-review.md',
  'docs/reviews/2026-07-23-enterprise-production-readiness-review.md',
  'docs/reviews/2026-07-26-local-operations-rehearsal.md',
  'docs/reviews/stage-0-checkpoint-a-2026-07-24.md',
  'docs/reviews/phase-1-entry-checkpoint-2026-07-20.md',
  'docs/reviews/phase-1-approval-gate.md',
  'docs/reviews/phase-1-test-only-checkpoint-2026-07-20.md',
  'docs/reviews/phase-1-synthetic-case-workload-checkpoint-2026-07-20.md',
  'docs/reviews/phase-1-synthetic-online-preview-checkpoint-2026-07-21.md',
  'docs/adr/0001-domain-api-is-the-only-write-path.md',
  'docs/adr/0003-firestore-direct-client-access-is-deny-by-default.md',
  'docs/adr/0004-browser-and-server-share-one-compiled-domain.md',
  'docs/adr/0005-patient-intake-and-appointment-command-are-separate.md',
  'infra/terraform/README.md',
  'firebase.json',
  'firebase.isolated-preview.json',
  'firebase.isolated-api-preview.json',
  'scripts/internal-test-booking-smoke.mjs',
  'scripts/internal-test-booking-smoke.test.mjs',
  'scripts/internal-test-preview-plan.mjs',
  'scripts/internal-test-preview-plan.test.mjs',
  'scripts/internal-test-c1-identity.mjs',
  'scripts/internal-test-image-names.mjs',
  'scripts/c1-config-contract.mjs',
  'scripts/firestore-index-plan.mjs',
  'scripts/stage-f-deployment-graph.mjs',
  'scripts/stage-f-source-closeout.test.mjs',
  'scripts/stage-f-synthetic-schedule-bootstrap.mjs',
  'scripts/stage-f-human-alert-proof.mjs',
  'scripts/stage-f-source-remediation.test.mjs',
  'scripts/c1-internal-test-run.test.mjs',
  'scripts/c1-firebase-auth-domain.mjs',
  'scripts/c1-firebase-auth-domain.test.mjs',
  'scripts/internal-test-apply-plan.mjs',
  'scripts/internal-test-apply-plan.test.mjs',
  'scripts/internal-test-backup-inspect.mjs',
  'scripts/internal-test-backup-inspect.test.mjs',
  'scripts/internal-test-monitoring-inspect.mjs',
  'scripts/internal-test-monitoring-inspect.test.mjs',
  'scripts/internal-test-migration-inspect.mjs',
  'scripts/internal-test-migration-inspect.test.mjs',
  'scripts/internal-test-hosting-inspect.mjs',
  'scripts/internal-test-hosting-inspect.test.mjs',
  'scripts/internal-preproduction-complete.mjs',
  'scripts/internal-preproduction-complete.test.mjs',
  'firestore.rules',
  'packages/domain/src/index.ts',
  'packages/domain/src/audit.ts',
  'packages/domain/src/booking-transaction.ts',
  'packages/domain/src/appointment-transition.ts',
  'packages/domain/src/schedule.ts',
  'packages/domain/src/follow-up.ts',
  'packages/domain/src/case-assignment.ts',
  'packages/domain/src/payroll.ts',
  'packages/contracts/src/schedule.ts',
  'packages/contracts/src/follow-ups.ts',
  'packages/contracts/src/case-assignment.ts',
  'packages/contracts/src/payroll.ts',
  'tests/firestore/appointment-transition.test.ts',
  'apps/api/src/firestore/booking.repository.ts',
  'tests/firestore/booking-transaction.test.ts',
  'tests/firestore/local-restore-drill.test.ts',
  'packages/domain/src/outbox.ts',
  'apps/worker/src/calendar-port.ts',
  'apps/worker/src/outbox-processor.ts',
  'apps/worker/src/worker-observability.ts',
  'tests/firestore/outbox-worker.test.ts',
  'packages/contracts/src/index.ts',
  'packages/contracts/src/audit.ts',
  'packages/contracts/src/audit.test.ts',
  'apps/api/src/main.ts',
  'apps/api/src/health.controller.ts',
  'apps/api/src/platform/errors/api-error.ts',
  'apps/api/src/platform/authorization/rbac.ts',
  'apps/api/src/platform/authorization/rbac-appointment-policy.ts',
  'apps/api/src/platform/authorization/rbac-appointment-policy.test.ts',
  'apps/api/src/platform/runtime/maintenance-gate.ts',
  'apps/api/src/platform/runtime/rate-limiter.ts',
  'apps/web/src/calendar-export.test.ts',
  'apps/web/src/security-headers.test.ts',
  'apps/web/public/modules/calendar-export.js',
  'apps/web/public/modules/domain-rules.js',
  'packages/domain/src/appointment-rules.ts',
  'apps/web/public/admin-bootstrap.js',
  'apps/web/public/workbench.css',
  'apps/web/public/patient-app.js',
  'apps/web/public/store.js',
  'apps/web/public/modules/constants.js',
  'apps/web/public/modules/permissions.js',
  'apps/web/public/modules/patient-registry.js',
  'apps/web/public/modules/schedule-engine.js',
  'apps/web/public/modules/appointment-domain.js',
  'apps/web/public/modules/case-management.js',
  'apps/web/public/modules/workspace-domain.js',
  'apps/web/public/modules/state-schema.js',
  'apps/web/public/modules/ui-format.js',
  'apps/web/public/modules/admin-view.js',
  'apps/web/src/test-only-modules.test.ts',
  'apps/web/src/test-only-auth.test.ts',
  'apps/web/package.json',
  'apps/web/server.mjs',
  'apps/web/public/index.html',
  'apps/web/public/patient.html',
  'apps/web/public/clinic.html',
  'apps/web/public/clinic-site.css',
  'apps/web/public/clinic-booking.css',
  // 官網與預約頁共用的品牌 token（2026-10-19 決策）。少了它，預約頁的 --brand-*
  // 全部靜默失效；官網在 #249 合併後也會改讀它。
  'apps/web/public/brand-tokens.css',
  'apps/web/public/clinic-site.js',
  'apps/web/public/clinic-content.js',
  'apps/web/public/404.html',
  'scripts/check-web-ui.mjs',
  'scripts/build-web.mjs',
  'scripts/build-brand-assets.mjs',
  'docs/design/boutique-clinical-command-2026-07-25.md',
  'docs/design/clinic-site-integration-2026-07-27.md',
  'apps/web/brand-source/brand-lockup.png',
  'apps/web/brand-source/nhi-mark.png',
  // OG 分享圖同一套做法：未出貨的原始 PNG 留在 brand-source/，出貨的是
  // build:brand 產的 JPEG。少了原圖就無法重新產出，只能拿出貨檔再壓一次。
  'apps/web/brand-source/og-booking.png',
  'apps/web/brand-source/og-booking.metadata.json',
  'apps/web/public/og-booking.jpg',
  'apps/web/public/assets/brand-mark.webp',
  'apps/web/public/assets/brand-lockup.svg',
  'apps/web/public/assets/nhi-mark.webp',
  // 預約頁頁首與頁尾的標誌（2026-10-19）：官網標誌 clinic-source/clinic-logo.png
  // 去透明留白後縮成 160×89。不走 build:clinic-assets（它會重寫凍結的 manifest），
  // 也不走 build:brand（需要 Playwright）；產法記在決策登錄 2026-10-19 條。
  'apps/web/public/assets/booking-logo.webp',
  // 官網素材與品牌資產同一套做法：未出貨的原圖留在 *-source/，出貨的 WebP 進
  // 版控。manifest 記錄每一張的來源、尺寸與 SHA-256，是 C2 授權確認的對象。
  'scripts/build-clinic-assets.mjs',
  'apps/web/clinic-source/clinic-logo.png',
  'apps/web/clinic-assets.manifest.json',
  'apps/web/public/clinic-assets/clinic-logo.webp',
  'playwright.config.ts',
  'playwright.screenshots.config.ts',
  'tests/ui-screenshots/current-ui.spec.ts',
  'tests/e2e/patient-booking.spec.ts',
  'tests/e2e/internal-test-booking.spec.ts',
  'tests/e2e/clinic-site.spec.ts',
  'tests/e2e/workbench-lifecycle.spec.ts',
  'tests/e2e/accessibility.spec.ts',
  'tests/e2e/performance.spec.ts',
  'tests/e2e/theme.spec.ts',
  'tests/e2e/responsive.spec.ts',
  'apps/web/performance-budget.json',
  'scripts/check-performance-budget.mjs',
  'scripts/check-design-tokens.mjs',
  'scripts/generate-sbom.mjs',
  'scripts/review-artifact-attestation.mjs',
  '.github/workflows/sast.yml',
  '.github/workflows/sast-scan.yml',
  'apps/web/public/styles.css',
  'apps/web/public/error.css',
  'apps/web/public/favicon.svg',
  // 每一支阻斷式檢查與它的測試都要列在這裡。腳本被刪掉會被抓到，測試被刪掉也是
  // ——少了測試的 gate 還會顯示綠燈，那比 gate 消失更難察覺（CONTRIBUTING 第 8 條）。
  'scripts/check-clinic-freeze.mjs',
  'scripts/check-clinic-freeze.test.mjs',
  'scripts/check-structure.mjs',
  'scripts/check-structure.test.mjs',
  'scripts/check-structure-cli.test.mjs',
  'scripts/check-docs-links.mjs',
  'scripts/check-docs-links.test.mjs',
  'scripts/generate-ci-evidence.mjs',
  'scripts/generate-sast-evidence.mjs',
  'scripts/generate-sast-evidence.test.mjs',
  'scripts/architecture-rules.mjs',
  'scripts/architecture-rules.test.mjs',
  'scripts/nest-module-reachability.mjs',
  'scripts/nest-module-reachability.test.mjs',
  'scripts/booking-route-truth.mjs',
  'scripts/booking-route-truth.test.mjs',
  'scripts/unrouted-inventory.test.mjs',
  'scripts/c0-authority-reconciliation.test.mjs',
  'scripts/c1-foundation.test.mjs',
  'scripts/c2-c6-source-invariants.test.mjs',
  'infra/terraform/c1-foundation/main.tf',
  'infra/terraform/c1-foundation/variables.tf',
  'infra/terraform/c1-foundation/versions.tf',
  'infra/terraform/c1-foundation/outputs.tf',
  'infra/terraform/c1-foundation/README.md',
  'infra/terraform/c2-identity/main.tf',
  'infra/terraform/c2-identity/variables.tf',
  'infra/terraform/c2-identity/versions.tf',
  'infra/terraform/c2-identity/README.md',
  'infra/terraform/c5-firestore/main.tf',
  'infra/terraform/c5-firestore/variables.tf',
  'infra/terraform/c5-firestore/versions.tf',
  'infra/terraform/c5-firestore/README.md',
  'infra/terraform/c6-calendar/main.tf',
  'infra/terraform/c6-calendar/variables.tf',
  'infra/terraform/c6-calendar/versions.tf',
  'infra/terraform/c6-calendar/README.md',
  'infra/terraform/wp-b4-alerting/main.tf',
  'infra/terraform/wp-b4-alerting/variables.tf',
  'infra/terraform/wp-b4-alerting/versions.tf',
  'infra/terraform/wp-b4-alerting/README.md',
  'infra/terraform/wp-b4-alerting/noop.tftest.hcl',
  'infra/terraform/c1-internal-test-run/main.tf',
  'infra/terraform/c1-internal-test-run/variables.tf',
  'infra/terraform/c1-internal-test-run/versions.tf',
  'infra/terraform/c1-internal-test-run/outputs.tf',
  'infra/terraform/c1-internal-test-run/README.md',
  'infra/terraform/c1-internal-test-run/noop.tftest.hcl',
  'infra/terraform/c1-internal-test-run/terraform.tfvars.example',
  'apps/api/src/platform/runtime/c1-firebase-auth-domain.ts',
  'apps/api/src/platform/runtime/c1-firebase-auth-domain.test.ts',
  'infra/config/c1-internal-test-config-contract.json',
  'infra/firestore/query-index-matrix.json',
  'containers/internal-test.cloudbuild.yaml',
  'containers/internal-test-outbox.Dockerfile',
  'containers/api.Dockerfile',
  'containers/worker.Dockerfile',
  'apps/api/src/platform/runtime/c1-required-config.ts',
  'apps/api/src/platform/runtime/c1-required-config.test.ts',
  'infra/monitoring/wp-b4-alert-policies.json',
  'infra/monitoring/notification-path.json',
  'scripts/configure-c2-identity.mjs',
  'scripts/configure-c2-identity.test.mjs',
  'scripts/c1-smoke-evidence.mjs',
  'scripts/c1-smoke-evidence.test.mjs',
  'scripts/collect-c1-smoke.mjs',
  'scripts/collect-c1-smoke.test.mjs',
  'scripts/c2-c6-smoke-evidence.mjs',
  'scripts/c2-c6-smoke-evidence.test.mjs',
  'scripts/sequential-c-gate.mjs',
  'scripts/sequential-c-gate.test.mjs',
  'scripts/terraform-sha-gate.mjs',
  'scripts/terraform-sha-gate.test.mjs',
  'infra/terraform/c1-foundation/noop.tftest.hcl',
  'infra/terraform/c2-identity/noop.tftest.hcl',
  'infra/terraform/c5-firestore/noop.tftest.hcl',
  'infra/terraform/c6-calendar/noop.tftest.hcl',
  'apps/worker/src/calendar-sync/watch-channel.ts',
  'apps/worker/src/calendar-sync/watch-channel.test.ts',
  'apps/worker/src/calendar-sync/watch-channel-lifecycle.ts',
  'apps/worker/src/calendar-sync/watch-channel-lifecycle.test.ts',
  'apps/worker/src/calendar-sync/watch-channel-store.ts',
  'tests/firestore/calendar-watch-channel.test.ts',
  'apps/api/src/calendar/calendar-watch.controller.ts',
  'apps/api/src/calendar/calendar-watch.controller.test.ts',
  'scripts/web-ui-rules.mjs',
  'scripts/web-ui-rules.test.mjs',
  'scripts/check-audit-exceptions.mjs',
  'scripts/check-audit-exceptions.test.mjs',
  'scripts/audit-dev-fixable.mjs',
  'scripts/audit-dev-fixable.test.mjs',
  'scripts/generate-governance-state.mjs',
  'scripts/generate-governance-state.test.mjs',
  'scripts/generate-agent-skills.mjs',
  'scripts/generate-agent-skills.test.mjs',
  'scripts/check-governance.mjs',
  'scripts/check-governance.test.mjs',
  'security/audit-exceptions.json',
  'scripts/verify-preview-deployment.mjs',
  'scripts/check-tracked-secrets.mjs',
  'scripts/check-tracked-secrets.test.mjs',
  'scripts/check-design-tokens.test.mjs',
  'scripts/check-performance-budget.test.mjs',
  'scripts/check-public-pages.test.mjs',
  'scripts/check-branch-protection.test.mjs',
  'scripts/generate-ci-evidence.test.mjs',
  'gitleaks.toml',
  'scripts/check-gitleaks-config.test.mjs',
  'scripts/generate-sbom.test.mjs',
  'scripts/review-artifact-attestation.test.mjs',
  'scripts/sync-domain-vendor.mjs',
  'scripts/sync-domain-vendor-rules.mjs',
  'scripts/sync-domain-vendor.test.mjs',
  'apps/web/public/vendor/domain/index.js',
  'apps/web/public/vendor/domain/manifest.json',
  'eslint.config.mjs',
  'tsconfig.eslint.json',
  '.github/workflows/verify.yml',
  'scripts/run-firestore-rules.mjs',
  'scripts/run-firestore-vitest.mjs',
  'scripts/cleanup-local-firestore-emulator.ps1',
  // 架構把關：依賴方向、未接線清單、domain 規則單一來源，以及分支保護查核。
  'scripts/check-architecture.mjs',
  'scripts/unrouted-inventory.mjs',
  'scripts/check-branch-protection.mjs',
  'apps/api/unrouted-inventory.json',
  'apps/api/src/unrouted-inventory.test.ts',
  'packages/domain/src/patient-identity.ts',
  'packages/domain/src/patient-identity.test.ts',
  'packages/domain/src/staff-auth-parameters.ts',
  'packages/domain/src/staff-auth-parameters.test.ts',
  'docs/reviews/2026-07-26-full-project-audit.md',
  // 檢索與收錄：兩份檔案與 patient.html 的 canonical 由 check:ui 綁在一起。
  'apps/web/public/robots.txt',
  'apps/web/public/sitemap.xml',
  'docs/reviews/2026-07-27-seo-baseline.md',
  'docs/reviews/2026-07-27-clinic-site-integration-delivery.md',
  // 現行視覺基線。舊日期的目錄與文件保留作歷史證據，但釘住的是現行那一份；
  // 日期見下方 visualBaselineDirectory 的註解。
  'docs/reviews/2026-08-10-clinic-homepage-restructure.md',
  'docs/reviews/ui-visual-cp01-2026-09-29.md',
  'docs/reviews/assets/ui-visual-cp01-2026-09-29/manifest.json',
  // 個資法第 8 條的告知頁：與 404 一樣自成一頁，無指令碼。
  'apps/web/public/privacy.html',
  'apps/web/public/privacy.css',
  'apps/web/public/modules/policy-dialog.js',
  'apps/web/public/modules/patient-booking-management.js',
  // 介面規則書：改規則要連同對應的測試一起改，所以它必須是被釘住的檔案。
  'docs/design/ui-ux-rules.md',
  // 對外頁面的單一來源與比對它的守衛（2026-07-27，自動檢查缺口 F-4）。
  'apps/web/public-pages.json',
  'scripts/check-public-pages.mjs',
  'docs/reviews/2026-07-27-automated-check-gaps.md'
];

export { requiredPaths };

// 匯出成純函式，讓這道 gate 自己也能被測試。它決定「刪掉某個把關檔案會不會被
// 發現」，而一個沒有測試的把關檔案清單，本身就是它要防的那種漏洞。
export function findMissingPaths({ paths, isReadable }) {
  return paths.filter((candidate) => !isReadable(candidate));
}

// 缺檔時後面的區塊會讀 package.json 等檔案；先回報缺檔，不要再讓 ENOENT 讓程序崩潰，
// 否則崩潰輸出會蓋過／截掉尚在緩衝的 stderr 缺檔清單（B-19）。
let requiredFilesMissing = false;

if (isDirectInvocation) {
  const readable = new Set();
  await Promise.all(
    requiredPaths.map(async (requiredPath) => {
      try {
        await access(requiredPath, constants.R_OK);
        readable.add(requiredPath);
      } catch {
        /* absent or unreadable; reported below */
      }
    })
  );
  const missing = findMissingPaths({
    paths: requiredPaths,
    isReadable: (candidate) => readable.has(candidate)
  });

  if (missing.length > 0) {
    console.error('Missing required project files:');
    for (const requiredPath of missing) console.error(`- ${requiredPath}`);
    requiredFilesMissing = true;
    process.exitCode = 1;
  } else {
    console.log(
      `Structure check passed (${requiredPaths.length} required files).`
    );
  }

  // UI 參考圖是 dated evidence，不是跨 OS 的像素 golden；但 manifest、每張圖與其
  // metadata 必須一起存在且 hash 相符。否則文件仍有連結、實際證據卻已被換掉或漏掉，
  // `check:docs` 只會看到「檔名還在」而無法察覺。
  // **這一行是本檔內唯一要改的地方。** 重拍基線時改這裡的日期，required paths 與
  // 下面的 captureDate 斷言都由它派生。先前日期各自寫死在三處，2026-08-06 重拍時
  // 漏掉其中一處，gate 報「manifest 必須保留擷取日期」——那個訊息聽起來像圖片被
  // 竄改，實際上是檢查器自己還停在舊日期。
  const visualBaselineDirectory =
    'docs/reviews/assets/ui-visual-cp01-2026-09-29';
  const visualBaselineDate = visualBaselineDirectory.slice(
    -'YYYY-MM-DD'.length
  );
  const visualBaselineErrors = [];
  try {
    const manifest = JSON.parse(
      await readFile(`${visualBaselineDirectory}/manifest.json`, 'utf8')
    );
    if (manifest.schemaVersion !== 1)
      visualBaselineErrors.push('visual manifest schemaVersion must be 1');
    if (manifest.sourceRevision !== 'commit-containing-this-manifest')
      visualBaselineErrors.push(
        'visual manifest must use the non-self-referential containing-commit marker'
      );
    if (
      manifest.captureDate !== visualBaselineDate ||
      Number.isNaN(Date.parse(manifest.fixedTime))
    )
      visualBaselineErrors.push(
        'visual manifest must retain its capture date and parseable fixed application time'
      );
    if (manifest.referenceOnly !== true || manifest.crossOsPixelGate !== false)
      visualBaselineErrors.push(
        'visual manifest must identify these images as reference-only, not a cross-OS pixel gate'
      );
    if (
      !Array.isArray(manifest.captureNormalization) ||
      manifest.captureNormalization.length < 2
    )
      visualBaselineErrors.push(
        'visual manifest must disclose full-page capture normalization'
      );
    for (const field of [
      'os.platform',
      'os.release',
      'os.architecture',
      'browser.name',
      'browser.version',
      'playwright',
      'locale',
      'timezone',
      'theme',
      'reducedMotion'
    ]) {
      const value = field
        .split('.')
        .reduce((current, key) => current?.[key], manifest.environment);
      if (typeof value !== 'string' || value.length === 0)
        visualBaselineErrors.push(
          `visual manifest is missing environment field ${field}`
        );
    }
    if (
      manifest.environment?.workers !== 1 ||
      manifest.environment?.serverPort !== 3211
    )
      visualBaselineErrors.push(
        'visual manifest must retain its deterministic single-worker capture environment'
      );
    if (!Array.isArray(manifest.captures) || manifest.captures.length !== 17) {
      visualBaselineErrors.push(
        'visual manifest must declare exactly the seventeen reviewed UI captures'
      );
    } else {
      const requiredScenarios = [
        {
          file: 'workbench--weekly-calendar-empty--desktop-1280x900--warm.png',
          route: '/staff#appointments-section',
          role: 'admin',
          state: 'four-open-date-columns-no-events',
          captureKind: 'reference-full-page',
          width: 1280,
          height: 900
        },
        {
          file: 'workbench--weekly-calendar-opened-exception--desktop-1280x900--warm.png',
          route: '/staff#appointments-section',
          role: 'admin',
          state: 'normally-closed-Monday-opened-and-Thursday-closed',
          captureKind: 'reference-full-page',
          width: 1280,
          height: 900
        },
        {
          file: 'workbench--weekly-calendar-events--desktop-1280x900--warm.png',
          route: '/staff#appointments-section',
          role: 'admin',
          state: 'three-actual-synthetic-events',
          captureKind: 'reference-full-page',
          width: 1280,
          height: 900
        },
        {
          file: 'workbench--follow-up-case--desktop-1280x900--warm.png',
          route: '/staff#appointments-section',
          role: 'admin',
          state: 'completed-visit-follow-up-with-case-manager-field',
          captureKind: 'reference-full-page',
          width: 1280,
          height: 900
        },
        {
          file: 'workbench--follow-up-case--phone-375x812--warm.png',
          route: '/staff#appointments-section',
          role: 'admin',
          state: 'completed-visit-follow-up-with-case-manager-field',
          captureKind: 'reference-full-page',
          width: 375,
          height: 812
        },
        {
          file: 'booking--step-1-true-top--desktop-1280x900--warm.png',
          route: '/booking',
          role: 'public',
          state: 'step-1-true-page-top-booking-only-header',
          captureKind: 'reference-viewport',
          width: 1280,
          height: 900
        },
        {
          file: 'booking--step-2--desktop-1280x900--warm.png',
          route: '/booking',
          role: 'public',
          state: 'step-2-month-navigation-available-dates',
          captureKind: 'reference-full-page',
          width: 1280,
          height: 900
        },
        {
          file: 'booking--step-2-time-groups--desktop-1280x900--warm.png',
          route: '/booking',
          role: 'public',
          state: 'step-2-morning-midday-evening-columns',
          captureKind: 'reference-full-page',
          width: 1280,
          height: 900
        },
        {
          file: 'booking--step-2--phone-375x812--warm.png',
          route: '/booking',
          role: 'public',
          state: 'step-2-contained-month-and-date-navigation',
          captureKind: 'reference-full-page',
          width: 375,
          height: 812
        },
        {
          file: 'booking--step-3--desktop-1280x900--warm.png',
          route: '/booking',
          role: 'public',
          state: 'step-3-filled-two-semantic-columns',
          captureKind: 'reference-full-page',
          width: 1280,
          height: 900
        },
        {
          file: 'booking--step-3--phone-375x812--warm.png',
          route: '/booking',
          role: 'public',
          state: 'step-3-filled-sections-stacked',
          captureKind: 'reference-full-page',
          width: 375,
          height: 812
        },
        {
          file: 'booking--privacy-dialog-step-3--desktop-1280x900--warm.png',
          route: '/booking',
          role: 'public',
          state: 'step-3-filled-policy-dialog-open',
          captureKind: 'reference-viewport',
          width: 1280,
          height: 900
        },
        {
          file: 'booking--cancellation-lookup--desktop-1280x900--warm.png',
          route: '/booking',
          role: 'public',
          state: 'dual-field-phone-birth-lookup-result',
          captureKind: 'reference-viewport',
          width: 1280,
          height: 900
        },
        {
          file: 'booking--eligible-cancellation-confirmation--desktop-1280x900--warm.png',
          route: '/booking',
          role: 'public',
          state: 'before-same-day-10am-cutoff-confirmation-open',
          captureKind: 'reference-viewport',
          width: 1280,
          height: 900
        },
        {
          file: 'booking--cancellation-phone-social-fallback--phone-375x812--warm.png',
          route: '/booking',
          role: 'public',
          state:
            'past-same-day-10am-cutoff-phone-primary-and-four-social-links',
          captureKind: 'reference-viewport',
          width: 375,
          height: 812
        },
        {
          file: 'booking--success-result--desktop-1280x900--warm.png',
          route: '/booking',
          role: 'public',
          state: 'three-step-booking-success-result',
          captureKind: 'reference-viewport',
          width: 1280,
          height: 900
        },
        {
          file: 'booking--success-header-restored--phone-375x812--warm.png',
          route: '/booking',
          role: 'public',
          state: 'mobile-success-header-lookup-and-theme-restored',
          captureKind: 'reference-viewport',
          width: 375,
          height: 812
        }
      ];
      for (const scenario of requiredScenarios) {
        const matchingCapture = manifest.captures.find(
          (capture) =>
            capture.file === scenario.file &&
            capture.route === scenario.route &&
            capture.role === scenario.role &&
            capture.state === scenario.state &&
            capture.captureKind === scenario.captureKind &&
            capture.viewport?.width === scenario.width &&
            capture.viewport?.height === scenario.height
        );
        if (matchingCapture === undefined)
          visualBaselineErrors.push(
            `visual manifest is missing required scenario ${scenario.file}`
          );
      }

      const declaredFiles = manifest.captures
        .map((capture) => capture.file)
        .sort();
      const actualFiles = (await readdir(visualBaselineDirectory))
        .filter((file) => file.endsWith('.png'))
        .sort();
      if (JSON.stringify(declaredFiles) !== JSON.stringify(actualFiles))
        visualBaselineErrors.push(
          'visual baseline PNG set does not exactly match manifest.captures'
        );

      for (const capture of manifest.captures) {
        if (!/^[a-z0-9][a-z0-9.-]*\.png$/.test(capture.file)) {
          visualBaselineErrors.push(
            `visual capture has an unsafe or non-canonical filename: ${capture.file}`
          );
          continue;
        }
        for (const field of [
          'route',
          'role',
          'state',
          'captureKind',
          'sha256'
        ]) {
          if (typeof capture[field] !== 'string' || capture[field].length === 0)
            visualBaselineErrors.push(
              `${capture.file} is missing manifest field ${field}`
            );
        }
        if (
          !Number.isInteger(capture.viewport?.width) ||
          !Number.isInteger(capture.viewport?.height) ||
          capture.deviceScaleFactor !== 1
        )
          visualBaselineErrors.push(
            `${capture.file} has incomplete viewport/DPR metadata`
          );
        if (
          capture.captureKind !== 'reference-full-page' &&
          capture.captureKind !== 'reference-viewport'
        )
          visualBaselineErrors.push(
            `${capture.file} has an unexpected capture kind`
          );
        // expectedSyntheticProbe404s counts only the documented CAL-PILOT
        // client-config probe 404 of the API-less local runtime; any other
        // console error still fails the capture itself.
        if (
          capture.consoleCounts?.errors !== 0 ||
          capture.consoleCounts?.warnings !== 0 ||
          !Number.isInteger(
            capture.consoleCounts?.expectedSyntheticProbe404s
          ) ||
          capture.consoleCounts.expectedSyntheticProbe404s < 0
        )
          visualBaselineErrors.push(
            `${capture.file} was captured with console errors or warnings`
          );

        const bytes = await readFile(
          `${visualBaselineDirectory}/${capture.file}`
        );
        const actualHash = createHash('sha256').update(bytes).digest('hex');
        if (actualHash !== capture.sha256)
          visualBaselineErrors.push(
            `${capture.file} SHA-256 does not match the manifest`
          );
        if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
          visualBaselineErrors.push(`${capture.file} is not a PNG`);
        } else {
          const width = bytes.readUInt32BE(16);
          const height = bytes.readUInt32BE(20);
          if (width !== capture.viewport.width)
            visualBaselineErrors.push(
              `${capture.file} width ${width} does not match its viewport ${capture.viewport.width}`
            );
          if (height < capture.viewport.height)
            visualBaselineErrors.push(
              `${capture.file} is shorter than its declared viewport`
            );
        }
      }
    }
  } catch (error) {
    visualBaselineErrors.push(
      `could not validate the UI visual baseline: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (visualBaselineErrors.length > 0) {
    console.error('UI visual baseline evidence check failed:');
    for (const error of visualBaselineErrors) console.error(`- ${error}`);
    process.exitCode = 1;
  } else {
    console.log(
      'UI visual baseline evidence check passed (17 reference PNGs).'
    );
  }
}

// 在全新 clone 上，型別感知的 ESLint 需要先有 workspace 的 dist/*.d.ts；順序寫反
// 時 CI 不會壞在 lint，而是壞在一連串看不出原因的型別錯誤。這段規則因此比對的是
// 指令字串本身，並且匯出以便測試。
export const CAPTURE_CONFIG_COMMAND = 'corepack pnpm run check:capture-config';
export const CHECK_TYPES_COMMAND = 'corepack pnpm run check:types';
export const CHECK_LINT_COMMAND = 'corepack pnpm run check:lint';
export const EXPECTED_CAPTURE_CONFIG_SCRIPT =
  'tsc --noEmit --skipLibCheck --module ESNext --moduleResolution Bundler --target ES2022 --types node playwright.screenshots.config.ts';

/**
 * Every command `verify` runs, in order. CI trusts `verify`, so dropping one
 * from package.json has to show up as a second, deliberate edit here.
 */
export const VERIFY_COMMANDS = Object.freeze([
  'node scripts/check-structure.mjs',
  'corepack pnpm run check:clinic-freeze',
  'corepack pnpm run check:architecture',
  'corepack pnpm run check:ui',
  'corepack pnpm run check:pages',
  'corepack pnpm run check:tokens',
  'corepack pnpm run check:docs',
  'corepack pnpm run check:governance',
  'corepack pnpm run check:e2e-groups',
  'corepack pnpm run check:secrets',
  'corepack pnpm run check:format',
  'corepack pnpm run check:capture-config',
  'corepack pnpm run check:types',
  'corepack pnpm run check:populations',
  'corepack pnpm run check:web-types',
  'corepack pnpm run check:lint',
  'corepack pnpm run check:sync',
  'corepack pnpm run check:perf',
  'corepack pnpm run test:unit'
]);

export function reviewVerifyCommands(packageJson) {
  const actual = (packageJson.scripts?.verify ?? '').split(' && ');
  const errors = [
    ...VERIFY_COMMANDS.filter((command) => !actual.includes(command)).map(
      (command) => `verify no longer runs "${command}"`
    ),
    ...actual
      .filter((command) => !VERIFY_COMMANDS.includes(command))
      .map((command) => `verify runs "${command}", which is not listed`)
  ];
  if (errors.length === 0 && actual.join() !== VERIFY_COMMANDS.join())
    errors.push('verify runs its commands in a different order');
  return errors.map(
    (error) => `${error}; update VERIFY_COMMANDS if this is intended`
  );
}

export function reviewVerifyOrdering(packageJson) {
  const verifyScript = packageJson.scripts?.verify ?? '';
  const captureConfigIndex = verifyScript.indexOf(CAPTURE_CONFIG_COMMAND);
  const checkTypesIndex = verifyScript.indexOf(CHECK_TYPES_COMMAND);
  const checkLintIndex = verifyScript.indexOf(CHECK_LINT_COMMAND);
  const errors = [];

  if (captureConfigIndex < 0)
    errors.push(`verify must include "${CAPTURE_CONFIG_COMMAND}"`);
  if (checkTypesIndex < 0)
    errors.push(`verify must include "${CHECK_TYPES_COMMAND}"`);
  if (checkLintIndex < 0)
    errors.push(`verify must include "${CHECK_LINT_COMMAND}"`);
  if (
    checkTypesIndex >= 0 &&
    checkLintIndex >= 0 &&
    checkTypesIndex > checkLintIndex
  )
    errors.push(
      'verify must build workspace types before running type-aware ESLint'
    );
  if (packageJson.scripts?.['check:types'] !== 'corepack pnpm run build')
    errors.push(
      'check:types must build the workspace packages that provide dist/*.d.ts'
    );
  if (
    packageJson.scripts?.['check:capture-config'] !==
    EXPECTED_CAPTURE_CONFIG_SCRIPT
  )
    errors.push(
      'check:capture-config must type-check the dedicated Playwright capture config'
    );

  return errors;
}

// ci-6：映像清單取自目錄，不再手寫檔名；新增的 Dockerfile 自動進入每一項映像檢查。
export async function readContainerDockerfiles(dir = 'containers') {
  const files = (await readdir(dir))
    .filter((file) => /(?:^Dockerfile(?:\..+)?$|\.Dockerfile$)/.test(file))
    .sort();
  return Object.fromEntries(
    await Promise.all(
      files.map(async (file) => [
        `${dir}/${file}`,
        await readFile(`${dir}/${file}`, 'utf8')
      ])
    )
  );
}

// F-1201-01：build context 帶著送出者的檔案權限。umask 0077 的機器送出 0600 檔，
// `pnpm deploy` 照原權限複製進 /runtime，root 擁有的 0600 package.json 在 `USER node`
// 下讀不到，映像一啟動就 ERR_MODULE_NOT_FOUND。每個映像都必須在 deploy 之後把
// /runtime 正規化成 root 可寫、其他人唯讀，runtime stage 只能從那裡複製並以 node 執行。
export const RUNTIME_PERMISSION_MODE = 'u=rwX,go=rX';
const RUNTIME_NORMALIZER = `chmod -R ${RUNTIME_PERMISSION_MODE} /runtime`;
// shortcut: 仍是逐行／字串比對而非完整解析 Dockerfile；deploy 位置取 build 文字中最後一個
// \bdeploy\b（含 `deploy\` 續行與行尾），找不到就 fail closed；指令不分大小寫、略過註解行，
// /runtime 之後只能是行尾或續行符號。字串或 shell 變數裡的 deploy 字樣不會被區分。
const RUNTIME_NORMALIZER_LINE = new RegExp(
  `${RUNTIME_NORMALIZER}[ \\t]*(?:\\\\[ \\t]*)?$`,
  'm'
);
const RUNTIME_COPY = 'COPY --from=build /runtime/ ./';

export function reviewContainerPermissions(dockerfileTexts) {
  const errors = [];
  for (const [path, rawText] of Object.entries(dockerfileTexts)) {
    const text = rawText
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    const stages = text
      .split(/^(?=FROM\s)/im)
      .filter((stage) => /^FROM\s/i.test(stage));
    const runtime = stages.length > 1 ? stages.at(-1) : '';
    const build = stages.slice(0, -1).join('');
    const normalizerAt = RUNTIME_NORMALIZER_LINE.exec(build)?.index ?? -1;
    const deployAt = [...build.matchAll(/\bdeploy\b/g)].at(-1)?.index ?? -1;
    if (deployAt < 0)
      errors.push(`${path} build stage must contain a deploy step`);
    else if (normalizerAt < 0 || normalizerAt < deployAt)
      errors.push(
        `${path} build stage must run "${RUNTIME_NORMALIZER}" after its deploy step`
      );
    const copies = [...runtime.matchAll(/^\s*(?:COPY|ADD)\s.*$/gim)].map(
      ([line]) =>
        line
          .trim()
          .replace(/^copy\b/i, 'COPY')
          .replace(/\s+/g, ' ')
    );
    if (copies.length !== 1 || copies[0] !== RUNTIME_COPY)
      errors.push(
        `${path} runtime stage may only "${RUNTIME_COPY}" (no build-context modes, no runtime-user ownership)`
      );
    if ([...runtime.matchAll(/^\s*USER\s+(\S+)/gim)].at(-1)?.[1] !== 'node')
      errors.push(`${path} runtime stage must end as USER node`);
  }
  return errors;
}

// N2：Container source verification 的 matrix 必須正好建置 containers/ 下的每個映像；
// 看起來像容器建置檔、但不叫 `<target>.Dockerfile` 的檔案（Containerfile、
// *.dockerfile、裸 Dockerfile）直接報錯，不靜默略過。
export function reviewContainerInventory({ fileNames, workflowText }) {
  const errors = [];
  const shipped = [];
  for (const file of fileNames) {
    const match = /^([a-z0-9-]+)\.Dockerfile$/.exec(file);
    if (match) shipped.push(match[1]);
    else if (/dockerfile|containerfile/i.test(file))
      errors.push(`containers/${file} must be named <target>.Dockerfile`);
  }
  const matrix = /^\s+target:\s*\[([^\]]*)\]/m.exec(workflowText);
  if (matrix === null)
    return [
      ...errors,
      'verify-container-images.yml has no matrix target list to review'
    ];
  const built = matrix[1]
    .split(',')
    .map((target) => target.trim())
    .filter(Boolean);
  for (const target of shipped)
    if (!built.includes(target))
      errors.push(
        `containers/${target}.Dockerfile is not built by the verify-container-images.yml matrix`
      );
  for (const target of built)
    if (!shipped.includes(target))
      errors.push(
        `verify-container-images.yml matrix target ${target} has no containers/${target}.Dockerfile`
      );
  return errors;
}

if (isDirectInvocation && !requiredFilesMissing) {
  const packageJson = JSON.parse(await readFile('package.json', 'utf8'));
  const verifyOrderErrors = [
    ...reviewVerifyCommands(packageJson),
    ...reviewVerifyOrdering(packageJson)
  ];
  const dockerfileTexts = await readContainerDockerfiles();
  const nodeEngineErrors = reviewNodeEngine({
    enginesNode: packageJson.engines?.node,
    workflowText: await readFile('.github/workflows/verify.yml', 'utf8'),
    dockerfileTexts,
    cursorInstallText: await readFile('.cursor/install.sh', 'utf8'),
    cursorEnvironmentText: await readFile('.cursor/environment.json', 'utf8')
  });
  const containerPermissionErrors = [
    ...reviewContainerPermissions(dockerfileTexts),
    ...reviewContainerInventory({
      fileNames: await readdir('containers'),
      workflowText: await readFile(
        '.github/workflows/verify-container-images.yml',
        'utf8'
      )
    })
  ];

  if (verifyOrderErrors.length > 0) {
    console.error('Invalid clean-clone verify prerequisites:');
    for (const error of verifyOrderErrors) console.error(`- ${error}`);
    process.exitCode = 1;
  } else {
    console.log('Clean-clone verify ordering check passed.');
  }

  if (nodeEngineErrors.length > 0) {
    console.error('Node engine floor check failed:');
    for (const error of nodeEngineErrors) console.error(`- ${error}`);
    process.exitCode = 1;
  } else {
    console.log('Node engine floor check passed.');
  }

  if (containerPermissionErrors.length > 0) {
    console.error('Container image permission and inventory check failed:');
    for (const error of containerPermissionErrors) console.error(`- ${error}`);
    process.exitCode = 1;
  } else {
    console.log(
      `Container image permission and inventory check passed (${Object.keys(dockerfileTexts).length} Dockerfiles).`
    );
  }
}
