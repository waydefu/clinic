import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { isDirectRun } from './direct-run.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export function resolveSastEvidenceOutputDir(rawDir, rootDir = REPO_ROOT) {
  if (typeof rawDir !== 'string' || rawDir.trim() === '') {
    throw new Error(
      'SAST_EVIDENCE_OUTPUT_DIR must be a non-empty workspace path.'
    );
  }
  const base = resolve(rootDir);
  const target = resolve(base, rawDir);
  const rel = relative(base, target);
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error(`SAST_EVIDENCE_OUTPUT_DIR escapes workspace: ${rawDir}`);
  }
  return target;
}

const DEFAULT_PATHS = {
  json: 'output/evidence/semgrep-results.json',
  sarif: 'output/evidence/semgrep-results.sarif',
  exitCode: 'output/evidence/semgrep-exit-code.txt',
  version: 'output/evidence/semgrep-version.txt',
  approvedSuppressions: 'security/sast-approved-suppressions.json'
};

function parseJson(raw) {
  if (raw === null) return { value: null, error: 'missing' };
  try {
    return { value: JSON.parse(raw), error: null };
  } catch {
    return { value: null, error: 'invalid-json' };
  }
}

function parseExitCode(raw) {
  if (raw === null) return null;
  const value = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(value) && value >= 0 && value <= 255 ? value : null;
}

