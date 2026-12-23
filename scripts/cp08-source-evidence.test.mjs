import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { evaluateCp08SourceEvidence } from './cp08-source-evidence.mjs';
import { e2eJobs } from './e2e-groups.mjs';
import { createCiEvidence, REQUIRED_JOBS } from './generate-ci-evidence.mjs';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const REPO = 'waydefu/clinic';
const NOW = '2026-11-29T15:00:00Z';
const created = '2026-11-29T14:00:00Z';
const expires = '2026-12-13T14:00:00Z';
const DIGEST = 'sha256:' + 'c'.repeat(64);
const targets = ['api', 'worker', 'internal-test-outbox'];

function artifact(id, runId, name) {
  return {
    id,
    name,
    expired: false,
    digest: DIGEST,
    url: `https://api.github.com/repos/${REPO}/actions/artifacts/${id}`,
    archive_download_url: `https://api.github.com/repos/${REPO}/actions/artifacts/${id}/zip`,
    created_at: created,
    updated_at: created,
    expires_at: expires,
    workflow_run: {
      id: runId,
      repository_id: 123,
      head_repository_id: 123,
      head_branch: 'main',
      head_sha: SHA
    }
  };
}

function bundle() {
  return {
    schemaVersion: 1,
    expectedReleaseSha: SHA,
    verification: {
      run: {
        id: 101,
        name: 'verify',
        status: 'completed',
        conclusion: 'success'
      },
      metadata: artifact(1001, 101, 'verification-evidence'),
      evidence: createCiEvidence({
        now: new Date(created),
        env: {
          GITHUB_SHA: SHA,
          GITHUB_REPOSITORY: REPO,
          GITHUB_REF: 'refs/heads/main',
          GITHUB_EVENT_NAME: 'push',
          GITHUB_WORKFLOW: 'verify',
          GITHUB_RUN_ID: '101',
          GITHUB_RUN_ATTEMPT: '1',
          CI_EVIDENCE_SAST_COMMIT: SHA,
          // main 的 push run 不呼叫容器建置（ci-7），`needs.containers.result` 是 skipped。
          CI_EVIDENCE_CONTAINERS_RESULT: 'skipped',
          CI_EVIDENCE_E2E_OUTPUTS: JSON.stringify(
            Object.fromEntries(
              e2eJobs().map(({ name }) => [name, '{"tests":1,"allowed":0}'])
            )
          ),
          ...Object.fromEntries(
            REQUIRED_JOBS.map(([, key]) => [key, 'success'])
          )
        }
      })
    },
    containers: {
      run: {
        id: 202,
        name: 'Container source verification',
        status: 'completed',
        conclusion: 'success'
      },
      artifacts: targets.map((target, i) => ({
        metadata: artifact(2002 + i, 202, `container-source-${target}-${SHA}`),
        summary: {
          candidate: SHA,
          target,
          image_id: DIGEST,
          revision_label: SHA,
          node: 'v24.20.0',
          user: 'node',
          application_started: false,
          network: 'none',
          published: false
        }
      }))
    }
  };
}
const evaluate = (input) => evaluateCp08SourceEvidence(input, { nowUtc: NOW });

