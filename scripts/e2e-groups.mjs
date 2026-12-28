import { glob, readFile } from 'node:fs/promises';
import { sep } from 'node:path';
import process from 'node:process';

import { isDirectRun } from './direct-run.mjs';
import { WEBKIT_SPECS } from './e2e-webkit-specs.mjs';

export { WEBKIT_SPECS };

// E2E 從單一 job 拆成多組之後，多了一個單一 job 不會有的失敗模式：**新增的 spec
// 沒有被分進任何一組，於是不再執行，而 CI 仍然全綠**。漏跑的測試比紅叉危險，因為
// 它看起來像通過。這份清單因此是分組的唯一真實來源——workflow 用 `--args` 從這裡
// 取 Playwright 參數，這個 gate 再反過來驗證三件事對得起來：
//   1. tests/e2e 下每一支 spec 都剛好屬於一組；
//   2. 清單裡的每個檔案都真的存在（改名不會靜靜地少跑一組）；
//   3. verify.yml 的 matrix 與這裡算出的 job 清單一致（不會少跑一組或一片）。
//
// 規則判斷是純函式並且匯出，可以在沒有 repository 的情況下測試：一個無法單獨執行
// 的 gate，就是一個沒有人能證明它還有效的 gate。

export const SPEC_DIRECTORY = 'tests/e2e';

export const WORKFLOW = '.github/workflows/verify.yml';

// 分組依據是「壞掉的時候你會想找誰」，不是檔案大小。組名會直接成為 PR 上的
// check 名稱的開頭（`e2e-<group>…`，切片的組後面再接引擎與第幾片），所以它同時是給人看的標籤。
// 例外：calendar-pilot-correction 與 workbench-followup 放在 auth-rbac，是 appointments
// 還沒切片、常撞到 20 分鐘 job 上限時搬過去的（2026-12-22）。
export const E2E_GROUPS = {
  'auth-rbac': [
    'delegated-deletion.spec.ts',
    'role-maintenance-responsive.spec.ts',
    'business-tab.spec.ts',
    'business-boot-race.spec.ts',
    'business-step-up.spec.ts',
    'settings-pages.spec.ts',
    'calendar-pilot-correction.spec.ts',
    'calendar-steps.spec.ts',
    'workbench-followup.spec.ts',
    'business-unsure-result.spec.ts',
    'settings-saved-words.spec.ts'
  ],
  appointments: [
    'reauth-totp-dialog.spec.ts',
    'legacy-login-flash.spec.ts',
    'signin.spec.ts',
    'session-resume.spec.ts',
    'week-calendar.spec.ts',
    'workbench-booking.spec.ts',
    'workbench-lifecycle.spec.ts',
    'workbench-unsure-result.spec.ts'
  ],
  'patient-portal': [
    'clinic-announcement.spec.ts',
    'clinic-site.spec.ts',
    'internal-test-booking.spec.ts',
    'booking-page-2026-12-25.spec.ts',
    'booking-complete-result.spec.ts',
    'booking-polish-w12.spec.ts',
    'patient-booking.spec.ts',
    'privacy-policy.spec.ts',
    'public-404-recovery.spec.ts'
  ],
  mobile: ['mobile-layout.spec.ts', 'responsive.spec.ts'],
  // PHONE-GATE：三個介面 × 六個視窗格 × 兩個引擎。自成一組，矩陣變大時不拖慢
  // mobile 組，也不吃掉其他組 20 分鐘的 job 上限。
  phone: [
    'phone-matrix.spec.ts',
    'workbench-look-tail.spec.ts',
    'scroll-place.spec.ts',
    'scroll-glide.spec.ts',
    'workbench-phrases.spec.ts',
    'workbench-press.spec.ts',
    'workbench-own-write.spec.ts',
    'confirm-double-tap.spec.ts'
  ],
  accessibility: [
    'accessibility.spec.ts',
    'manual-accessibility-preconditions.spec.ts',
    'no-script.spec.ts',
    'evidence-themes-axe.spec.ts'
  ],
  // 版面、字體、動態與效能預算：不屬於任何一條業務流程，但拆組時最容易被遺漏。
  ui: [
    'affordance.spec.ts',
    'painted-contrast.spec.ts',
    'performance.spec.ts',
    'theme.spec.ts',
    'typography.spec.ts',
    'ui-redesign.spec.ts',
    'workbench-polish-w12.spec.ts',
    'workbench-shell.spec.ts',
    'workbench-glance.spec.ts',
    'evidence-surfaces.spec.ts',
    'ink-tint.spec.ts'
  ]
};

