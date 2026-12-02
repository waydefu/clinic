import { readFileSync } from 'node:fs';
import process from 'node:process';
import { isDirectRun } from './direct-run.mjs';

import { isUtcIsoTimestamp } from '../apps/web/public/vendor/domain/timestamp.js';
import { REQUIRED_JOBS } from './generate-ci-evidence.mjs';

const REPOSITORY = 'waydefu/clinic';
const FULL_SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const CONTAINER_TARGETS = ['api', 'worker', 'internal-test-outbox'];
// Mirrors the current container workflow's isolated Node probes.
const CONTAINER_NODE = 'v24.20.0';
const validUtc = (value) =>
  typeof value === 'string' && isUtcIsoTimestamp(value);
const positiveId = (value) => Number.isSafeInteger(value) && value > 0;
const validDigest = (value) => typeof value === 'string' && DIGEST.test(value);
const limitations = Object.freeze([
  'Consistency of supplied local inputs only; not authenticated GitHub or cloud evidence, a CP-08 row PASS, or RC acceptance.',
  'Check actual main workflow runs, archive digest and custody independently. The container summary and artifact metadata do not establish a run attempt.',
  'Exact-release row-specific test results, runtime/cloud readback, and named owner acceptance remain required.'
]);

function checkRun(run, name, issues) {
  if (
    !positiveId(run?.id) ||
    run.name !== name ||
    run.status !== 'completed' ||
    run.conclusion !== 'success'
  )
    issues.push(`${name}: missing or unsuccessful workflow run summary.`);
}

function checkArtifact(
  metadata,
  expectedName,
  run,
  sha,
  nowUtc,
  issues,
  label
) {
  const id = metadata?.id;
  if (
    !positiveId(id) ||
    metadata.name !== expectedName ||
    metadata.url !==
      `https://api.github.com/repos/${REPOSITORY}/actions/artifacts/${id}` ||
    metadata.archive_download_url !==
      `https://api.github.com/repos/${REPOSITORY}/actions/artifacts/${id}/zip`
  )
    issues.push(`${label}: missing or inconsistent artifact identity.`);
  if (
    metadata?.expired !== false ||
    !validUtc(metadata?.created_at) ||
    !validUtc(metadata?.updated_at) ||
    !validUtc(metadata?.expires_at) ||
    Date.parse(metadata.created_at) > Date.parse(metadata.updated_at) ||
    Date.parse(metadata.updated_at) > Date.parse(nowUtc) ||
    Date.parse(metadata.expires_at) <= Date.parse(nowUtc) ||
    !validDigest(metadata?.digest)
  )
    issues.push(
      `${label}: unavailable artifact expiry, UTC timestamps or digest.`
    );

  // This is the actual workflow_run object returned in GitHub artifact
  // metadata. Its head_sha is the PR source SHA on pull_request, not
  // necessarily the tested merge commit; requiring main and both exact SHA
  // fields later is deliberate.
  const provenance = metadata?.workflow_run;
  if (
    !positiveId(provenance?.id) ||
    provenance.id !== run?.id ||
    !positiveId(provenance.repository_id) ||
    provenance.repository_id !== provenance.head_repository_id ||
    provenance.head_branch !== 'main' ||
    provenance.head_sha !== sha
  )
    issues.push(
      `${label}: artifact is not bound to the supplied main-run SHA.`
    );
  return { id, repositoryId: provenance?.repository_id };
}

function checkVerify(verification, sha, nowUtc, issues) {
  const run = verification?.run;
  const evidence = verification?.evidence;
  checkRun(run, 'verify', issues);
  const artifact = checkArtifact(
    verification?.metadata,
    'verification-evidence',
    run,
    sha,
    nowUtc,
    issues,
    'verify'
  );
  if (
    evidence?.schemaVersion !== 3 ||
    evidence.kind !== 'ci-verification' ||
    evidence.repository !== REPOSITORY ||
    evidence.commit !== sha ||
    evidence.ref !== 'refs/heads/main' ||
    !['push', 'workflow_dispatch'].includes(evidence.event) ||
    evidence.workflow !== 'verify' ||
    evidence.conclusion !== 'success' ||
    !validUtc(evidence.generatedAt) ||
    Date.parse(evidence.generatedAt) > Date.parse(nowUtc) ||
    // Artifact timestamps are second precision; a same-second generatedAt
    // with milliseconds is still logically prior to the upload.
    (validUtc(verification?.metadata?.updated_at) &&
      Date.parse(evidence.generatedAt) >
        Date.parse(verification.metadata.updated_at) + 999)
  )
    issues.push(
      'verify: evidence does not describe a successful exact-main source run.'
    );
  if (
    !positiveId(run?.id) ||
    evidence?.run?.id !== String(run.id) ||
    typeof evidence?.run?.attempt !== 'string' ||
    !/^[1-9][0-9]*$/.test(evidence.run.attempt) ||
    evidence.run.url !==
      `https://github.com/${REPOSITORY}/actions/runs/${run.id}`
  )
    issues.push(
      'verify: evidence run identifier, attempt or URL is inconsistent.'
    );
  // When supplied, the full GitHub run response carries additional details.
  // The connector's run summary does not; never pretend those were read back.
  if (
    (run?.event !== undefined && run.event !== evidence?.event) ||
    (run?.run_attempt !== undefined &&
      String(run.run_attempt) !== evidence?.run?.attempt) ||
    (run?.head_sha !== undefined && run.head_sha !== sha) ||
    (run?.head_branch !== undefined && run.head_branch !== 'main')
  )
    issues.push(
      'verify: additional supplied run provenance conflicts with evidence.'
    );

  const jobs = Array.isArray(evidence?.requiredJobs)
    ? evidence.requiredJobs
    : [];
  const required = REQUIRED_JOBS.map(([name]) => name);
  if (
    jobs.length !== required.length ||
    new Set(jobs.map((job) => job?.name)).size !== required.length ||
    !required.every((name) =>
      jobs.some((job) => job?.name === name && job?.result === 'success')
    )
  )
    issues.push(
      'verify: required job results are missing, duplicated or not successful.'
    );
  if (
    evidence?.sast?.reportedCommit !== sha ||
    evidence?.sast?.commitMatchesCandidate !== true
  )
    issues.push('verify: SAST result does not bind the exact candidate.');
  return artifact;
}

