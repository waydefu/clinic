import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { withRequestDeadline } from './request-deadline.mjs';

// 分支保護是整套證據設計的最後一哩：verify.yml 會跑、evidence job 會在任一上游
// 失敗時 exit 1，但**只有 GitHub 端把它設為 required**，紅燈才真的擋得住合併。
// 那個設定在網頁介面裡，版控看不到，所以它是這個專案唯一「靠記憶」的把關。
//
// 這支腳本把它變成可查證的。它不在 `verify` 裡：需要網路與一組有 admin 讀取
// 權的 token，而 verify 必須離線可跑。用法：
//
//   $env:GITHUB_TOKEN = '<PAT，需 repo 的 administration:read>'
//   corepack pnpm run check:branch-protection
//
// 沒有 token 時回離開碼 2（「沒查」），不是 0——「查不到」絕不能長得像「通過」。

const REPOSITORY = process.env.BRANCH_PROTECTION_REPO ?? 'waydefu/clinic';
const BRANCH = process.env.BRANCH_PROTECTION_BRANCH ?? 'main';
// 注意是 job 的 `name:` 而不是 job id。verify.yml 的 job id 是 `evidence`，但它
// 設了 `name: Verification evidence`，而 GitHub 的 status check context 用的是
// 顯示名稱——拿 job id 去設必要檢查會設到一個永遠不會出現的名字。
// D-013 is a named owner decision, not a configurable allowlist. A local
// environment override must not be able to bless a different required context.
const REQUIRED_CHECKS = ['Verification evidence'];

function classicChecks(parsed) {
  return new Set([
    ...(parsed?.required_status_checks?.checks ?? []).map(
      (check) => check.context
    ),
    ...(parsed?.required_status_checks?.contexts ?? [])
  ]);
}

/**
 * 純核心：把兩支 API 的回應收斂成「目前實際被強制的檢查」。匯出以便測試——
 * 這道 gate 判斷的是「紅燈能不能被合併」，讀錯任何一種設定形狀都會讓它誤報安全。
 *
 * @returns { enforced: Set<string> } 或 { unreadable: number } 代表無法判定
 */
export function enforcedChecks({ protection, rulesets }) {
  const enforced = new Set();

  if (protection.status === 200) {
    for (const context of classicChecks(JSON.parse(protection.body)))
      enforced.add(context);
  } else if (protection.status !== 404) {
    return { unreadable: protection.status };
  }

  if (rulesets.status !== 200) return { unreadable: rulesets.status };
  for (const rule of JSON.parse(rulesets.body)) {
    if (rule.type !== 'required_status_checks') continue;
    for (const check of rule.parameters?.required_status_checks ?? [])
      enforced.add(check.context);
  }

  return { enforced };
}

export function missingChecks(enforced, required = REQUIRED_CHECKS) {
  return required.filter((check) => !enforced.has(check));
}

export function unexpectedChecks(enforced, required = REQUIRED_CHECKS) {
  return [...enforced].filter((check) => !required.includes(check));
}

/**
 * D-013 amended 2026-09-09: administrators are bound by the same required
 * checks. Fail closed if the payload omits a field rather than treating
 * silence as the approved setting.
 *
 * @param {object} parsed Classic branch-protection JSON body
 * @returns {string[]} Human-readable failures; empty means the policy holds
 */
export function protectionPolicyFailures(parsed) {
  const failures = [];
  if (parsed?.required_status_checks?.strict !== true) {
    failures.push('required_status_checks.strict must be true');
  }
  const classic = classicChecks(parsed);
  if (
    missingChecks(classic).length > 0 ||
    unexpectedChecks(classic).length > 0
  ) {
    failures.push(
      'classic required status checks must exactly match the approved set'
    );
  }
  if (
    parsed?.required_pull_request_reviews?.required_approving_review_count !== 0
  ) {
    failures.push('required_approving_review_count must be 0');
  }
  if (parsed?.required_conversation_resolution?.enabled !== true) {
    failures.push('required_conversation_resolution must be enabled');
  }
  if (parsed?.enforce_admins?.enabled !== true) {
    failures.push('enforce_admins must be true (administrators cannot bypass)');
  }
  if (parsed?.allow_force_pushes?.enabled !== false) {
    failures.push('allow_force_pushes must stay disabled');
  }
  if (parsed?.allow_deletions?.enabled !== false) {
    failures.push('allow_deletions must stay disabled');
  }
  return failures;
}

