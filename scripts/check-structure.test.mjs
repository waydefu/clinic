import { spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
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
  reviewContainerInventory,
  reviewContainerPermissions,
  reviewVerifyCommands,
  reviewVerifyOrdering,
  VERIFY_COMMANDS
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

describe('verify command list', () => {
  const withVerify = (commands) => ({
    scripts: { verify: commands.join(' && ') }
  });

  it('accepts the committed package.json', () => {
    expect(
      reviewVerifyCommands(JSON.parse(readFileSync('package.json', 'utf8')))
    ).toEqual([]);
  });

  it.each(VERIFY_COMMANDS)(
    'blocks a verify script that drops %s',
    (dropped) => {
      const errors = reviewVerifyCommands(
        withVerify(VERIFY_COMMANDS.filter((command) => command !== dropped))
      );
      expect(errors.join('\n')).toContain(`verify no longer runs "${dropped}"`);
    }
  );

  it('blocks a reordered, softened or unlisted command', () => {
    expect(
      reviewVerifyCommands(withVerify([...VERIFY_COMMANDS].reverse()))
    ).toHaveLength(1);
    expect(
      reviewVerifyCommands({
        scripts: { verify: `${VERIFY_COMMANDS.join(' && ')} || true` }
      }).length
    ).toBeGreaterThan(0);
    expect(
      reviewVerifyCommands(withVerify([...VERIFY_COMMANDS, 'echo extra'])).join(
        '\n'
      )
    ).toContain('verify runs "echo extra"');
    expect(reviewVerifyCommands({})).not.toEqual([]);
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

  // Dockerfile 指令不分大小寫；正規化後面接續行（`\`）也照樣成立。
  it('accepts lowercase instructions and a continued normaliser line', () => {
    expect(
      reviewContainerPermissions({
        'x.Dockerfile': [
          'from node:x as build',
          'run corepack pnpm --filter @beauessence/api deploy --prod --legacy /runtime \\',
          ` && chmod -R ${RUNTIME_PERMISSION_MODE} /runtime \\`,
          ' && true',
          '',
          'from node:x',
          'copy --from=build /runtime/ ./',
          'user node',
          ''
        ].join('\n')
      })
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
    ['single stage', runtime.join('\n')],
    // S3：註解掉的指令、只正規化子目錄、小寫指令都不能騙過字串檢查。
    [
      'a commented-out normaliser',
      dockerfile(
        [
          'FROM node:x AS build',
          'RUN corepack pnpm --filter @beauessence/api deploy --prod --legacy /runtime',
          `# RUN chmod -R ${RUNTIME_PERMISSION_MODE} /runtime`
        ].join('\n'),
        runtime
      )
    ],
    [
      'a normaliser limited to a subdirectory',
      dockerfile(build.replace(/\/runtime$/, '/runtime/dist'), runtime)
    ],
    [
      'a lowercase context copy',
      dockerfile(build, [
        ...runtime.slice(0, 2),
        'copy apps/api/config ./config',
        'USER node'
      ])
    ],
    [
      'a lowercase root user after USER node',
      dockerfile(build, [...runtime, 'user root'])
    ]
  ])('rejects %s', (_label, text) => {
    expect(
      reviewContainerPermissions({ 'x.Dockerfile': text }).length
    ).toBeGreaterThan(0);
  });

  it.each([
    [
      'deploy with a line continuation after a chmod',
      [
        'FROM node:x AS build',
        `RUN chmod -R ${RUNTIME_PERMISSION_MODE} /runtime`,
        'RUN corepack pnpm --filter x deploy\\',
        ' --prod /runtime'
      ].join('\n')
    ],
    [
      'deploy at end of line after a chmod',
      [
        'FROM node:x AS build',
        `RUN chmod -R ${RUNTIME_PERMISSION_MODE} /runtime`,
        'RUN corepack pnpm --filter x deploy'
      ].join('\n')
    ],
    [
      'chmod before deploy on one line',
      [
        'FROM node:x AS build',
        `RUN chmod -R ${RUNTIME_PERMISSION_MODE} /runtime \\`,
        ' && pnpm deploy --prod /runtime'
      ].join('\n')
    ],
    [
      'no deploy step at all',
      [
        'FROM node:x AS build',
        `RUN chmod -R ${RUNTIME_PERMISSION_MODE} /runtime`
      ].join('\n')
    ]
  ])('rejects %s', (_label, buildStage) => {
    const errors = reviewContainerPermissions({
      'x.Dockerfile': dockerfile(buildStage, runtime)
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join('\n')).toContain('deploy');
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

// S3：F-1201-01 唯一能實際執行的證據在 CI——先把 checkout 收緊成 umask 0077 的權限再
// 建置，然後以映像預設的 node 使用者走遍 /app。
const containerWorkflow = () =>
  parse(readFileSync('.github/workflows/verify-container-images.yml', 'utf8'));
const probeScript = () => {
  const run =
    containerWorkflow().jobs.images.steps.find((step) =>
      step.run?.includes("<<'JS'")
    )?.run ?? '';
  return /<<'JS'\n([\s\S]*?)\nJS\n/u.exec(run)?.[1] ?? '';
};
const runProbe = (root) =>
  spawnSync(process.execPath, ['-', root], {
    input: probeScript(),
    encoding: 'utf8'
  });

describe('container runtime permission probe in CI', () => {
  it('builds from a go-rwx checkout and probes as the image user', () => {
    const steps = containerWorkflow().jobs.images.steps;
    const index = (predicate) => steps.findIndex(predicate);
    const checkout = index((step) =>
      step.uses?.startsWith('actions/checkout@')
    );
    const tighten = index((step) =>
      /^chmod -R go-rwx \.$/m.test(step.run ?? '')
    );
    const build = index((step) => step.run?.includes('docker build'));
    const probe = index((step) => step.run?.includes("<<'JS'"));
    expect(checkout).toBeGreaterThanOrEqual(0);
    expect(tighten).toBeGreaterThan(checkout);
    expect(build).toBeGreaterThan(tighten);
    expect(probe).toBeGreaterThan(build);
    const probeRun = steps[probe].run;
    expect(probeRun).toContain(
      'docker run --rm -i --network none --entrypoint node "clinic-${TARGET}:ci" - /app'
    );
    expect(probeRun).not.toMatch(/--user|-u\s/u);
  });

  it('fails closed when the tree cannot be walked', () => {
    const result = runProbe(join(tmpdir(), 'structure-probe-missing-tree'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ENOENT');
  });

  it('rejects an entry the probing user can write', () => {
    const dir = scratch('structure-probe-writable-');
    try {
      writeFileSync(join(dir, 'package.json'), '{}\n');
      chmodSync(join(dir, 'package.json'), 0o644);
      const result = runProbe(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${join(dir, 'package.json')}: writable`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // root（含 PRoot 的假 root）不受權限位元限制，這一段只在非 root 的環境（CI runner）
  // 才有意義；偵測到不受限制就跳過，不假裝通過。
  it.skipIf(process.platform === 'win32')(
    'accepts a read-only tree and rejects unreadable entries',
    (context) => {
      const dir = scratch('structure-probe-modes-');
      const chmodAll = (mode) => {
        for (const path of ['pkg/package.json', 'pkg/secret.json', 'pkg', '.'])
          chmodSync(join(dir, path), mode);
      };
      try {
        mkdirSync(join(dir, 'pkg'));
        writeFileSync(join(dir, 'pkg', 'package.json'), '{}\n');
        writeFileSync(join(dir, 'pkg', 'secret.json'), '{}\n');
        chmodSync(join(dir, 'pkg', 'secret.json'), 0o444);
        let enforced = true;
        try {
          accessSync(join(dir, 'pkg', 'secret.json'), constants.W_OK);
          enforced = false;
        } catch {
          /* permission bits are enforced for this user */
        }
        if (!enforced) context.skip();
        chmodSync(join(dir, 'pkg', 'package.json'), 0o444);
        chmodSync(join(dir, 'pkg'), 0o555);
        chmodSync(dir, 0o555);
        expect(runProbe(dir).status).toBe(0);
        chmodSync(dir, 0o755);
        chmodSync(join(dir, 'pkg'), 0o755);
        chmodSync(join(dir, 'pkg', 'secret.json'), 0o000);
        chmodSync(join(dir, 'pkg'), 0o555);
        chmodSync(dir, 0o555);
        const unreadable = runProbe(dir);
        expect(unreadable.status).toBe(1);
        expect(unreadable.stderr).toContain('secret.json: not readable');
      } finally {
        chmodAll(0o755);
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});

// N2：matrix 必須正好建置 containers/ 下的每個映像；容器建置檔的命名不合
// `<target>.Dockerfile` 時報錯，不靜默略過。
describe('container image inventory', () => {
  const matrix = (targets) => `      matrix:\n        target: [${targets}]\n`;

  it('builds exactly the shipped Dockerfiles in the container workflow matrix', async () => {
    expect(
      reviewContainerInventory({
        fileNames: await readdir('containers'),
        workflowText: readFileSync(
          '.github/workflows/verify-container-images.yml',
          'utf8'
        )
      })
    ).toEqual([]);
  });

  it('ignores the Cloud Build configs next to the Dockerfiles', () => {
    expect(
      reviewContainerInventory({
        fileNames: ['api.Dockerfile', 'internal-test.cloudbuild.yaml'],
        workflowText: matrix('api')
      })
    ).toEqual([]);
  });

  it.each([
    [
      'a Dockerfile missing from the matrix',
      ['api.Dockerfile', 'cron.Dockerfile'],
      matrix('api')
    ],
    [
      'a matrix target without a Dockerfile',
      ['api.Dockerfile'],
      matrix('api, cron')
    ],
    [
      'a lowercase .dockerfile',
      ['api.Dockerfile', 'cron.dockerfile'],
      matrix('api')
    ],
    ['a Containerfile', ['api.Dockerfile', 'Containerfile'], matrix('api')],
    ['a bare Dockerfile', ['api.Dockerfile', 'Dockerfile'], matrix('api')],
    ['a workflow without a target matrix', ['api.Dockerfile'], 'jobs: {}\n']
  ])('rejects %s', (_label, fileNames, workflowText) => {
    expect(
      reviewContainerInventory({ fileNames, workflowText }).length
    ).toBeGreaterThan(0);
  });
});