function checkContainers(containers, verify, sha, nowUtc, issues) {
  const run = containers?.run;
  checkRun(run, 'Container source verification', issues);
  // main 的 push run 建置的就是同一個精確 SHA，與手動 dispatch 等價；PR run 不算。
  if (
    (run?.event !== undefined &&
      !['push', 'workflow_dispatch'].includes(run.event)) ||
    (run?.head_sha !== undefined && run.head_sha !== sha) ||
    (run?.head_branch !== undefined && run.head_branch !== 'main')
  )
    issues.push(
      'container: additional run provenance is not an exact-main push or dispatch.'
    );

  const artifacts = Array.isArray(containers?.artifacts)
    ? containers.artifacts
    : [];
  const targets = artifacts.map((entry) => entry?.summary?.target);
  if (
    targets.length !== CONTAINER_TARGETS.length ||
    new Set(targets).size !== CONTAINER_TARGETS.length ||
    !CONTAINER_TARGETS.every((target) => targets.includes(target))
  )
    issues.push(
      'container: exactly one record per required source target is required.'
    );

  const ids = new Set([verify.id]);
  for (const [index, entry] of artifacts.entries()) {
    const label = `container record ${index + 1}`;
    const summary = entry?.summary;
    const target = summary?.target;
    const artifact = checkArtifact(
      entry?.metadata,
      CONTAINER_TARGETS.includes(target)
        ? `container-source-${target}-${sha}`
        : undefined,
      run,
      sha,
      nowUtc,
      issues,
      label
    );
    if (ids.has(artifact.id)) issues.push(`${label}: duplicate artifact ID.`);
    ids.add(artifact.id);
    if (artifact.repositoryId !== verify.repositoryId)
      issues.push(`${label}: artifact repository does not match verify.`);
    if (
      !CONTAINER_TARGETS.includes(target) ||
      summary?.candidate !== sha ||
      summary?.revision_label !== sha ||
      !validDigest(summary?.image_id) ||
      summary?.node !== CONTAINER_NODE ||
      summary?.user !== 'node' ||
      summary?.application_started !== false ||
      summary?.network !== 'none' ||
      summary?.published !== false
    )
      issues.push(
        `${label}: source image probe is incomplete or inconsistent.`
      );
  }
}

/**
 * This tool consumes extracted JSON and actual artifact/run metadata supplied
 * by the operator. It is intentionally an offline consistency lint, not a
 * downloader, ZIP verifier, workflow evaluator or source of acceptance.
 */
export function evaluateCp08SourceEvidence(input, { nowUtc } = {}) {
  const issues = [];
  const sha = input?.expectedReleaseSha;
  if (input?.schemaVersion !== 1) issues.push('Input schemaVersion must be 1.');
  if (typeof sha !== 'string' || !FULL_SHA.test(sha))
    issues.push('Expected release must be a full lowercase Git SHA.');
  if (!validUtc(nowUtc))
    issues.push('Clock must be a valid UTC ISO timestamp.');

  if (issues.length === 0) {
    const verify = checkVerify(input.verification, sha, nowUtc, issues);
    checkContainers(input.containers, verify, sha, nowUtc, issues);
    if (input.verification?.run?.id === input.containers?.run?.id)
      issues.push(
        'verify and Container source verification need distinct workflow runs.'
      );
  }
  return {
    verdict: issues.length === 0 ? 'CONSISTENT_SOURCE_INPUTS' : 'NOT_READY',
    issues,
    limitations: [...limitations]
  };
}

function main() {
  const path = process.argv[2];
  if (!path || path === '--help') {
    console.log(
      'Usage: node scripts/cp08-source-evidence.mjs <local-input-bundle.json>'
    );
    console.log(
      'schemaVersion=1, expectedReleaseSha, verification:{run,metadata,evidence}, containers:{run,artifacts:[{metadata,summary}]}'
    );
    console.log(
      'Use actual GitHub run summaries and artifact metadata; evidence is ci-verification.json; each summary is <target>-summary.json.'
    );
    console.log(limitations.join('\n'));
    process.exitCode = path === '--help' ? 0 : 2;
    return;
  }
  try {
    const input = JSON.parse(readFileSync(path, 'utf8'));
    const report = evaluateCp08SourceEvidence(input, {
      nowUtc: new Date().toISOString()
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.verdict !== 'CONSISTENT_SOURCE_INPUTS') process.exitCode = 1;
  } catch {
    console.error('Cannot read the local source evidence input JSON.');
    process.exitCode = 2;
  }
}
if (isDirectRun(import.meta.url)) main();