// 5 分鐘內跑不完的組再切開：先依 Playwright project（WebKit 比 Chromium 慢 1～2.5 倍，
// 混在一起切會一片很輕、一片很重），再用 Playwright 內建的 `--shard` 平均分。數字是
// 片數；沒列在這裡的組整組一個 job。`--shard` 保證各片合起來剛好是全部，所以只要每
// 一片都有跑，就沒有測試被漏掉。
//
// 片數不是越多越好：每一片都要重付約一分鐘的安裝，而所有 PR 共用同時執行的名額
// （https://docs.github.com/en/actions/reference/limits），切太細時大家都在排隊。
// 2026-12-23 切成 26 片，尖峰時光排隊就超過 8 分鐘。某一片接近 5 分鐘才加一，並同步
// verify.yml 的 matrix 與 outputs（check:e2e-groups 會列出缺哪幾行）。
export const E2E_SPLITS = {
  'auth-rbac': { chromium: 1, webkit: 3 },
  appointments: { chromium: 2, webkit: 4 },
  'patient-portal': { chromium: 2, webkit: 5 },
  phone: { chromium: 1, webkit: 3 }
};

// `rules` job（Firestore Emulator）的片數，用 Vitest 內建的 `--shard` 依檔案分。
export const FIRESTORE_SHARDS = 2;

export function firestoreShards(count = FIRESTORE_SHARDS) {
  return Array.from({ length: count }, (_, i) => `${i + 1}of${count}`);
}

/**
 * Every CI job the groups expand to. `name` is the matrix value; `project` and
 * `shard` are `null` when the job runs the whole group.
 */
export function e2eJobs(
  groups = E2E_GROUPS,
  splits = groups === E2E_GROUPS ? E2E_SPLITS : {}
) {
  return Object.keys(groups).flatMap((group) => {
    if (!Object.hasOwn(splits, group))
      return [{ name: group, group, project: null, shard: null }];
    return Object.entries(splits[group]).flatMap(([project, count]) =>
      Array.from({ length: count }, (_, i) => ({
        name:
          count === 1
            ? `${group}-${project}`
            : `${group}-${project}-${i + 1}of${count}`,
        group,
        project,
        shard: count === 1 ? null : `${i + 1}/${count}`
      }))
    );
  });
}

export function browsersFor(
  name,
  groups = E2E_GROUPS,
  webkitSpecs = WEBKIT_SPECS
) {
  const job = e2eJobs(groups).find((candidate) => candidate.name === name);
  if (job !== undefined && job.project !== null) return [job.project];
  const files = Object.hasOwn(groups, name) ? groups[name] : undefined;
  if (files === undefined) return null;
  return files.some((file) => webkitSpecs.includes(file))
    ? ['chromium', 'webkit']
    : ['chromium'];
}

export function filesFor(group, groups = E2E_GROUPS) {
  const files = Object.hasOwn(groups, group) ? groups[group] : undefined;
  if (files === undefined) return null;
  return files.map((file) => `${SPEC_DIRECTORY}/${file}`);
}

// 一個 job 交給 Playwright 的完整參數。
export function argsFor(name, groups = E2E_GROUPS) {
  const job = e2eJobs(groups).find((candidate) => candidate.name === name);
  if (job === undefined) return null;
  return [
    ...(job.project === null ? [] : [`--project=${job.project}`]),
    ...(job.shard === null ? [] : [`--shard=${job.shard}`]),
    ...filesFor(job.group, groups)
  ];
}