export async function fetchGitHubApi(path, { token, fetchImpl = fetch }) {
  return withRequestDeadline(async (signal) => {
    const response = await fetchImpl(`https://api.github.com${path}`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': 'beauessence-branch-protection-check/1',
        'x-github-api-version': '2022-11-28'
      },
      signal
    });
    const body = await response.text();
    signal.throwIfAborted();
    return { status: response.status, body };
  });
}

async function main() {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (token === undefined) {
    console.error(
      'No GITHUB_TOKEN/GH_TOKEN in the environment, so branch protection was NOT checked.'
    );
    console.error(
      `手動確認路徑：https://github.com/${REPOSITORY}/settings/branches → ${BRANCH} → ` +
        'Require status checks to pass before merging → 清單必須完全等於：' +
        REQUIRED_CHECKS.join('、') +
        '；另確認 strict=true、review count=0、conversation resolution=true、enforce_admins=true、force push/deletion=false。'
    );
    process.exit(2);
  }

  const api = (path) => fetchGitHubApi(path, { token });

  // 兩種設定都要看；D-013 的 classic protection 本身必須符合，ruleset 也不能新增未核准 context。
  let protection;
  let rulesets;
  try {
    protection = await api(
      `/repos/${REPOSITORY}/branches/${BRANCH}/protection`
    );
    rulesets = await api(`/repos/${REPOSITORY}/rules/branches/${BRANCH}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`Reading branch protection failed: ${detail}`);
    process.exit(2);
  }

  const evaluated = enforcedChecks({ protection, rulesets });
  if (evaluated.unreadable !== undefined) {
    console.error(
      `Reading branch protection failed with HTTP ${evaluated.unreadable}.` +
        ' token 需要該 repo 的 administration:read。'
    );
    process.exit(2);
  }

  const enforced = evaluated.enforced;
  const missing = missingChecks(enforced);
  const unexpected = unexpectedChecks(enforced);
  const policyFailures =
    protection.status === 200
      ? protectionPolicyFailures(JSON.parse(protection.body))
      : ['classic branch protection is required to assert D-013 policy'];
  if (missing.length > 0) {
    console.error(
      `${REPOSITORY}@${BRANCH}：以下檢查沒有被設為必要 → ${missing.join('、')}`
    );
    console.error(
      `目前必要的檢查：${enforced.size === 0 ? '（一個都沒有）' : [...enforced].join('、')}`
    );
    console.error(
      'CI 會照跑、紅燈會顯示，但沒有任何東西阻止把紅的合併進 main——整套證據設計到這裡才生效。'
    );
    process.exitCode = 1;
  }
  if (unexpected.length > 0) {
    console.error(
      `${REPOSITORY}@${BRANCH}：以下必要檢查未獲 D-013 核准 → ${unexpected.join('、')}`
    );
    process.exitCode = 1;
  }
  if (policyFailures.length > 0) {
    console.error(
      `${REPOSITORY}@${BRANCH}：D-013 保護政策不符 → ${policyFailures.join('；')}`
    );
    process.exitCode = 1;
  }
  if (
    missing.length === 0 &&
    unexpected.length === 0 &&
    policyFailures.length === 0
  ) {
    console.log(
      `Branch protection OK：${REPOSITORY}@${BRANCH} 必要檢查完全等於 ${REQUIRED_CHECKS.join('、')}；strict=true、review count=0、conversation resolution=true、enforce_admins=true、force push/deletion=false。`
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
