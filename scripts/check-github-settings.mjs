import process from 'node:process';

import { fetchGitHubApi } from './check-branch-protection.mjs';
import { isDirectRun } from './direct-run.mjs';

// 後台設定讀回：決策登錄 PHASE1-AUDIT-GOVERNANCE-2026-12-07 的「後台設定期望值」
// 要求 2026-12-12 前每週讀回一次，與登錄值比對，不同就通知負責人（取代另建
// 機器身分）。這些設定在網頁介面裡，版控看不到，被改掉也不會有任何紅燈。
//
// 不在 `verify` 裡：需要網路與 admin 權限的 token（security_and_analysis 只回給
// admin token）。用法：
//
//   GITHUB_TOKEN=$(gh auth token) corepack pnpm run check:github-settings
//
// 離開碼：0 = 全部相符；1 = 有差異；2 = 沒查成（無 token、讀取失敗、或讀不到
// security_and_analysis）——「沒查」絕不能長得像「通過」。
// 排程與通知方式不在這裡決定。

const REPOSITORY = process.env.GITHUB_SETTINGS_REPO ?? 'waydefu/clinic';

export const EXPECTED = {
  'security_and_analysis.secret_scanning.status': 'enabled',
  'security_and_analysis.secret_scanning_push_protection.status': 'enabled',
  has_wiki: false,
  'actions.allowed_actions': 'selected',
  'actions.sha_pinning_required': true,
  'selected_actions.github_owned_allowed': true,
  'selected_actions.verified_allowed': false,
  'selected_actions.patterns_allowed': ['pnpm/action-setup@*']
};

/**
 * 純核心。每個參數是 `{ status, body }`。
 *
 * @returns { drift: {setting, expected, actual}[] } 或 { unreadable: string[] }
 */
export function settingsDrift({ repo, permissions, selectedActions }) {
  const unreadable = Object.entries({
    repo,
    permissions,
    'selected-actions': selectedActions
  })
    .filter(([, response]) => response.status !== 200)
    .map(([name, response]) => `${name} (HTTP ${response.status})`);
  if (unreadable.length > 0) return { unreadable };

  const repoBody = JSON.parse(repo.body);
  const permissionsBody = JSON.parse(permissions.body);
  const selectedBody = JSON.parse(selectedActions.body);
  const security = repoBody.security_and_analysis;
  // 非 admin token 不會收到這欄；缺了就是「沒驗證」，不是通過。
  if (security === undefined)
    return { unreadable: ['repo.security_and_analysis'] };

  const actual = {
    'security_and_analysis.secret_scanning.status':
      security.secret_scanning?.status,
    'security_and_analysis.secret_scanning_push_protection.status':
      security.secret_scanning_push_protection?.status,
    has_wiki: repoBody.has_wiki,
    'actions.allowed_actions': permissionsBody.allowed_actions,
    'actions.sha_pinning_required': permissionsBody.sha_pinning_required,
    'selected_actions.github_owned_allowed': selectedBody.github_owned_allowed,
    'selected_actions.verified_allowed': selectedBody.verified_allowed,
    'selected_actions.patterns_allowed': selectedBody.patterns_allowed
  };

  const drift = [];
  for (const [setting, expected] of Object.entries(EXPECTED)) {
    const value = actual[setting];
    const same = Array.isArray(expected)
      ? Array.isArray(value) &&
        new Set(value).size === expected.length &&
        expected.every((item) => value.includes(item))
      : value === expected;
    if (!same) drift.push({ setting, expected, actual: value });
  }
  return { drift };
}

async function main() {
  // An empty GITHUB_TOKEN counts as absent, so GH_TOKEN still applies.
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!token) {
    console.error(
      'No GITHUB_TOKEN/GH_TOKEN in the environment, so GitHub settings were NOT checked.'
    );
    process.exit(2);
  }

  const api = (path) => fetchGitHubApi(path, { token });
  let result;
  try {
    result = settingsDrift({
      repo: await api(`/repos/${REPOSITORY}`),
      permissions: await api(`/repos/${REPOSITORY}/actions/permissions`),
      selectedActions: await api(
        `/repos/${REPOSITORY}/actions/permissions/selected-actions`
      )
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`Reading GitHub settings failed: ${detail}`);
    process.exit(2);
  }

  if (result.unreadable !== undefined) {
    console.error(
      `${REPOSITORY}：無法讀取／驗證 → ${result.unreadable.join('、')}（NOT checked；401 是 token 無效，403／404 多半是 token 沒有 admin 權限）。`
    );
    process.exit(2);
  }
  if (result.drift.length > 0) {
    for (const row of result.drift)
      console.error(
        `DRIFT ${row.setting}: expected ${JSON.stringify(row.expected)}, actual ${JSON.stringify(row.actual)}`
      );
    process.exit(1);
  }
  console.log(
    `GitHub settings OK：${REPOSITORY} 的 ${Object.keys(EXPECTED).length} 項設定皆與決策登錄相符。`
  );
}

if (isDirectRun(import.meta.url)) await main();
