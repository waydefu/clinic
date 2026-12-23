import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { MAX_ALLOWED_PER_RUN } from './e2e-flaky-allowance.mjs';
import { e2eJobs, firestoreShards } from './e2e-groups.mjs';
import {
  createCiEvidence,
  renderCiEvidenceSummary,
  resolveCiEvidenceOutputDir,
  safeMarkdown
} from './generate-ci-evidence.mjs';

const CANDIDATE_COMMIT = '0123456789abcdef';

const e2eOutputs = (changes = {}) =>
  JSON.stringify({
    ...Object.fromEntries(
      e2eJobs().map(({ name }) => [name, '{"tests":2,"allowed":0}'])
    ),
    ...changes
  });

const allGreen = {
  CI_EVIDENCE_E2E_OUTPUTS: e2eOutputs(),
  CI_EVIDENCE_VERIFY_RESULT: 'success',
  CI_EVIDENCE_RULES_RESULT: 'success',
  CI_EVIDENCE_E2E_RESULT: 'success',
  CI_EVIDENCE_SUPPLY_CHAIN_RESULT: 'success',
  CI_EVIDENCE_SAST_RESULT: 'success',
  CI_EVIDENCE_GITLEAKS_RESULT: 'success',
  // push 的 run 不呼叫容器建置（main 由 Container source verification 自己的 push 觸發
  // 建置），`needs.containers.result` 因此是 skipped。
  CI_EVIDENCE_CONTAINERS_RESULT: 'skipped'
};

const runContext = {
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'waydefu/clinic',
  GITHUB_RUN_ID: '12345',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_SHA: CANDIDATE_COMMIT,
  GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'push',
  // 被呼叫的 SAST workflow 回報它掃的是哪一個 commit。綠燈的前提是它等於上面那個
  // 候選 commit。
  CI_EVIDENCE_SAST_COMMIT: CANDIDATE_COMMIT
};

const evidenceFor = (env) =>
  createCiEvidence({ env, now: new Date('2026-08-01T00:00:00.000Z') });

describe('required job evaluation', () => {
  it('concludes success only when every required job succeeded', () => {
    expect(evidenceFor({ ...runContext, ...allGreen }).conclusion).toBe(
      'success'
    );
  });

  it.each([
    'CI_EVIDENCE_VERIFY_RESULT',
    'CI_EVIDENCE_RULES_RESULT',
    'CI_EVIDENCE_E2E_RESULT',
    'CI_EVIDENCE_SUPPLY_CHAIN_RESULT',
    'CI_EVIDENCE_SAST_RESULT',
    'CI_EVIDENCE_GITLEAKS_RESULT'
  ])('concludes failure when %s failed', (variable) => {
    expect(
      evidenceFor({ ...runContext, ...allGreen, [variable]: 'failure' })
        .conclusion
    ).toBe('failure');
  });

  // 被跳過或沒回報的 job 是最危險的一種：它看起來不像失敗，但它沒有跑。
  it.each(['cancelled', 'skipped', ''])(
    'treats the non-success result %s as failure',
    (result) => {
      expect(
        evidenceFor({
          ...runContext,
          ...allGreen,
          CI_EVIDENCE_E2E_RESULT: result
        }).conclusion
      ).toBe('failure');
    }
  );

  // SAST 是 `SCM-R01` 新加的第五項，同一條規則對它一樣適用：被跳過的掃描不是通過。
  it.each(['cancelled', 'skipped', ''])(
    'treats the non-success SAST result %s as failure',
    (result) => {
      expect(
        evidenceFor({
          ...runContext,
          ...allGreen,
          CI_EVIDENCE_SAST_RESULT: result
        }).conclusion
      ).toBe('failure');
    }
  );

  it.each(['cancelled', 'skipped', ''])(
    'treats the non-success Gitleaks result %s as failure',
    (result) => {
      expect(
        evidenceFor({
          ...runContext,
          ...allGreen,
          CI_EVIDENCE_GITLEAKS_RESULT: result
        }).conclusion
      ).toBe('failure');
    }
  );

  it('records a job that reported nothing as missing rather than assuming it passed', () => {
    const evidence = evidenceFor(runContext);

    expect(evidence.conclusion).toBe('failure');
    expect(evidence.requiredJobs.map((job) => job.result)).toEqual([
      'missing',
      'missing',
      'missing',
      'missing',
      'missing',
      'missing'
    ]);
  });

  it('keeps all six required jobs in the evidence', () => {
    expect(
      evidenceFor({ ...runContext, ...allGreen }).requiredJobs.map(
        (job) => job.name
      )
    ).toEqual(['verify', 'rules', 'e2e', 'supply-chain', 'sast', 'gitleaks']);
  });

  it('records schemaVersion 3 after SCM-R03', () => {
    expect(evidenceFor({ ...runContext, ...allGreen }).schemaVersion).toBe(3);
  });
});