describe('CP-08 offline source evidence consistency, not authenticated acceptance', () => {
  it('accepts a consistent synthetic shape without claiming PASS or RC readiness', () => {
    const result = evaluate(bundle());
    expect(result).toMatchObject({
      verdict: 'CONSISTENT_SOURCE_INPUTS',
      issues: []
    });
    expect(result.limitations.length).toBeGreaterThan(0);
    expect(result).not.toHaveProperty('passed', true);
  });

  // 決策 (a)：main 的 push run 建置的就是同一個精確 SHA，和手動 dispatch 等價。
  it.each(['push', 'workflow_dispatch'])(
    'accepts an exact-main %s container run',
    (event) => {
      const input = bundle();
      Object.assign(input.containers.run, {
        event,
        head_sha: SHA,
        head_branch: 'main'
      });
      expect(evaluate(input)).toMatchObject({
        verdict: 'CONSISTENT_SOURCE_INPUTS',
        issues: []
      });
    }
  );

  it('keeps its container probe expectations aligned with the real workflow', () => {
    const workflow = readFileSync(
      '.github/workflows/verify-container-images.yml',
      'utf8'
    );
    expect(workflow).toContain('target: [api, worker, internal-test-outbox]');
    expect(workflow).toContain("'node': 'v24.20.0'");
    expect(workflow).toContain(
      'container-source-${{ matrix.target }}-${{ github.sha }}'
    );
  });

  it.each([
    [
      'invalid SHA',
      (b) => {
        b.expectedReleaseSha = 'fake';
      }
    ],
    [
      'PR merge tested SHA differs from PR head metadata',
      (b) => {
        b.verification.evidence.commit = OTHER;
        b.verification.evidence.sast.reportedCommit = OTHER;
        b.verification.evidence.ref = 'refs/pull/611/merge';
        b.verification.evidence.event = 'pull_request';
        b.verification.metadata.workflow_run.head_branch =
          'agent/audit-closeout-20261129';
      }
    ],
    [
      'missing candidate ref',
      (b) => {
        delete b.verification.evidence.ref;
      }
    ],
    [
      'wrong repo',
      (b) => {
        b.verification.evidence.repository = 'other/repo';
      }
    ],
    [
      'wrong run name',
      (b) => {
        b.verification.run.name = 'other';
      }
    ],
    [
      'run job failed',
      (b) => {
        b.verification.run.conclusion = 'failure';
      }
    ],
    [
      'bogus run attempt',
      (b) => {
        b.verification.evidence.run.attempt = 'unknown';
      }
    ],
    [
      'run ID mismatch',
      (b) => {
        b.verification.evidence.run.id = '505';
      }
    ],
    [
      'run URL mismatch',
      (b) => {
        b.verification.evidence.run.url = 'https://example.invalid';
      }
    ],
    [
      'wrong artifact name',
      (b) => {
        b.verification.metadata.name = 'other';
      }
    ],
    [
      'artifact run mismatch',
      (b) => {
        b.verification.metadata.workflow_run.id = 202;
      }
    ],
    [
      'missing artifact run provenance',
      (b) => {
        delete b.verification.metadata.workflow_run;
      }
    ],
    [
      'expired artifact',
      (b) => {
        b.verification.metadata.expired = true;
      }
    ],
    [
      'expired timestamp',
      (b) => {
        b.verification.metadata.expires_at = NOW;
      }
    ],
    [
      'future upload metadata',
      (b) => {
        b.verification.metadata.updated_at = '2026-11-30T14:00:00Z';
      }
    ],
    [
      'upload precedes creation',
      (b) => {
        b.verification.metadata.created_at = '2026-11-29T14:30:00Z';
      }
    ],
    [
      'container event is a pull_request',
      (b) => {
        b.containers.run.event = 'pull_request';
      }
    ],
    [
      'container push run is not on main',
      (b) => {
        b.containers.run.event = 'push';
        b.containers.run.head_branch = 'agent/synthetic';
      }
    ],
    [
      'container push run built another SHA',
      (b) => {
        b.containers.run.event = 'push';
        b.containers.run.head_sha = OTHER;
      }
    ],
    [
      'container run is the verify run',
      (b) => {
        b.containers.run.event = 'push';
        b.containers.run.id = 101;
      }
    ],
    [
      'verify attempt mismatches provided run metadata',
      (b) => {
        b.verification.run.run_attempt = 2;
      }
    ],
    [
      'future evidence generation',
      (b) => {
        b.verification.evidence.generatedAt = '2026-11-30T14:00:00Z';
      }
    ],
    [
      'evidence generated after upload',
      (b) => {
        b.verification.evidence.generatedAt = '2026-11-29T14:30:00Z';
      }
    ],
    [
      'wrong artifact digest',
      (b) => {
        b.verification.metadata.digest = 'not-digest';
      }
    ],
    [
      'wrong repository ID',
      (b) => {
        b.containers.artifacts[0].metadata.workflow_run.repository_id = 999;
      }
    ],
    [
      'required job missing',
      (b) => {
        b.verification.evidence.requiredJobs.pop();
      }
    ],
    [
      'required job duplicate',
      (b) => {
        b.verification.evidence.requiredJobs[0] =
          b.verification.evidence.requiredJobs[1];
      }
    ],
    [
      'required job flaky/failure',
      (b) => {
        b.verification.evidence.requiredJobs[0].result = 'failure';
      }
    ],
    [
      'SAST reports another commit',
      (b) => {
        b.verification.evidence.sast.reportedCommit = OTHER;
      }
    ],
    [
      'one container record missing',
      (b) => {
        b.containers.artifacts.pop();
      }
    ],
    [
      'duplicate container target',
      (b) => {
        b.containers.artifacts[0] = b.containers.artifacts[1];
      }
    ],
    [
      'wrong tested candidate',
      (b) => {
        b.containers.artifacts[0].summary.candidate = OTHER;
      }
    ],
    [
      'wrong container revision label',
      (b) => {
        b.containers.artifacts[0].summary.revision_label = OTHER;
      }
    ],
    [
      'wrong image digest',
      (b) => {
        b.containers.artifacts[0].summary.image_id = 'sha256:short';
      }
    ],
    [
      'wrong engine version',
      (b) => {
        b.containers.artifacts[0].summary.node = 'v20.0.0';
      }
    ],
    [
      'published container',
      (b) => {
        b.containers.artifacts[0].summary.published = true;
      }
    ],
    [
      'application starts',
      (b) => {
        b.containers.artifacts[1].summary.application_started = true;
      }
    ],
    [
      'bad network',
      (b) => {
        b.containers.artifacts[1].summary.network = 'host';
      }
    ],
    [
      'missing metadata',
      (b) => {
        delete b.containers.artifacts[1].metadata;
      }
    ],
    [
      'duplicate artifact ID',
      (b) => {
        b.containers.artifacts[1].metadata.id =
          b.containers.artifacts[0].metadata.id;
      }
    ]
  ])('rejects %s without claiming readiness', (_label, mutate) => {
    const input = bundle();
    mutate(input);
    expect(evaluate(input).verdict).toBe('NOT_READY');
  });

  it('returns NOT_READY for incomplete or malformed values rather than throwing', () => {
    expect(evaluate(null).verdict).toBe('NOT_READY');
    expect(
      evaluate({ ...bundle(), containers: { artifacts: [null] } }).verdict
    ).toBe('NOT_READY');
  });
});