function commaSeparated(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function sha256(raw) {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function parseRuleManifest(raw, expectedCount) {
  if (raw === null)
    return { valid: false, error: 'missing', entries: [], sha256: null };

  const entries = raw.trimEnd().split(/\r?\n/);
  const safePath = /^(?:javascript|typescript)\/[A-Za-z0-9._/-]+\.ya?ml$/u;
  if (
    entries.length !== expectedCount ||
    entries.some(
      (entry) =>
        entry.length === 0 || entry.includes('..') || !safePath.test(entry)
    ) ||
    entries.some((entry, index) => index > 0 && entry <= entries[index - 1])
  )
    return {
      valid: false,
      error: 'invalid-entries',
      entries: [],
      sha256: sha256(raw)
    };

  return { valid: true, error: null, entries, sha256: sha256(raw) };
}

// 原始碼裡的 nosemgrep 註解會讓 Semgrep 把那筆結果從 JSON 拿掉，但在 SARIF 留下並
// 標成 inSource 抑制。只有登記在 security/sast-approved-suppressions.json、並由負責人
// 在決策登記簿核准的抑制才算數，而且每筆條目剛好對應一個被抑制的結果：清單外的
// 抑制、同一條目被第二個結果用到、或條目已經沒有對應的結果，都會擋下。比對用規則
// 與檔案，不用行號——檔案上方的無關修改不該讓檢查變紅。
const SUPPRESSION_RULE_ID = /^[A-Za-z0-9._-]+$/u;
const SUPPRESSION_PATH = /^[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*$/u;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;

function suppressionKey(ruleId, path) {
  return JSON.stringify([ruleId, path]);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function parseApprovedSuppressions(raw) {
  const invalid = (error) => ({
    valid: false,
    error,
    entries: [],
    sha256: raw === null ? null : sha256(raw)
  });
  const parsed = parseJson(raw);
  if (parsed.error !== null) return invalid(parsed.error);

  const list = parsed.value?.suppressions;
  if (parsed.value?.schemaVersion !== 1 || !Array.isArray(list))
    return invalid('invalid-shape');

  const keys = new Set();
  for (const entry of list) {
    if (
      typeof entry?.ruleId !== 'string' ||
      !SUPPRESSION_RULE_ID.test(entry.ruleId) ||
      typeof entry.path !== 'string' ||
      !SUPPRESSION_PATH.test(entry.path) ||
      entry.path.split('/').some((part) => part === '.' || part === '..') ||
      !nonEmptyString(entry.approvalId) ||
      typeof entry.approvedOn !== 'string' ||
      !ISO_DATE.test(entry.approvedOn) ||
      !nonEmptyString(entry.reason)
    )
      return invalid('invalid-entries');
    const key = suppressionKey(entry.ruleId, entry.path);
    if (keys.has(key)) return invalid('duplicate-entries');
    keys.add(key);
  }

  return {
    valid: true,
    error: null,
    entries: list.map(({ ruleId, path, approvalId, approvedOn }) => ({
      ruleId,
      path,
      approvalId,
      approvedOn
    })),
    sha256: sha256(raw)
  };
}

// 回傳 null＝沒被抑制；undefined＝抑制的寫法不是 Semgrep 的 inSource（例如
// external、被拒絕的抑制），當成證據不一致。
function suppressionOf(result) {
  const suppressions = result?.suppressions;
  if (
    suppressions === undefined ||
    (Array.isArray(suppressions) && suppressions.length === 0)
  )
    return null;
  if (
    !Array.isArray(suppressions) ||
    suppressions.some(
      (item) =>
        item?.kind !== 'inSource' ||
        (item.status !== undefined && item.status !== 'accepted')
    )
  )
    return undefined;

  const location = result.locations?.[0]?.physicalLocation;
  const uri = location?.artifactLocation?.uri;
  return {
    ruleId: typeof result.ruleId === 'string' ? result.ruleId : null,
    path: typeof uri === 'string' ? uri.replace(/^\.\//u, '') : null,
    startLine: Number.isInteger(location?.region?.startLine)
      ? location.region.startLine
      : null
  };
}

function reviewSuppressions(suppressed, entries) {
  const remaining = new Map(
    entries.map((entry) => [suppressionKey(entry.ruleId, entry.path), entry])
  );
  const approved = [];
  const unapproved = [];
  for (const result of suppressed) {
    const key = suppressionKey(result.ruleId, result.path);
    const entry = remaining.get(key);
    if (entry === undefined) {
      unapproved.push(result);
      continue;
    }
    remaining.delete(key);
    approved.push({ ...result, approvalId: entry.approvalId });
  }
  return {
    approved,
    unapproved,
    unusedApprovals: [...remaining.values()]
  };
}

function summarizeRules({ env, ruleFiles, ruleManifestRaw }) {
  const localConfigs = commaSeparated(env.SAST_LOCAL_RULE_CONFIGS);
  const manifestPath = env.SAST_UPSTREAM_RULE_MANIFEST ?? 'unknown';
  const upstreamRoot = (
    env.SAST_UPSTREAM_RULE_ROOT ?? '.semgrep-rules'
  ).replace(/\\/gu, '/');
  const expectedUpstreamCount = Number.parseInt(
    env.SAST_EXPECTED_UPSTREAM_RULE_COUNT ?? '',
    10
  );
  const configuredRuleCount = Number.parseInt(
    env.SAST_CONFIGURED_RULE_COUNT ?? '',
    10
  );
  const manifest = parseRuleManifest(ruleManifestRaw, expectedUpstreamCount);
  const expectedPaths = [
    ...localConfigs,
    ...manifest.entries.map((entry) => `${upstreamRoot}/${entry}`)
  ];
  const filesByPath = new Map(
    ruleFiles.map(({ path, raw }) => [path.replace(/\\/gu, '/'), raw])
  );
  const files = expectedPaths.map((path) => {
    const raw = filesByPath.get(path) ?? null;
    return {
      path,
      sha256: raw === null ? null : sha256(raw)
    };
  });
  const missingFiles = files
    .filter((file) => file.sha256 === null)
    .map((file) => file.path);
  const valid =
    localConfigs.length > 0 &&
    Number.isInteger(expectedUpstreamCount) &&
    expectedUpstreamCount > 0 &&
    Number.isInteger(configuredRuleCount) &&
    configuredRuleCount > 0 &&
    manifest.valid &&
    missingFiles.length === 0 &&
    ruleFiles.length === expectedPaths.length;

  return {
    valid,
    error: valid
      ? null
      : (manifest.error ??
        (missingFiles.length > 0 ? 'missing-rule-files' : 'invalid-metadata')),
    repository: env.SAST_RULES_REPOSITORY ?? 'unknown',
    revision: env.SAST_RULES_REVISION ?? 'unknown',
    localConfigs,
    upstreamManifest: {
      path: manifestPath,
      sha256: manifest.sha256,
      entries: manifest.entries.length,
      expectedEntries: Number.isInteger(expectedUpstreamCount)
        ? expectedUpstreamCount
        : null
    },
    configuredRuleCount: Number.isInteger(configuredRuleCount)
      ? configuredRuleCount
      : null,
    fileCount: files.length,
    files,
    testOutcome: env.SAST_RULE_TEST_OUTCOME ?? 'missing'
  };
}

function semgrepJsonSummary(raw) {
  const parsed = parseJson(raw);
  if (parsed.error !== null)
    return {
      valid: false,
      error: parsed.error,
      findings: [],
      errors: [],
      scannedFiles: []
    };

  const findings = parsed.value?.results;
  const errors = parsed.value?.errors;
  const scannedFiles = parsed.value?.paths?.scanned;
  if (
    !Array.isArray(findings) ||
    !Array.isArray(errors) ||
    !Array.isArray(scannedFiles)
  ) {
    return {
      valid: false,
      error: 'invalid-shape',
      findings: [],
      errors: [],
      scannedFiles: []
    };
  }

  return {
    valid: true,
    error: null,
    findings,
    errors,
    scannedFiles
  };
}

function sarifSummary(raw) {
  const parsed = parseJson(raw);
  if (parsed.error !== null)
    return {
      valid: false,
      error: parsed.error,
      resultCount: 0,
      runCount: 0,
      ruleCount: 0,
      levels: {}
    };

  const document = parsed.value;
  if (document?.version !== '2.1.0' || !Array.isArray(document.runs)) {
    return {
      valid: false,
      error: 'invalid-shape',
      resultCount: 0,
      runCount: 0,
      ruleCount: 0,
      levels: {}
    };
  }

  const levels = {};
  const suppressed = [];
  let resultCount = 0;
  let ruleCount = 0;
  for (const run of document.runs) {
    if (
      !String(run?.tool?.driver?.name ?? '')
        .toLowerCase()
        .includes('semgrep')
    )
      return {
        valid: false,
        error: 'unexpected-tool',
        resultCount: 0,
        runCount: document.runs.length,
        ruleCount: 0,
        levels: {}
      };
    if (!Array.isArray(run?.tool?.driver?.rules))
      return {
        valid: false,
        error: 'invalid-rules',
        resultCount: 0,
        runCount: document.runs.length,
        ruleCount: 0,
        levels: {}
      };
    if (run.results !== undefined && !Array.isArray(run.results))
      return {
        valid: false,
        error: 'invalid-results',
        resultCount: 0,
        runCount: document.runs.length,
        ruleCount: 0,
        levels: {}
      };

    ruleCount += run.tool.driver.rules.length;
    for (const result of run.results ?? []) {
      const suppression = suppressionOf(result);
      if (suppression === undefined)
        return {
          valid: false,
          error: 'invalid-suppressions',
          resultCount: 0,
          runCount: document.runs.length,
          ruleCount: 0,
          levels: {}
        };
      if (suppression !== null) suppressed.push(suppression);
      resultCount += 1;
      const level = String(result?.level ?? 'unspecified');
      levels[level] = (levels[level] ?? 0) + 1;
    }
  }

  return {
    valid: true,
    error: null,
    resultCount,
    runCount: document.runs.length,
    ruleCount,
    levels,
    suppressed
  };
}

function classify({
  scanOutcome,
  exitCode,
  json,
  sarif,
  engineVersion,
  rules,
  approvedSuppressions,
  suppressionReview
}) {
  if (!rules.valid)
    return { conclusion: 'failure', reason: 'invalid-evidence' };

  if (rules.testOutcome !== 'success')
    return {
      conclusion: 'failure',
      reason:
        rules.testOutcome === 'failure' ? 'scanner-error' : 'invalid-evidence'
    };

  if (
    exitCode === null ||
    engineVersion.length === 0 ||
    !json.valid ||
    !sarif.valid ||
    !approvedSuppressions.valid ||
    // JSON 不含被抑制的結果，SARIF 含；扣掉抑制的筆數後兩邊必須一致。
    json.findings.length !== sarif.resultCount - sarif.suppressed.length ||
    sarif.ruleCount !== rules.configuredRuleCount
  )
    return { conclusion: 'failure', reason: 'invalid-evidence' };

  const expectedOutcome = exitCode === 0 ? 'success' : 'failure';
  if (scanOutcome !== expectedOutcome)
    return { conclusion: 'failure', reason: 'invalid-evidence' };

  if (json.errors.length > 0 || exitCode >= 2)
    return { conclusion: 'failure', reason: 'scanner-error' };

  if (suppressionReview.unapproved.length > 0)
    return { conclusion: 'failure', reason: 'unapproved-suppression' };

  if (suppressionReview.unusedApprovals.length > 0)
    return { conclusion: 'failure', reason: 'stale-suppression-approval' };

  if (json.findings.length > 0 && exitCode === 1)
    return { conclusion: 'failure', reason: 'findings' };

  if (json.findings.length > 0 || exitCode !== 0)
    return { conclusion: 'failure', reason: 'invalid-evidence' };

  return { conclusion: 'success', reason: null };
}

export function createSastEvidence({
  now = new Date(),
  env = {},
  jsonRaw = null,
  sarifRaw = null,
  exitCodeRaw = null,
  versionRaw = null,
  ruleFiles = [],
  ruleManifestRaw = null,
  approvedSuppressionsRaw = null
}) {
  const json = semgrepJsonSummary(jsonRaw);
  const sarif = sarifSummary(sarifRaw);
  const rules = summarizeRules({ env, ruleFiles, ruleManifestRaw });
  const approvedSuppressions = parseApprovedSuppressions(
    approvedSuppressionsRaw
  );
  const suppressionReview = reviewSuppressions(
    sarif.valid ? sarif.suppressed : [],
    approvedSuppressions.entries
  );
  const exitCode = parseExitCode(exitCodeRaw);
  const engineVersion = versionRaw?.trim() ?? '';
  const scanOutcome = env.SAST_SCAN_OUTCOME ?? 'missing';
  const classification = classify({
    scanOutcome,
    exitCode,
    json,
    sarif,
    engineVersion,
    rules,
    approvedSuppressions,
    suppressionReview
  });
  const repository = env.GITHUB_REPOSITORY ?? 'unknown/unknown';
  const runId = env.GITHUB_RUN_ID ?? 'unknown';
  const runUrl =
    runId === 'unknown'
      ? null
      : `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${repository}/actions/runs/${runId}`;

  return {
    schemaVersion: 1,
    kind: 'sast-verification',
    generatedAt: now.toISOString(),
    repository,
    commit: env.GITHUB_SHA ?? 'unknown',
    ref: env.GITHUB_REF ?? 'unknown',
    event: env.GITHUB_EVENT_NAME ?? 'unknown',
    engine: {
      name: 'Semgrep Community Edition',
      version: engineVersion || 'unknown',
      image: env.SAST_ENGINE_IMAGE ?? 'unknown',
      mode: 'oss-only'
    },
    rules,
    approvedSuppressions: {
      path:
        env.SAST_APPROVED_SUPPRESSIONS ?? DEFAULT_PATHS.approvedSuppressions,
      valid: approvedSuppressions.valid,
      error: approvedSuppressions.error,
      sha256: approvedSuppressions.sha256,
      entries: approvedSuppressions.entries.length
    },
    scan: {
      stepOutcome: scanOutcome,
      exitCode,
      jsonValid: json.valid,
      jsonError: json.error,
      sarifValid: sarif.valid,
      sarifError: sarif.error,
      findings: json.valid ? json.findings.length : null,
      scannerErrors: json.valid ? json.errors.length : null,
      scannedFiles: json.valid ? json.scannedFiles.length : null,
      sarifRuns: sarif.valid ? sarif.runCount : null,
      sarifResults: sarif.valid ? sarif.resultCount : null,
      sarifRules: sarif.valid ? sarif.ruleCount : null,
      sarifLevels: sarif.valid ? sarif.levels : {},
      suppressedInSource: sarif.valid ? sarif.suppressed.length : null,
      suppressions: sarif.valid ? suppressionReview : null
    },
    githubCodeScanning: {
      uploadAttempted: false,
      status:
        env.GITHUB_CODE_SCANNING_UPLOAD_STATUS ??
        'not-configured-for-this-workflow'
    },
    run: {
      id: runId,
      attempt: env.GITHUB_RUN_ATTEMPT ?? 'unknown',
      url: runUrl
    },
    conclusion: classification.conclusion,
    failureReason: classification.reason
  };
}

function safeMarkdown(value) {
  return String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
}

export function renderSastEvidenceSummary(evidence) {
  const result =
    evidence.conclusion === 'success'
      ? 'Semgrep completed with no findings or scanner errors.'
      : evidence.failureReason === 'findings'
        ? 'Semgrep produced one or more findings; this run is blocked.'
        : evidence.failureReason === 'scanner-error'
          ? 'Semgrep did not complete cleanly; this run is blocked.'
          : evidence.failureReason === 'unapproved-suppression'
            ? 'A finding was suppressed in source without a matching entry in the approved suppression list; this run is blocked.'
            : evidence.failureReason === 'stale-suppression-approval'
              ? 'An approved suppression no longer matches any suppressed finding; remove the entry. This run is blocked.'
              : 'The scan evidence is missing, malformed or inconsistent; this run is blocked.';

  return [
    '# SAST verification evidence',
    '',
    `- Conclusion: **${safeMarkdown(evidence.conclusion)}**`,
    `- Failure reason: \`${safeMarkdown(evidence.failureReason ?? 'none')}\``,
    `- Commit: \`${safeMarkdown(evidence.commit)}\``,
    `- Semgrep CE: \`${safeMarkdown(evidence.engine.version)}\``,
    `- Scanner image: \`${safeMarkdown(evidence.engine.image)}\``,
    `- Rules revision: \`${safeMarkdown(evidence.rules.revision)}\``,
    `- Rule tests: \`${safeMarkdown(evidence.rules.testOutcome)}\``,
    `- Configured rules: \`${safeMarkdown(
      evidence.rules.configuredRuleCount ?? 'unknown'
    )}\``,
    `- Hashed rule files: \`${safeMarkdown(
      evidence.rules.fileCount ?? 'unknown'
    )}\``,
    `- Scan exit code: \`${safeMarkdown(evidence.scan.exitCode ?? 'missing')}\``,
    `- Findings: \`${safeMarkdown(evidence.scan.findings ?? 'unknown')}\``,
    `- Suppressed in source: \`${safeMarkdown(
      evidence.scan.suppressedInSource ?? 'unknown'
    )}\` (approved list \`${safeMarkdown(
      evidence.approvedSuppressions.path
    )}\`, ${safeMarkdown(evidence.approvedSuppressions.entries)} entries)`,
    `- Scanner errors: \`${safeMarkdown(
      evidence.scan.scannerErrors ?? 'unknown'
    )}\``,
    `- Files scanned: \`${safeMarkdown(
      evidence.scan.scannedFiles ?? 'unknown'
    )}\``,
    `- GitHub code-scanning upload: \`${safeMarkdown(
      evidence.githubCodeScanning.status
    )}\` (not attempted)`,
    evidence.run.url === null
      ? '- Run: unavailable'
      : `- Run: ${evidence.run.url}`,
    `- Generated: ${safeMarkdown(evidence.generatedAt)}`,
    '',
    result,
    '',
    'Semgrep Community Edition is the blocking SAST gate for this run. It is not represented as equivalent to CodeQL cross-file analysis, and GitHub SARIF upload capability is reported separately from the scan result.',
    ''
  ].join('\n');
}

// GITHUB_OUTPUT 是一個逐行 `key=value` 的檔案，呼叫端（`verify.yml` 的 evidence
// job）就是靠它拿到「這次掃描自報的 commit」。值來自剛產出的證據物件，不是 workflow
// 另外回填的字串，所以證據檔與 output 不可能各說各話。
//
// 只放行不會改變行結構的字元：帶換行的值可以偽造出額外的 output。runner 給的
// GITHUB_SHA 目前不可能長成那樣，但這支腳本產出的是阻斷合併的證據，它的輸出格式
// 不該建立在「上游一定乾淨」之上。不合格就降級成 unknown，而呼叫端對不上候選
// commit 就會判失敗——方向是 fail-closed。
export function renderStepOutputs(evidence) {
  const safe = (value) =>
    /^[A-Za-z0-9._:-]+$/u.test(String(value)) ? String(value) : 'unknown';
  return [
    `conclusion=${safe(evidence.conclusion)}`,
    `commit=${safe(evidence.commit)}`,
    ''
  ].join('\n');
}

async function readOptional(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function runCli() {
  const outputDirectory = resolveSastEvidenceOutputDir(
    process.env.SAST_EVIDENCE_OUTPUT_DIR ?? 'output/evidence'
  );
  const manifestPath =
    process.env.SAST_UPSTREAM_RULE_MANIFEST ??
    'security/semgrep/upstream-rules.txt';
  const [
    jsonRaw,
    sarifRaw,
    exitCodeRaw,
    versionRaw,
    ruleManifestRaw,
    approvedSuppressionsRaw
  ] = await Promise.all([
    readOptional(process.env.SAST_JSON_PATH ?? DEFAULT_PATHS.json),
    readOptional(process.env.SAST_SARIF_PATH ?? DEFAULT_PATHS.sarif),
    readOptional(process.env.SAST_EXIT_CODE_PATH ?? DEFAULT_PATHS.exitCode),
    readOptional(process.env.SAST_VERSION_PATH ?? DEFAULT_PATHS.version),
    readOptional(manifestPath),
    readOptional(
      process.env.SAST_APPROVED_SUPPRESSIONS ??
        DEFAULT_PATHS.approvedSuppressions
    )
  ]);
  const parsedManifest = parseRuleManifest(
    ruleManifestRaw,
    Number.parseInt(process.env.SAST_EXPECTED_UPSTREAM_RULE_COUNT ?? '', 10)
  );
  const upstreamRoot = process.env.SAST_UPSTREAM_RULE_ROOT ?? '.semgrep-rules';
  const rulePaths = [
    ...commaSeparated(process.env.SAST_LOCAL_RULE_CONFIGS),
    ...parsedManifest.entries.map((entry) => join(upstreamRoot, entry))
  ];
  const ruleFiles = await Promise.all(
    rulePaths.map(async (path) => ({
      path: path.replace(/\\/gu, '/'),
      raw: await readOptional(path)
    }))
  );
  const evidence = createSastEvidence({
    env: process.env,
    jsonRaw,
    sarifRaw,
    exitCodeRaw,
    versionRaw,
    ruleFiles,
    ruleManifestRaw,
    approvedSuppressionsRaw
  });
  const summary = renderSastEvidenceSummary(evidence);

  await mkdir(outputDirectory, { recursive: true });
  await Promise.all([
    writeFile(
      join(outputDirectory, 'sast-verification.json'),
      `${JSON.stringify(evidence, null, 2)}\n`,
      'utf8'
    ),
    writeFile(join(outputDirectory, 'sast-verification.md'), summary, 'utf8')
  ]);

  if (process.env.GITHUB_STEP_SUMMARY) {
    await writeFile(process.env.GITHUB_STEP_SUMMARY, summary, {
      encoding: 'utf8',
      flag: 'a'
    });
  }

  if (process.env.GITHUB_OUTPUT) {
    await writeFile(process.env.GITHUB_OUTPUT, renderStepOutputs(evidence), {
      encoding: 'utf8',
      flag: 'a'
    });
  }

  console.log(
    `SAST evidence written to ${outputDirectory} (${evidence.conclusion}).`
  );
  if (evidence.conclusion !== 'success') process.exitCode = 1;
}

if (isDirectRun(import.meta.url)) await runCli();