// 切片後，`needs.e2e.result` 仍是 success 卻少跑一片，是最像通過的失敗。
describe('E2E job results', () => {
  const withOutputs = (outputs) =>
    evidenceFor({
      ...runContext,
      ...allGreen,
      CI_EVIDENCE_E2E_OUTPUTS: outputs
    });

  it('records every job and the total number of tests', () => {
    const { conclusion, e2e } = withOutputs(e2eOutputs());
    expect(conclusion).toBe('success');
    expect(e2e.jobs.map(({ name }) => name)).toEqual(
      e2eJobs().map(({ name }) => name)
    );
    expect(e2e.totalTests).toBe(e2eJobs().length * 2);
  });

  it.each(e2eJobs().map(({ name }) => name))(
    'fails when %s reported nothing although e2e succeeded',
    (name) => {
      const evidence = withOutputs(e2eOutputs({ [name]: undefined }));
      expect(evidence.conclusion).toBe('failure');
      expect(evidence.e2e.missing).toEqual([name]);
      expect(renderCiEvidenceSummary(evidence)).toContain(
        `No result from \`e2e-${name}\``
      );
    }
  );

  it.each([
    '',
    'not json',
    '{"tests":0,"allowed":0}',
    '{"tests":"5","allowed":0}',
    '{"tests":5}',
    '{"tests":5,"allowed":-1}',
    'null'
  ])('does not count the malformed result %j as a run', (value) => {
    expect(withOutputs(e2eOutputs({ ui: value })).conclusion).toBe('failure');
  });

  it.each([undefined, '', '{}', 'null', '[]'])(
    'fails when the outputs as a whole are %j',
    (outputs) => {
      expect(withOutputs(outputs).conclusion).toBe('failure');
    }
  );

  // E2E-WEBKIT-GOTO-ALLOWANCE-2026-12-08：上限是一組 3 個，切片不能讓它變多。
  it('applies the goto-stall cap to a whole group, not to each shard', () => {
    const shards = e2eJobs().filter(
      ({ group, project }) => group === 'appointments' && project === 'webkit'
    );
    expect(shards.length).toBeGreaterThan(MAX_ALLOWED_PER_RUN);
    const one = '{"tests":2,"allowed":1}';
    const stalls = (count) =>
      withOutputs(
        e2eOutputs(
          Object.fromEntries(
            shards.slice(0, count).map(({ name }) => [name, one])
          )
        )
      );
    expect(stalls(MAX_ALLOWED_PER_RUN).conclusion).toBe('success');
    const over = stalls(MAX_ALLOWED_PER_RUN + 1);
    expect(over.conclusion).toBe('failure');
    expect(over.e2e.overCap).toEqual(['appointments']);
    expect(renderCiEvidenceSummary(over)).toContain(
      'the E2E results are incomplete or over the flaky allowance'
    );
  });

  it('receives the job results from the workflow', () => {
    const { jobs } = parse(
      readFileSync('.github/workflows/verify.yml', 'utf8')
    );
    expect(
      jobs.evidence.steps.find(({ env }) => env?.CI_EVIDENCE_E2E_RESULT).env
        .CI_EVIDENCE_E2E_OUTPUTS
    ).toBe('${{ toJSON(needs.e2e.outputs) }}');
    const run = jobs.e2e.steps.find(({ id }) => id === 'e2e');
    expect(run.env.E2E_JOB).toBe('${{ matrix.group }}');
    expect(run.run).toContain('--args "$E2E_JOB"');
    expect(Object.keys(jobs.e2e.outputs)).toEqual(
      jobs.e2e.strategy.matrix.group
    );
  });
});

