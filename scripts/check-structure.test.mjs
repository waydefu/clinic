import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  NODE_IMAGE_TAG,
  REJECTED_OLD_PATCH,
  reviewNodeEngine
} from './check-node-engine.mjs';
import {
  CAPTURE_CONFIG_COMMAND,
  CHECK_LINT_COMMAND,
  CHECK_TYPES_COMMAND,
  EXPECTED_CAPTURE_CONFIG_SCRIPT,
  RUNTIME_PERMISSION_MODE,
  findMissingPaths,
  readContainerDockerfiles,
  requiredPaths,
  reviewContainerPermissions,
  reviewVerifyOrdering
} from './check-structure.mjs';

function packageJson(overrides = {}) {
  return {
    scripts: {
      verify: [
        'node scripts/check-structure.mjs',
        CAPTURE_CONFIG_COMMAND,
        CHECK_TYPES_COMMAND,
        CHECK_LINT_COMMAND
      ].join(' && '),
      'check:types': 'corepack pnpm run build',
      'check:capture-config': EXPECTED_CAPTURE_CONFIG_SCRIPT,
      ...overrides
    }
  };
}

describe('required project files', () => {
  it('reports exactly the paths that are unreadable', () => {
    expect(
      findMissingPaths({
        paths: ['a', 'b', 'c'],
        isReadable: (candidate) => candidate !== 'b'
      })
    ).toEqual(['b']);
  });

  it('reports nothing when every path is readable', () => {
    expect(
      findMissingPaths({ paths: ['a', 'b'], isReadable: () => true })
    ).toEqual([]);
  });

  it('keeps the security reporting entrypoint', () => {
    expect(requiredPaths).toContain('SECURITY.md');
  });

  // 這份清單就是「刪掉某個把關檔案會被發現」的唯一保證，所以它自己不能悄悄變空。
  it('keeps every blocking gate script in the required list', () => {
    for (const gate of [
      'scripts/check-structure.mjs',
      'scripts/check-docs-links.mjs',
      'scripts/check-tracked-secrets.mjs',
      'scripts/check-audit-exceptions.mjs',
      'scripts/audit-dev-fixable.mjs',
      'scripts/check-governance.mjs',
      'scripts/generate-governance-state.mjs',
      'scripts/generate-agent-skills.mjs',
      'scripts/generate-sast-evidence.mjs',
      'scripts/review-artifact-attestation.mjs',
      'security/audit-exceptions.json',
      '.github/workflows/sast.yml',
      '.github/workflows/sast-scan.yml'
    ])
      expect(requiredPaths).toContain(gate);
  });

  // 測試被刪掉比腳本被刪掉更難察覺：gate 還在、還是綠燈，只是不再驗證任何事。
  it.each([
    'scripts/check-structure.test.mjs',
    'scripts/check-docs-links.test.mjs',
    'scripts/check-tracked-secrets.test.mjs',
    'scripts/check-audit-exceptions.test.mjs',
    'scripts/audit-dev-fixable.test.mjs',
    'scripts/check-governance.test.mjs',
    'scripts/generate-governance-state.test.mjs',
    'scripts/generate-agent-skills.test.mjs',
    'scripts/check-design-tokens.test.mjs',
    'scripts/check-performance-budget.test.mjs',
    'scripts/check-public-pages.test.mjs',
    'scripts/check-branch-protection.test.mjs',
    'scripts/generate-ci-evidence.test.mjs',
    'scripts/sync-domain-vendor.test.mjs',
    'scripts/check-gitleaks-config.test.mjs',
    'scripts/generate-sast-evidence.test.mjs',
    'scripts/generate-sbom.test.mjs',
    'scripts/review-artifact-attestation.test.mjs'
  ])('requires the gate test %s', (testFile) => {
    expect(requiredPaths).toContain(testFile);
  });

  it('has no duplicate entries', () => {
    expect(new Set(requiredPaths).size).toBe(requiredPaths.length);
  });
});

describe('clean-clone verify ordering', () => {
  it('accepts the current package.json shape', () => {
    expect(reviewVerifyOrdering(packageJson())).toEqual([]);
  });

  it.each([
    [CAPTURE_CONFIG_COMMAND, 'capture config'],
    [CHECK_TYPES_COMMAND, 'types'],
    [CHECK_LINT_COMMAND, 'lint']
  ])('blocks a verify script that drops %s', (command) => {
    const json = packageJson();
    json.scripts.verify = json.scripts.verify
      .split(' && ')
      .filter((part) => part !== command)
      .join(' && ');

    expect(reviewVerifyOrdering(json).join('\n')).toContain(
      `verify must include "${command}"`
    );
  });

  // 順序寫反時，CI 不會壞在 lint，而是壞在一連串看不出原因的型別錯誤。
  it('blocks type-aware lint running before the workspace build', () => {
    const json = packageJson();
    json.scripts.verify = [
      CAPTURE_CONFIG_COMMAND,
      CHECK_LINT_COMMAND,
      CHECK_TYPES_COMMAND
    ].join(' && ');

    expect(reviewVerifyOrdering(json)).toContain(
      'verify must build workspace types before running type-aware ESLint'
    );
  });

  it('blocks check:types that no longer builds the workspace', () => {
    expect(
      reviewVerifyOrdering(packageJson({ 'check:types': 'tsc --noEmit' }))
    ).toContain(
      'check:types must build the workspace packages that provide dist/*.d.ts'
    );
  });

  it('blocks a weakened capture-config type check', () => {
    expect(
      reviewVerifyOrdering(
        packageJson({ 'check:capture-config': 'tsc --noEmit' })
      )
    ).toContain(
      'check:capture-config must type-check the dedicated Playwright capture config'
    );
  });

  it('reports every problem at once rather than only the first', () => {
    expect(
      reviewVerifyOrdering({
        scripts: { verify: '', 'check:types': '', 'check:capture-config': '' }
      })
    ).toHaveLength(5);
  });

  it('treats a missing scripts block as a failure, not a pass', () => {
    expect(reviewVerifyOrdering({}).length).toBeGreaterThan(0);
  });
});