// verify.yml 的 matrix 寫成 `group:` 後面接一串 `- <name>`。只讀那一段，不引入
// YAML 相依：這個 gate 需要知道的僅僅是有哪些 job 真的會被執行。檔案裡任何
// 一處 `exclude:`／`include:` 都會改變實際執行的內容，因此當成讀不到，不猜。
export function matrixGroupsIn(workflowText, key = 'group') {
  if (/^\s*(?:exclude|include):/m.test(workflowText)) return null;
  const lines = workflowText.split(/\r?\n/);
  const start = lines.findIndex(
    (line) => /^\s*([\w-]+):\s*$/.exec(line)?.[1] === key
  );
  if (start === -1) return null;

  const groups = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^\s*-\s*([\w-]+)\s*$/.exec(line);
    if (match === null) break;
    groups.push(match[1]);
  }
  return groups.length === 0 ? null : groups;
}

// 每一片用自己的名字把結果交給 `Verification evidence`（見 e2e job 的 outputs）。
export function outputJobsIn(workflowText) {
  return [
    ...workflowText.matchAll(
      /^\s+([\w-]+): \$\{\{ steps\.e2e\.outputs\.([\w-]+) \}\}\s*$/gm
    )
  ]
    .filter(([, name, source]) => name === source)
    .map(([, name]) => name);
}

/** Differences between the jobs defined here and a list read from verify.yml. */
function compareJobs({ expected, actual, unknown, missing, repeated }) {
  const failures = [];
  for (const name of new Set(actual))
    if (!expected.includes(name)) failures.push(`${unknown}: ${name}`);
  for (const name of expected)
    if (!actual.includes(name)) failures.push(`${missing}: ${name}`);
  for (const name of new Set(actual))
    if (actual.filter((other) => other === name).length > 1)
      failures.push(`${repeated}: ${name}`);
  return failures;
}

export function reviewFirestoreShards(
  matrixShards,
  expected = firestoreShards()
) {
  if (matrixShards === null)
    return [`Could not read the Firestore shard matrix from ${WORKFLOW}`];
  return compareJobs({
    expected,
    actual: matrixShards,
    unknown: `${WORKFLOW} runs a Firestore shard that is not defined here`,
    missing: `Firestore shard is defined here but ${WORKFLOW} never runs it`,
    repeated: `${WORKFLOW} runs a Firestore shard twice`
  });
}

/** A split must name exactly the engines its specs run on, or tests vanish. */
function reviewSplits(groups, splits, webkitSpecs) {
  const failures = [];
  for (const [group, split] of Object.entries(splits)) {
    if (!Object.hasOwn(groups, group)) {
      failures.push(`Split names a group that does not exist: ${group}`);
      continue;
    }
    const needed = groups[group].some((file) => webkitSpecs.includes(file))
      ? ['chromium', 'webkit']
      : ['chromium'];
    if (Object.keys(split).sort().join() !== needed.join())
      failures.push(
        `Split of ${group} must cover exactly these projects: ${needed.join(', ')}`
      );
    for (const [project, count] of Object.entries(split))
      if (!Number.isInteger(count) || count < 1)
        failures.push(
          `Split of ${group} has an invalid ${project} shard count: ${count}`
        );
  }
  return failures;
}

/**
 * @param specFiles Repository-relative paths of every spec under tests/e2e.
 * @param matrixGroups Job names verify.yml actually runs; `null` when the
 *   matrix could not be found, `undefined` to skip the cross-check.
 * @param outputJobs Job names whose result verify.yml hands to the evidence
 *   job; `undefined` to skip the cross-check.
 */