// `rules` 沒有逐片回報，所以每一片「真的跑自己那一片」由這裡釘住：兩片都跑同一半
// 時，兩個 job 一樣會是綠燈。
it('runs each Firestore shard exactly once', () => {
  const { rules } = parse(
    readFileSync('.github/workflows/verify.yml', 'utf8')
  ).jobs;
  expect(rules.strategy.matrix).toEqual({ shard: firestoreShards() });
  const step = rules.steps.find(({ run }) => run?.includes('test:rules'));
  expect(step.env).toEqual({ SHARD: '${{ matrix.shard }}' });
  expect(step.run).toBe('pnpm test:rules "--shard=${SHARD/of//}"');
});

// `SCM-R01` 的整個重點：required evidence 消費的必須是**這一個 commit** 的 SAST
// 結果。job 回綠但指向別的 commit，證明的是別的東西。
describe('same-commit SAST binding', () => {
  it('records the commit the SAST evidence named and that it matches', () => {
    expect(evidenceFor({ ...runContext, ...allGreen }).sast).toEqual({
      reportedCommit: CANDIDATE_COMMIT,
      commitMatchesCandidate: true
    });
  });

  it('fails when the SAST evidence names a different commit', () => {
    const evidence = evidenceFor({
      ...runContext,
      ...allGreen,
      CI_EVIDENCE_SAST_COMMIT: 'fedcba9876543210'
    });

    expect(evidence.conclusion).toBe('failure');
    expect(evidence.sast.commitMatchesCandidate).toBe(false);
  });

  // 被跳過、或在寫出 output 之前就中斷時，呼叫端收到的是空字串。（失敗的掃描則仍會
  // 回報它掃的 commit——2026-08-18 的 SCM-R01 故意失敗驗收實測如此。）
  it('fails when the SAST workflow returned an empty commit output', () => {
    const evidence = evidenceFor({
      ...runContext,
      ...allGreen,
      CI_EVIDENCE_SAST_COMMIT: ''
    });

    expect(evidence.conclusion).toBe('failure');
    expect(evidence.sast).toEqual({
      reportedCommit: 'missing',
      commitMatchesCandidate: false
    });
  });

  it('fails when the SAST workflow returned no commit output at all', () => {
    const env = { ...runContext, ...allGreen };
    delete env.CI_EVIDENCE_SAST_COMMIT;
    const evidence = evidenceFor(env);

    expect(evidence.conclusion).toBe('failure');
    expect(evidence.sast).toEqual({
      reportedCommit: 'missing',
      commitMatchesCandidate: false
    });
  });

  // 兩邊都是 unknown 不是「相符」，那是兩邊都不知道自己在驗哪個 commit。
  it('does not treat two unknown commits as a match', () => {
    const env = { ...runContext, ...allGreen };
    delete env.GITHUB_SHA;
    env.CI_EVIDENCE_SAST_COMMIT = 'unknown';
    const evidence = evidenceFor(env);

    expect(evidence.commit).toBe('unknown');
    expect(evidence.conclusion).toBe('failure');
    expect(evidence.sast.commitMatchesCandidate).toBe(false);
  });
});