const scratch = (prefix) =>
  mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix));

// ci-6：映像清單取自目錄，不是手寫的兩個檔名；第三個映像降版也要被抓到。
describe('container Dockerfile inventory', () => {
  it('reads every shipped containers/*.Dockerfile', async () => {
    expect(Object.keys(await readContainerDockerfiles()).sort()).toEqual([
      'containers/api.Dockerfile',
      'containers/internal-test-outbox.Dockerfile',
      'containers/worker.Dockerfile'
    ]);
  });

  it('lets the Node floor check see a downgraded internal-test-outbox image', async () => {
    const dir = scratch('structure-dockerfiles-');
    try {
      writeFileSync(
        join(dir, 'api.Dockerfile'),
        `FROM node:${NODE_IMAGE_TAG}\n`
      );
      writeFileSync(
        join(dir, 'internal-test-outbox.Dockerfile'),
        `FROM node:${REJECTED_OLD_PATCH}-bookworm-slim\n`
      );
      writeFileSync(join(dir, 'internal-test.cloudbuild.yaml'), 'steps: []\n');
      const dockerfileTexts = await readContainerDockerfiles(dir);
      expect(Object.keys(dockerfileTexts).sort()).toEqual([
        `${dir}/api.Dockerfile`,
        `${dir}/internal-test-outbox.Dockerfile`
      ]);
      expect(
        reviewNodeEngine({
          enginesNode: '>=24.20.0 <25',
          workflowText: '          node-version: 24.20.0\n',
          dockerfileTexts
        })
      ).toEqual([
        `${dir}/internal-test-outbox.Dockerfile FROM node:${REJECTED_OLD_PATCH}-bookworm-slim must be node:${NODE_IMAGE_TAG}`
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// F-1201-01：build context 帶著送出者的檔案權限（umask 0077 → 0600），映像以
// `USER node` 執行時讀不到 root 擁有的 0600 package.json。
const build = [
  'FROM node:x AS build',
  'RUN corepack pnpm --filter @beauessence/api deploy --prod --legacy /runtime \\',
  ` && chmod -R ${RUNTIME_PERMISSION_MODE} /runtime`
].join('\n');
const runtime = ['FROM node:x', 'COPY --from=build /runtime/ ./', 'USER node'];
const dockerfile = (buildStage, runtimeStage) =>
  `${buildStage}\n\n${runtimeStage.join('\n')}\n`;

describe('container runtime file permissions', () => {
  it('normalises the runtime tree of every shipped image', async () => {
    expect(
      reviewContainerPermissions(await readContainerDockerfiles())
    ).toEqual([]);
  });

  it('accepts the normalised build-stage pattern', () => {
    expect(
      reviewContainerPermissions({ 'x.Dockerfile': dockerfile(build, runtime) })
    ).toEqual([]);
  });

  it.each([
    [
      'no normaliser',
      dockerfile(build.split('\n').slice(0, 2).join('\n'), runtime)
    ],
    [
      'normaliser before deploy',
      dockerfile(
        [
          'FROM node:x AS build',
          `RUN chmod -R ${RUNTIME_PERMISSION_MODE} /runtime`,
          'RUN corepack pnpm --filter @beauessence/api deploy --prod --legacy /runtime'
        ].join('\n'),
        runtime
      )
    ],
    [
      'context COPY into the runtime stage',
      dockerfile(build, [
        ...runtime.slice(0, 2),
        'COPY apps/api/config ./config',
        'USER node'
      ])
    ],
    [
      'runtime files owned by the runtime user',
      dockerfile(build, [
        'FROM node:x',
        'COPY --from=build --chown=node:node /runtime/ ./',
        'USER node'
      ])
    ],
    [
      'root runtime user',
      dockerfile(build, [...runtime.slice(0, 2), 'USER root'])
    ],
    ['no runtime user', dockerfile(build, runtime.slice(0, 2))],
    ['single stage', runtime.join('\n')]
  ])('rejects %s', (_label, text) => {
    expect(
      reviewContainerPermissions({ 'x.Dockerfile': text }).length
    ).toBeGreaterThan(0);
  });

  // 正規化指令本身：umask 0077 的樹（0600 檔、0700 目錄與執行檔）要變成其他人可讀、
  // 可進入、可執行但不可寫。
  it.skipIf(process.platform === 'win32')(
    'turns a umask 0077 tree into read-only-for-others modes',
    () => {
      const dir = scratch('structure-runtime-modes-');
      try {
        mkdirSync(join(dir, 'pkg'));
        writeFileSync(join(dir, 'pkg', 'package.json'), '{}\n');
        writeFileSync(join(dir, 'pkg', 'cli.js'), '\n');
        chmodSync(join(dir, 'pkg', 'package.json'), 0o600);
        chmodSync(join(dir, 'pkg', 'cli.js'), 0o700);
        chmodSync(join(dir, 'pkg'), 0o700);
        const result = spawnSync('chmod', ['-R', RUNTIME_PERMISSION_MODE, dir]);
        expect(result.status).toBe(0);
        const mode = (path) => statSync(join(dir, path)).mode & 0o777;
        expect(mode('pkg')).toBe(0o755);
        expect(mode('pkg/package.json')).toBe(0o644);
        expect(mode('pkg/cli.js')).toBe(0o755);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});