export function reviewGroups({
  specFiles,
  groups = E2E_GROUPS,
  splits = groups === E2E_GROUPS ? E2E_SPLITS : {},
  matrixGroups,
  outputJobs,
  webkitSpecs = groups === E2E_GROUPS ? WEBKIT_SPECS : []
} = {}) {
  const failures = [];
  const assigned = new Map();

  for (const [group, files] of Object.entries(groups))
    for (const file of files) {
      const path = `${SPEC_DIRECTORY}/${file}`;
      const owner = assigned.get(path);
      if (owner === undefined) assigned.set(path, group);
      else
        failures.push(`Spec is in two groups (${owner} and ${group}): ${path}`);
    }

  for (const spec of webkitSpecs) {
    const path = `${SPEC_DIRECTORY}/${spec}`;
    if (!assigned.has(path))
      failures.push(`WebKit spec belongs to no E2E group: ${path}`);
  }

  const present = new Set(specFiles);

  for (const [path, group] of assigned)
    if (!present.has(path))
      failures.push(`Group ${group} lists a spec that does not exist: ${path}`);

  for (const path of present)
    if (!assigned.has(path))
      failures.push(
        `Spec belongs to no E2E group and would never run: ${path}`
      );

  const splitFailures = reviewSplits(groups, splits, webkitSpecs);
  if (splitFailures.length > 0) return [...failures, ...splitFailures];

  const expected = e2eJobs(groups, splits).map(({ name }) => name);
  if (matrixGroups === null)
    failures.push(`Could not read the E2E matrix from ${WORKFLOW}`);
  else if (matrixGroups !== undefined)
    failures.push(
      ...compareJobs({
        expected,
        actual: matrixGroups,
        unknown: `${WORKFLOW} runs a group that is not defined here`,
        missing: `Group is defined here but ${WORKFLOW} never runs it`,
        repeated: `${WORKFLOW} runs a group twice`
      })
    );
  if (outputJobs !== undefined)
    failures.push(
      ...compareJobs({
        expected,
        actual: outputJobs,
        unknown: `${WORKFLOW} reports a result for a job that is not defined here`,
        missing: `${WORKFLOW} never hands this job's result to the evidence job`,
        repeated: `${WORKFLOW} reports a job's result twice`
      })
    );

  return failures;
}

async function main() {
  // workflow 用 --args 取得一個 job 的 Playwright 參數，--browsers 取得所需引擎；
  // --files 列出整組的 spec 路徑，供本機使用。
  const lookups = {
    '--args': argsFor,
    '--browsers': browsersFor,
    '--files': filesFor
  };
  const requested = process.argv.findIndex((argument) =>
    Object.hasOwn(lookups, argument)
  );
  if (requested !== -1) {
    const lookup = process.argv[requested];
    const name = process.argv[requested + 1];
    const values = lookups[lookup](name);
    if (values === null) {
      const known =
        lookup === '--files'
          ? Object.keys(E2E_GROUPS)
          : e2eJobs().map((job) => job.name);
      console.error(
        `Unknown E2E group: ${name}. Known groups: ${known.join(', ')}.`
      );
      process.exitCode = 1;
      return;
    }
    console.log(values.join(' '));
    return;
  }

  const specFiles = [];
  for await (const entry of glob(`${SPEC_DIRECTORY}/**/*.spec.ts`, {
    cwd: process.cwd()
  }))
    specFiles.push(entry.split(sep).join('/'));

  const workflow = await readFile(WORKFLOW, 'utf8');
  const failures = [
    ...reviewGroups({
      specFiles,
      matrixGroups: matrixGroupsIn(workflow),
      outputJobs: outputJobsIn(workflow)
    }),
    ...reviewFirestoreShards(matrixGroupsIn(workflow, 'shard'))
  ];

  if (failures.length > 0) {
    console.error('E2E group check failed:');
    for (const failure of failures) console.error(`- ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(
      `E2E group check passed (${specFiles.length} specs across ${
        Object.keys(E2E_GROUPS).length
      } groups and ${e2eJobs().length} jobs; ${FIRESTORE_SHARDS} Firestore shards).`
    );
  }
}

if (isDirectRun(import.meta.url)) await main();