// ci-7：PR 上的容器建置進了合併閘門，push／手動 run 則交給獨立的 workflow。
describe('container source verification', () => {
  const pullRequest = {
    ...runContext,
    ...allGreen,
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_REF: 'refs/pull/1/merge'
  };

  it.each(['true', 'false'])(
    'accepts a successful PR container call whose scope reported %s',
    (required) => {
      const evidence = evidenceFor({
        ...pullRequest,
        CI_EVIDENCE_CONTAINERS_RESULT: 'success',
        CI_EVIDENCE_CONTAINERS_REQUIRED: required
      });
      expect(evidence.conclusion).toBe('success');
      expect(evidence.containers).toEqual({
        result: 'success',
        required,
        accepted: true
      });
    }
  );

  it.each([
    ['failure', 'true'],
    ['cancelled', 'true'],
    ['skipped', ''],
    ['success', ''],
    ['', ''],
    ['success', 'maybe']
  ])(
    'fails a PR whose container result is %j with scope %j',
    (result, required) => {
      expect(
        evidenceFor({
          ...pullRequest,
          CI_EVIDENCE_CONTAINERS_RESULT: result,
          CI_EVIDENCE_CONTAINERS_REQUIRED: required
        }).conclusion
      ).toBe('failure');
    }
  );

  it('treats an unknown event like a PR rather than waiving the container gate', () => {
    const env = { ...runContext, ...allGreen };
    delete env.GITHUB_EVENT_NAME;
    expect(evidenceFor(env).conclusion).toBe('failure');
  });

  // S2：手動觸發的 verify 也要建置，不能拿 dispatch 繞過容器閘門。
  it('fails a workflow_dispatch run that skipped the container build', () => {
    expect(
      evidenceFor({
        ...runContext,
        ...allGreen,
        GITHUB_EVENT_NAME: 'workflow_dispatch'
      }).conclusion
    ).toBe('failure');
    expect(
      evidenceFor({
        ...runContext,
        ...allGreen,
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        CI_EVIDENCE_CONTAINERS_RESULT: 'success',
        CI_EVIDENCE_CONTAINERS_REQUIRED: 'true'
      }).conclusion
    ).toBe('success');
    // 只有 PR 的 scope 能判「沒動到容器輸入」；dispatch 回報 false 代表沒建置。
    expect(
      evidenceFor({
        ...runContext,
        ...allGreen,
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        CI_EVIDENCE_CONTAINERS_RESULT: 'success',
        CI_EVIDENCE_CONTAINERS_REQUIRED: 'false'
      }).conclusion
    ).toBe('failure');
  });

  it('calls the container build from verify on every event except push', () => {
    const verify = parse(readFileSync('.github/workflows/verify.yml', 'utf8'));
    expect(verify.jobs.containers).toEqual({
      if: "${{ github.event_name != 'push' }}",
      uses: './.github/workflows/verify-container-images.yml'
    });
    expect(verify.jobs.evidence.needs).toContain('containers');
  });

  it.each(['push'])('accepts the skipped container call on %s', (event) => {
    expect(
      evidenceFor({ ...runContext, ...allGreen, GITHUB_EVENT_NAME: event })
        .conclusion
    ).toBe('success');
  });

  it.each(['failure', 'cancelled', ''])(
    'fails a %j container result on push',
    (result) => {
      expect(
        evidenceFor({
          ...runContext,
          ...allGreen,
          CI_EVIDENCE_CONTAINERS_RESULT: result
        }).conclusion
      ).toBe('failure');
    }
  );

  it('names the container gate when it alone rejects the run', () => {
    const summary = renderCiEvidenceSummary(evidenceFor(pullRequest));
    expect(summary).toContain('Conclusion: **failure**');
    expect(summary).toContain(
      '- Container source verification: `skipped` (scope: `missing`, not accepted)'
    );
    expect(summary).toContain(
      'Every required job reported success, but container source verification is not accepted for this event, so this run is not accepted.'
    );
  });

  // scope 判錯就是 fail-open：不改容器的判定只能放過與映像無關的路徑。
  it('keeps the PR scope pattern on every container input', () => {
    const workflow = readFileSync(
      '.github/workflows/verify-container-images.yml',
      'utf8'
    );
    expect(workflow).toContain(
      "git diff -z --no-renames --name-only HEAD^1 HEAD | tr '\\0' '\\n'"
    );
    const pattern = new RegExp(
      /grep -qE '([^']+)'/u.exec(workflow)?.[1] ?? '^$'
    );
    for (const path of [
      'containers/api.Dockerfile',
      '.dockerignore',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'tsconfig.base.json',
      'packages/domain/src/roles.ts',
      'apps/api/src/main.ts',
      'apps/worker/package.json',
      '.github/workflows/verify-container-images.yml'
    ])
      expect(pattern.test(path), path).toBe(true);
    for (const path of [
      'apps/web/index.html',
      'apps/web/package.json',
      'apps/api-docs/readme.md',
      'docs/README.md',
      'scripts/package.json'
    ])
      expect(pattern.test(path), path).toBe(false);
  });

  // S1：沒有 -z 時 git 會把含非 ASCII、`"`、`\` 的路徑加上引號與八進位跳脫
  // （core.quotePath），`^packages/` 比對不到就被判成 required=false。這裡用一個
  // 合成的 git 替身照那個規則輸出，直接執行 workflow 裡的 scope 腳本。
  const quoted = (path) =>
    /[^\x20-\x7e]|["\\]/u.test(path)
      ? `"${[...Buffer.from(path)]
          .map((byte) =>
            byte === 0x22
              ? '\\"'
              : byte === 0x5c
                ? '\\\\'
                : byte < 0x20 || byte > 0x7e
                  ? `\\${byte.toString(8).padStart(3, '0')}`
                  : String.fromCharCode(byte)
          )
          .join('')}"`
      : path;
  const runScope = (event, paths, { gitFails = false } = {}) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'scope-'));
    try {
      writeFileSync(
        join(dir, 'raw'),
        paths.map((path) => `${path}\0`).join('')
      );
      writeFileSync(join(dir, 'quoted'), `${paths.map(quoted).join('\n')}\n`);
      writeFileSync(
        join(dir, 'git'),
        gitFails
          ? '#!/bin/sh\nexit 128\n'
          : `#!/bin/sh\ncase " $* " in *" -z "*) cat '${dir}/raw' ;; *) cat '${dir}/quoted' ;; esac\n`
      );
      chmodSync(join(dir, 'git'), 0o755);
      const workflow = parse(
        readFileSync('.github/workflows/verify-container-images.yml', 'utf8')
      );
      const script = workflow.jobs.scope.steps.find(
        (step) => step.id === 'scope'
      ).run;
      const result = spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          GITHUB_EVENT_NAME: event,
          GITHUB_OUTPUT: join(dir, 'output')
        }
      });
      return {
        status: result.status,
        output:
          result.status === 0 ? readFileSync(join(dir, 'output'), 'utf8') : ''
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it.skipIf(process.platform === 'win32').each([
    ['a non-ASCII package path', 'packages/domain/src/預約.ts'],
    ['a package path containing a double quote', 'packages/domain/a"b.ts'],
    ['a worker path containing a backslash', 'apps/worker/a\\b.ts'],
    ['an ordinary API path', 'apps/api/src/main.ts']
  ])('builds images for %s', (_label, path) => {
    expect(runScope('pull_request', ['apps/web/x.ts', path])).toEqual({
      status: 0,
      output: 'required=true\n'
    });
  });

  it.skipIf(process.platform === 'win32')(
    'skips builds only when no container input changed, and fails closed',
    () => {
      expect(runScope('pull_request', ['apps/web/預約.html'])).toEqual({
        status: 0,
        output: 'required=false\n'
      });
      expect(runScope('workflow_dispatch', ['docs/a.md'])).toEqual({
        status: 0,
        output: 'required=true\n'
      });
      expect(
        runScope('pull_request', ['apps/api/a.ts'], { gitFails: true }).status
      ).not.toBe(0);
    }
  );

  // N1：main 的每個 SHA 都要有自己的 run，連續合併不能取消前一個 SHA 的建置。
  it('keeps one container run per main SHA instead of cancelling the previous merge', () => {
    const workflow = parse(
      readFileSync('.github/workflows/verify-container-images.yml', 'utf8')
    );
    expect(workflow.concurrency.group).toContain(
      'github.event.pull_request.number'
    );
    expect(workflow.concurrency.group).toContain('github.sha');
  });
});

describe('run identification', () => {
  it('binds the evidence to the commit and run that produced it', () => {
    const evidence = evidenceFor({ ...runContext, ...allGreen });

    expect(evidence.commit).toBe(CANDIDATE_COMMIT);
    expect(evidence.run.url).toBe(
      'https://github.com/waydefu/clinic/actions/runs/12345'
    );
  });

  it('reports no run URL rather than a fabricated one when the id is absent', () => {
    const evidence = evidenceFor({ ...allGreen });

    expect(evidence.run.url).toBeNull();
    expect(evidence.repository).toBe('unknown/unknown');
  });
});

describe('summary rendering', () => {
  it('states the conclusion and lists every job', () => {
    const summary = renderCiEvidenceSummary(
      evidenceFor({ ...runContext, ...allGreen })
    );

    expect(summary).toContain('Conclusion: **success**');
    expect(summary).toContain('| supply-chain | success |');
    expect(summary).toContain('| sast | success |');
    expect(summary).toContain('| gitleaks | success |');
    expect(summary).toContain(
      '- SAST evidence commit: `' +
        CANDIDATE_COMMIT +
        '` (matches this candidate commit)'
    );
    expect(summary).toContain(
      'All required verification jobs completed successfully, and the SAST evidence names this exact commit.'
    );
  });

  it('says plainly that something did not complete when it did not', () => {
    const summary = renderCiEvidenceSummary(
      evidenceFor({
        ...runContext,
        ...allGreen,
        CI_EVIDENCE_RULES_RESULT: 'failure'
      })
    );

    expect(summary).toContain('Conclusion: **failure**');
    expect(summary).toContain(
      'At least one required verification job did not complete successfully.'
    );
  });

  // 全綠但 commit 對不上，講成「有 job 沒跑完」會把讀者指向錯的地方。
  it('names the commit mismatch rather than blaming a job that passed', () => {
    const summary = renderCiEvidenceSummary(
      evidenceFor({
        ...runContext,
        ...allGreen,
        CI_EVIDENCE_SAST_COMMIT: 'fedcba9876543210'
      })
    );

    expect(summary).toContain('Conclusion: **failure**');
    expect(summary).toContain(
      '- SAST evidence commit: `fedcba9876543210` (does not match this candidate commit)'
    );
    expect(summary).toContain(
      'Every required job reported success, but the SAST evidence does not name this commit, so this run is not accepted.'
    );
  });

  it('says the run is unavailable instead of printing null', () => {
    expect(renderCiEvidenceSummary(evidenceFor(allGreen))).toContain(
      '- Run: unavailable'
    );
  });

  // 值會被填進 Markdown 表格，未逸出的 | 會把欄位撐開、讓摘要看起來是別的內容。
  it('escapes characters that would break the markdown table', () => {
    expect(safeMarkdown('a|b')).toBe('a\\|b');
    expect(safeMarkdown('a\nb')).toBe('a b');
  });
});

describe('CI evidence output directory containment', () => {
  const rootDir = resolve('/tmp/synthetic-workspace');
  const outsideDir = resolve('/tmp/outside-evidence');

  it('resolves a relative path inside the workspace root', () => {
    expect(resolveCiEvidenceOutputDir('output/evidence', rootDir)).toBe(
      join(rootDir, 'output', 'evidence')
    );
  });

  it.each(['', ' ', '.', '../escape', 'output/../../escape', outsideDir])(
    'rejects escaping or empty output path %j',
    (badPath) => {
      expect(() => resolveCiEvidenceOutputDir(badPath, rootDir)).toThrow();
    }
  );
});
