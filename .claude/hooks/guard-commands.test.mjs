import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { classify, pidWithCwdInside } from './guard-commands.mjs';

const hookPath = fileURLToPath(
  new URL('./guard-commands.mjs', import.meta.url)
);

// A guard that misfires on ordinary work gets switched off, and a guard that
// misses the command it exists for is worse than none. Both directions are
// asserted here, and this file runs inside `test:unit` like every other
// blocking check in this repository.

const denied = (command) => {
  const verdict = classify(command);
  expect(verdict, `expected a verdict for: ${command}`).not.toBeNull();
  return verdict.decision;
};

describe('commands that no session may decide', () => {
  it.each([
    'terraform apply',
    'terraform -chdir=infra/terraform apply -auto-approve',
    'terraform destroy',
    'firebase deploy --only hosting',
    'firebase firestore:delete --all-collections',
    'gh repo edit waydefu/clinic --visibility public',
    'gh repo create clinic --public',
    'git push origin main',
    'git push --force origin agent/topic',
    'git push -f origin agent/topic',
    'git filter-repo --path secrets',
    'pnpm publish'
  ])('denies %s', (command) => {
    expect(denied(command)).toBe('deny');
  });

  it('still denies when hidden behind a separator or a wrapper', () => {
    expect(denied('pnpm run check:docs && terraform apply')).toBe('deny');
    expect(denied('sudo terraform destroy')).toBe('deny');
    expect(denied('TF_LOG=debug terraform apply')).toBe('deny');
    expect(denied('env -i terraform apply')).toBe('deny');
    expect(denied('env -u HOME -C /x git push --force')).toBe('deny');
    expect(denied('env -S "git push origin main"')).toBe('deny');
    expect(denied("env -iS'git push --force'")).toBe('deny');
    expect(denied('env --split-string="git push origin main"')).toBe('deny');
    expect(denied('env --split-string "terraform apply"')).toBe('deny');
  });

  it('allows the lease-checked force push, which is the safe form', () => {
    expect(
      classify('git push --force-with-lease origin agent/topic')
    ).toBeNull();
  });
});

const dirty = { isClean: () => false };
const clean = { isClean: () => true };
const REPO = '/root/projects/clinic';
const fsEnv = (extra = {}) => ({
  cwd: `${REPO}/.claude/worktrees/me`,
  repoRoot: () => REPO,
  ...extra
});

describe('commands that destroy work someone else may own are denied with an alternative', () => {
  it.each([
    ['git clean -fd', 'rm <'],
    ['git stash', 'WIP commit'],
    ['git stash pop', 'WIP commit'],
    ['git branch -D agent/topic', 'git branch -d'],
    ['git branch -d -f agent/topic', 'git branch -d'],
    ['git branch --delete --force agent/topic', 'git branch -d'],
    ['git config --global user.email a@b.c', 'git -c'],
    ['Remove-Item -Recurse -Force dist', 'rm'],
    ['npm install', 'pnpm install --frozen-lockfile'],
    ['npm i left-pad', 'pnpm install --frozen-lockfile'],
    ['npm ci', 'pnpm install --frozen-lockfile'],
    ['gh api -X PATCH repos/o/r', 'owner']
  ])('denies %s', (command, hint) => {
    const verdict = classify(command, clean);
    expect(verdict.decision).toBe('deny');
    expect(verdict.reason).toContain(hint);
  });

  it('lets pnpm install through to the normal flow', () => {
    expect(classify('corepack pnpm install --frozen-lockfile')).toBeNull();
    expect(classify('pnpm install')).toBeNull();
  });
});

describe('reset --hard and restore of everything depend on the tracked tree', () => {
  it.each([
    'git reset --hard',
    'git reset --hard HEAD',
    'git reset "--hard"',
    'git checkout -- .',
    'git restore .',
    'git restore --worktree .',
    'git restore --staged --worktree .',
    'git restore -SW .'
  ])('%s: allowed when clean, denied when dirty or unknown', (command) => {
    expect(classify(command, clean)).toBeNull();
    expect(classify(command, dirty).decision).toBe('deny');
    expect(classify(command, dirty).reason).toContain('git restore');
    expect(classify(command).decision).toBe('deny');
    expect(
      classify(command, {
        isClean: () => {
          throw new Error('git failed');
        }
      }).decision
    ).toBe('deny');
  });

  it.each([
    'git reset --hard HEAD~3',
    'git reset --hard HEAD~1',
    'git reset --hard origin/main'
  ])('%s: denied even when clean, because it moves the branch', (command) => {
    const verdict = classify(command, clean);
    expect(verdict.decision).toBe('deny');
    expect(verdict.reason).toContain('git switch -c');
  });

  it.each([
    `git -C ${REPO} reset --hard`,
    `cd ${REPO} && git reset --hard`,
    `pushd ${REPO} && git reset --hard`,
    `git --work-tree=${REPO} checkout -- .`,
    `GIT_WORK_TREE=${REPO} git checkout -- .`,
    `GIT_DIR=${REPO}/.git git reset --hard`,
    `git --git-dir=${REPO}/.git restore .`,
    `git -c core.worktree=${REPO} reset --hard`
  ])(
    '%s: denied even when clean, because another tree may be acted on',
    (command) => {
      const verdict = classify(command, clean);
      expect(verdict.decision).toBe('deny');
      expect(verdict.reason).toContain('git restore <path>');
      expect(verdict.reason).toContain('target tree');
    }
  );

  it.each([
    'git checkout HEAD~5 -- .',
    'git checkout HEAD~5 .',
    'git restore --source=HEAD~5 .',
    'git restore --source=HEAD~5 --staged --worktree .',
    'git restore -sHEAD~1 .',
    'git restore -Ws HEAD~1 .',
    'git restore --sou HEAD~1 .'
  ])(
    '%s: denied even when clean, because it restores from a revision',
    (command) => {
      const verdict = classify(command, clean);
      expect(verdict.decision).toBe('deny');
      expect(verdict.reason).toContain('git switch -c');
    }
  );

  it('lets git restore --staged through, since it only unstages', () => {
    expect(
      classify('git restore --staged --source=HEAD~1 .', dirty)
    ).toBeNull();
    expect(classify('git restore --staged .', dirty)).toBeNull();
    expect(classify('git restore -S .', dirty)).toBeNull();
    expect(classify('git restore --staged --wor .', dirty).decision).toBe(
      'deny'
    );
  });

  it('does not ask the tree state for other commands', () => {
    const env = {
      isClean: () => {
        throw new Error('should not be called');
      }
    };
    expect(classify('git checkout agent/topic', env)).toBeNull();
  });
});

describe('rm -rf is limited to temp files and build output', () => {
  const rm = (command, extra) => classify(command, fsEnv(extra));
  it.each([
    'rm -rf /tmp/claude-0/x',
    'rm -rf /tmp/claude-0/a/b',
    `rm -rf ${REPO}/apps/web/node_modules`,
    `rm -rf ${REPO}/.claude/worktrees/me/apps/web/dist`,
    'rm -rf node_modules',
    'rm -rf apps/web/node_modules packages/domain/dist',
    'rm -fr -- /tmp/claude-0/x'
  ])('allows %s', (command) => {
    expect(rm(command)).toBeNull();
  });

  it.each([
    'rm -rf /tmp/claude-0',
    'rm -rf /tmp/claude-0/',
    'rm -rf /tmp/claude-0/../etc',
    'rm -rf $D',
    'rm -rf /tmp/claude-0/*',
    'rm -rf ~/x/node_modules',
    `rm -rf ${REPO}`,
    `rm -rf ${REPO}/.git/x`,
    `rm -rf ${REPO}/node_modules/../src`,
    `rm -rf ${REPO}/.git/node_modules`,
    'rm -rf /root/.cache/ms-playwright',
    'rm -rf src',
    'rm -rf src node_modules',
    'rm -rf',
    `rm -rf ${REPO}/.claude/worktrees/other`
  ])('denies %s', (command) => {
    expect(rm(command).decision).toBe('deny');
  });

  it('denies a relative path when the base may have changed', () => {
    expect(rm('cd /somewhere && rm -rf node_modules').reason).toContain(
      'absolute'
    );
    expect(rm('cd /x; rm -rf node_modules').decision).toBe('deny');
    expect(rm('cd /somewhere && rm -rf /tmp/claude-0/x')).toBeNull();
    for (const command of [
      'pushd /root && rm -rf .cache',
      'pushd /some/other && rm -rf node_modules',
      'popd; rm -rf node_modules',
      'env -C /x rm -rf node_modules',
      'env --chdir=/x rm -rf node_modules'
    ])
      expect(rm(command).reason).toContain('absolute');
  });

  it('denies when the repository root or cwd is unknown or a probe fails', () => {
    expect(classify('rm -rf apps/web/node_modules').decision).toBe('deny');
    expect(
      rm('rm -rf apps/web/node_modules', {
        repoRoot: () => {
          throw new Error('no git');
        }
      }).decision
    ).toBe('deny');
    expect(
      rm('rm -rf /tmp/claude-0/x', {
        realpath: () => {
          throw new Error('eacces');
        }
      }).decision
    ).toBe('deny');
  });

  it('judges the symlink-resolved path as well', () => {
    expect(
      rm('rm -rf /tmp/claude-0/link/x', { realpath: () => '/etc/x' }).decision
    ).toBe('deny');
  });

  it('does not consult the repository for /tmp/claude-0 paths', () => {
    expect(
      classify('rm -rf /tmp/claude-0/x', {
        repoRoot: () => {
          throw new Error('not needed');
        }
      })
    ).toBeNull();
  });

  it('leaves non-recursive rm alone', () => {
    expect(classify('rm tmp/scratch.txt')).toBeNull();
  });
});

describe('git worktree remove needs a listed, idle worktree', () => {
  const WT = `${REPO}/.claude/worktrees/other`;
  const env = (extra = {}) =>
    fsEnv({
      worktrees: () => [REPO, WT],
      worktreeInUse: () => null,
      ...extra
    });
  const wt = (command, extra) => classify(command, env(extra));

  it('allows the scratch exemption and a listed idle worktree', () => {
    expect(classify('git worktree remove /tmp/claude-0/wt1')).toBeNull();
    expect(wt(`git worktree remove ${WT}`)).toBeNull();
    expect(
      wt('git worktree remove other', { cwd: `${REPO}/.claude/worktrees` })
    ).toBeNull();
  });

  it.each([
    ['git worktree remove --force /tmp/claude-0/wt1', '--force'],
    [`git worktree remove -f ${WT}`, '--force'],
    [`git worktree remove --force ${WT}`, '--force'],
    [`git worktree remove --forc ${WT}`, '--force'],
    [`git worktree remove --fo ${WT}`, '--force'],
    [`git worktree remove ${WT} -f`, '--force'],
    [`git worktree remove -- ${WT}`, '--force'],
    ['git worktree remove /tmp/claude-0/../x', '..'],
    [`cd ${REPO} && git worktree remove .claude/worktrees/other`, 'absolute'],
    [`git -C ${REPO} worktree remove .claude/worktrees/other`, 'absolute'],
    [
      `git worktree remove ${REPO}/.claude/worktrees/ghost`,
      'not in git worktree list'
    ],
    ['git worktree remove $WT', 'literal'],
    [`git worktree remove ${WT} ${REPO}`, 'exactly one path'],
    ['git worktree remove', 'exactly one path']
  ])('denies %s', (command, hint) => {
    const verdict = wt(command);
    expect(verdict.decision).toBe('deny');
    expect(verdict.reason).toContain(hint);
  });

  it('denies when a process is using it, naming the pid', () => {
    const verdict = wt(`git worktree remove ${WT}`, {
      worktreeInUse: () => 4242
    });
    expect(verdict.decision).toBe('deny');
    expect(verdict.reason).toContain('4242');
  });

  it('fails closed when the list or the process scan cannot be read', () => {
    const boom = () => {
      throw new Error('boom');
    };
    expect(wt(`git worktree remove ${WT}`, { worktrees: boom }).decision).toBe(
      'deny'
    );
    expect(
      wt(`git worktree remove ${WT}`, { worktreeInUse: boom }).decision
    ).toBe('deny');
    expect(classify(`git worktree remove ${WT}`).decision).toBe('deny');
  });
});

describe('the branch-aware rules, which catch the forms that never say "main"', () => {
  const onMain = () => 'main';
  const onAgentBranch = () => 'agent/topic';

  it('denies a bare push while HEAD is on main', () => {
    expect(classify('git push', onMain).decision).toBe('deny');
    expect(
      classify('git push --set-upstream origin HEAD', onMain).decision
    ).toBe('deny');
  });

  it('denies committing while HEAD is on main and says how to branch', () => {
    const verdict = classify('git commit -m "fix"', onMain);
    expect(verdict.decision).toBe('deny');
    expect(verdict.reason).toContain('git switch -c agent/');
  });

  it('leaves both alone on an agent branch', () => {
    expect(classify('git push', onAgentBranch)).toBeNull();
    expect(classify('git commit -m "fix"', onAgentBranch)).toBeNull();
  });

  it('does not consult the branch for commands that do not need it', () => {
    let calls = 0;
    const counting = () => {
      calls += 1;
      return 'main';
    };
    expect(classify('corepack pnpm run check:docs', counting)).toBeNull();
    expect(calls).toBe(0);
  });

  it('still works when the branch cannot be determined', () => {
    expect(classify('git push', () => null)).toBeNull();
  });
});

describe('ordinary work is not obstructed', () => {
  it.each([
    'git status --short',
    'git log --oneline -5',
    'git diff main...HEAD',
    'git add -A',
    'git commit -m "Record the harness"',
    'git push origin agent/clinic-homepage-seo',
    'git checkout -b agent/topic',
    'git checkout agent/topic',
    'git switch main',
    'git worktree list',
    // git itself refuses these when work would be lost, so they are not blocked
    'git branch -d agent/topic',
    'git worktree prune',
    'git worktree remove /tmp/claude-0/wt1',
    'corepack pnpm install --frozen-lockfile',
    'git stash list',
    'git stash show -p',
    'corepack pnpm run check:docs',
    'corepack pnpm verify',
    'corepack pnpm run test:rules',
    'node scripts/e2e-groups.mjs --files ui',
    'firebase emulators:start --only firestore',
    'gh pr view 14',
    'rm tmp/scratch.txt',
    'terraform plan',
    'terraform fmt -check'
  ])('lets %s through', (command) => {
    expect(classify(command)).toBeNull();
  });

  it('returns nothing for an empty or absent command', () => {
    expect(classify('')).toBeNull();
    expect(classify(undefined)).toBeNull();
  });
});

describe('gcloud mutation guard (B-18)', () => {
  it.each([
    'gcloud run deploy cal-pilot-api --project synthetic-proj --region asia-east1',
    'gcloud run services update-traffic cal-pilot-api --to-revisions r1=100',
    'gcloud projects add-iam-policy-binding synthetic-proj --member user:a --role roles/viewer',
    'gcloud run services set-iam-policy cal-pilot-api policy.json',
    'gcloud secrets versions add c1-secret --project synthetic-proj --data-file=-',
    'gcloud scheduler jobs pause cal-pilot-five-minute-sync',
    'gcloud scheduler jobs resume cal-pilot-five-minute-sync',
    'gcloud builds submit . --project synthetic-proj',
    'gcloud services enable run.googleapis.com --project synthetic-proj',
    'gcloud auth activate-service-account --key-file key.json',
    'sudo gcloud firestore export gs://synthetic-bucket'
  ])('denies mutating gcloud command %s', (command) => {
    expect(denied(command)).toBe('deny');
  });

  it.each([
    'gcloud version',
    'gcloud auth list --filter=status:ACTIVE',
    'gcloud config get-value project',
    'gcloud projects describe synthetic-proj',
    'gcloud services list --project synthetic-proj --enabled',
    'gcloud run services list --project synthetic-proj --region asia-east1',
    'gcloud run services describe cal-pilot-api --project synthetic-proj',
    'gcloud run services get-iam-policy cal-pilot-api --project synthetic-proj',
    'gcloud secrets versions list c1-secret --project synthetic-proj --filter state=ENABLED',
    'gcloud logging read "resource.type=cloud_run_revision" --limit 5'
  ])('lets read-only gcloud command %s through', (command) => {
    expect(classify(command)).toBeNull();
  });

  it('aligns visibility and branch-push reasons with GC-001 and D-013', () => {
    const vis = classify('gh repo edit waydefu/clinic --visibility public');
    expect(vis?.reason).not.toContain('must never become public');
    expect(vis?.reason).toContain('GC-001');
    expect(vis?.reason).toContain('UNVERIFIED');

    const pushMain = classify('git push origin main');
    const pushHead = classify('git push', () => 'main');
    for (const verdict of [pushMain, pushHead]) {
      expect(verdict?.reason).not.toContain('keeps the administrator bypass');
      expect(verdict?.reason).toContain('D-013');
      expect(verdict?.reason).toContain('enforce_admins=true');
      expect(verdict?.reason).toContain('UNVERIFIED');
    }
  });
});

describe('quoting and escapes do not change the verdict', () => {
  it.each([
    ['git push origin "main"', 'deny'],
    ["git push origin 'main' -u", 'deny'],
    ["'git' push --force", 'deny'],
    ['\\git push --force', 'deny'],
    ['git reset "--hard"', 'deny']
  ])('%s -> %s', (command, decision) => {
    expect(classify(command, dirty).decision).toBe(decision);
  });

  it.each([
    'git commit -m "firebase deploy docs"',
    "git commit -m 'terraform apply notes'",
    'git commit -m "Document git push --force rules"',
    'TF_LOG="debug trace" terraform plan'
  ])('still lets %s through', (command) => {
    expect(classify(command)).toBeNull();
  });

  it('removes a quoted leading assignment whole', () => {
    expect(denied('TF_LOG="debug trace" terraform apply')).toBe('deny');
  });
});

describe('the guard never asks (owner decision 2026-12-08)', () => {
  const representative = [
    'git reset --hard HEAD~1',
    'git clean -fd',
    'git checkout -- .',
    'git restore .',
    'git stash',
    'git branch -D agent/topic',
    'git worktree remove .claude/worktrees/other',
    'git worktree remove /root/projects/clinic/.claude/worktrees/other',
    'git config --global user.email a@b.c',
    'rm -rf node_modules',
    'rm -rf src',
    'Remove-Item -Recurse -Force dist',
    'gh api -X PATCH repos/o/r',
    'gh api -X PUT repos/o/r/actions/secrets/X',
    'git commit -m "fix"',
    'npm install',
    'pnpm install',
    'git stash; terraform apply',
    'git push origin main',
    ''
  ];
  const envs = [
    undefined,
    () => 'main',
    {
      branchOf: () => 'main',
      isClean: () => true,
      cwd: '/root/projects/clinic',
      repoRoot: () => '/root/projects/clinic',
      worktrees: () => ['/root/projects/clinic/.claude/worktrees/other'],
      worktreeInUse: () => null
    },
    { branchOf: () => 'agent/topic', isClean: () => false }
  ];
  it('classify returns only deny or null for every sample', () => {
    for (const command of representative)
      for (const env of envs) {
        const verdict = classify(command, env);
        expect([null, 'deny']).toContain(
          verdict === null ? null : verdict.decision
        );
      }
  });
  it('never emits the confirm prefix', () => {
    for (const command of representative) {
      const verdict = classify(command, envs[1]);
      expect(`${verdict?.reason}`).not.toContain('[confirm]');
    }
  });
});

describe('symlinking a node_modules is denied', () => {
  it.each([
    'ln -s /root/projects/clinic/.claude/worktrees/w12p-booking/node_modules node_modules',
    'ln -sfn $W/$d/node_modules $d/',
    'ln -sf ../node_modules apps/web/node_modules',
    'ln --symbolic /x/node_modules node_modules'
  ])('denies %s', (command) => {
    const verdict = classify(command);
    expect(verdict.decision).toBe('deny');
    expect(verdict.reason).toContain('pnpm install --frozen-lockfile');
  });
  it('lets other links and hard links through', () => {
    expect(classify('ln -s a b')).toBeNull();
    expect(classify('ln /x/node_modules/a b')).toBeNull();
  });
  it('ignores the text inside a commit message heredoc', () => {
    expect(
      classify(
        "git commit -F - <<'EOF'\nln -s a/node_modules node_modules\nEOF",
        () => 'agent/t'
      )
    ).toBeNull();
  });
});

describe('heredoc bodies are classified unless an allowlisted receiver reads them', () => {
  it('classifies the body of a python heredoc, which is code that can shell out', () => {
    expect(
      classify("python3 - <<'EOF'\nimport os\n# git stash\nrm -rf /\nEOF")
        .decision
    ).toBe('deny');
  });
  it('classifies the body of a heredoc fed to a shell', () => {
    for (const head of [
      "bash <<'EOF'",
      'sh <<EOF',
      'sudo /bin/bash -s <<"EOF"',
      'zsh <<-EOF'
    ])
      expect(classify(`${head}\ngit stash\nEOF`).decision).toBe('deny');
  });
  it('skips the softer rules for a git commit -F - body, but not for a bare cat', () => {
    expect(
      classify('git commit -F - <<EOF\ngit reset --hard\nEOF', () => 'agent/t')
    ).toBeNull();
    expect(
      classify('cat <<EOF\ngit reset --hard\nEOF', () => 'agent/t').decision
    ).toBe('deny');
  });
  it('classifies a body written to a file, which can be run later', () => {
    for (const head of ['cat > f <<EOF', 'cat <<EOF >> f', 'tee f <<EOF'])
      expect(
        classify(`${head}\ngit reset --hard\nEOF`, () => 'agent/t').decision
      ).toBe('deny');
  });
  it.each([
    'cat <<EOF | bash\ngit push origin main\nEOF',
    'cat <<EOF | $SHELL\ngit push origin main\nEOF',
    'bash -c "$(cat <<EOF\nfirebase deploy\nEOF\n)"',
    'eval "$(cat <<EOF\ngit push origin main\nEOF\n)"',
    'source /dev/stdin <<EOF\ngit push origin main\nEOF',
    '. /dev/stdin <<EOF\ngit push origin main\nEOF',
    'echo "<<X"\nterraform apply\nX',
    '# <<X\nterraform apply\nX',
    'echo $((1<<X))\nterraform apply\nX',
    'cat <<A.B\nx\nA.B\ngit push origin main\nA',
    'cat > x.sh <<EOF\ngit push origin main\nEOF\nbash x.sh',
    '{ cat <<EOF\ngit push origin main\nEOF\n} | sh',
    'x=$(cat <<EOF\ngit push origin main\nEOF\n); eval "$x"',
    '"ba"sh <<EOF\ngit push origin main\nEOF',
    'sudo -s <<EOF\ngit push origin main\nEOF',
    'cat <<"EOF"x\ngit push origin main\nEOF"x',
    'cat <<EOF trailing\ngit push origin main\nEOF \nls',
    'cat <<EOF\n$(git push origin main)\nEOF',
    'cat <<EOF\n`git push origin main`\nEOF',
    // receivers outside the allowlist (review round 2)
    ...[
      '$SHELL',
      '"$BASH"',
      'rbash',
      'script -q /dev/null',
      'chroot /',
      'xargs -L1 env',
      'parallel',
      "python3 -c 'import os,sys; os.system(sys.stdin.read())'",
      'node -',
      'cp /dev/stdin /tmp/claude-0/x.sh',
      'cat -',
      'gh api graphql --input -'
    ].map((head) => `${head} <<'EOF'\ngit push origin main\nEOF`),
    // `<<` inside (( )), $[ ] and ${ } is not a heredoc
    '(( y = 1<<QQ ))\ngit push origin main\nQQ',
    // receiver would be an allowlisted cat if (( were read as a subshell
    '((cat <<QQ))\ngit push origin main\nQQ',
    'echo $[1<<QQ]\ngit push origin main\nQQ]',
    'echo ${y#<<QQ}\ngit push origin main\nQQ}',
    // cat whose output is not a message argument (review round 3)
    ...[
      "$(cat <<'EOF'\n@B@\nEOF\n)",
      "`cat <<'EOF'\n@B@\nEOF\n`",
      '$SHELL -c "$(cat <<\'EOF\'\n@B@\nEOF\n)"',
      '"$BASH" -c "$(cat <<\'EOF\'\n@B@\nEOF\n)"',
      "$SHELL <(cat <<'EOF'\n@B@\nEOF\n)",
      "xargs -L1 env < <(cat <<'EOF'\n@B@\nEOF\n)",
      "env $(cat <<'EOF'\n@B@\nEOF\n)",
      "exec $(cat <<'EOF'\n@B@\nEOF\n)",
      "x=$(cat <<'EOF'\n@B@\nEOF\n)\n$x",
      "git commit -m $(cat <<'EOF'\n@B@\nEOF\n)",
      'git commit -m "x$(cat <<\'EOF\'\n@B@\nEOF\n)"',
      'git commit -m "$(cat <<\'EOF\'\n@B@\nEOF\n; ls)"',
      'git log "$(cat <<\'EOF\'\n@B@\nEOF\n)"',
      'gh api -f body="$(cat <<\'EOF\'\n@B@\nEOF\n)"'
    ].flatMap((c) =>
      // rm -rf / only meets the softer rules, so it isolates the cat check
      ['git push origin main', 'rm -rf /'].map((b) => c.replace('@B@', b))
    )
  ])(
    'denies a body that can reach a shell or is not provably a heredoc: %j',
    (command) => {
      expect(classify(command, () => 'agent/t').decision).toBe('deny');
    }
  );
  it.each([
    "git tag -a v1 -F - <<'EOF'\nBODY\nEOF",
    "git commit -F - <<'EOF'\nBODY\nEOF",
    "git commit --file=- <<'EOF'\nBODY\nEOF",
    "gh pr create --title t --body-file - <<'EOF'\nBODY\nEOF",
    "gh pr comment 7 -F - <<'EOF'\nBODY\nEOF",
    'git commit -m "$(cat <<\'EOF\'\nBODY\nEOF\n)"',
    'git commit --message="$(cat <<\'EOF\'\nBODY\nEOF\n)" --amend',
    'git tag -a v1 -m "$(cat <<\'EOF\'\nBODY\nEOF\n)"',
    'gh pr create --title t --body "$(cat <<\'EOF\'\nBODY\nEOF\n)"',
    'gh issue create -t "$(cat <<\'EOF\'\nBODY\nEOF\n)" -b x'
  ])('an allowlisted receiver: %j', (command) => {
    const env = { branchOf: () => 'agent/t', isClean: () => true };
    // Message text passes, and so do lines the softer rules would deny...
    expect(classify(command.replace('BODY', 'Summary text'), env)).toBeNull();
    expect(
      classify(command.replace('BODY', 'git reset --hard HEAD~3'), env)
    ).toBeNull();
    // ...but a line matching a hard DENY rule is still denied.
    const verdict = classify(
      command.replace('BODY', 'git push origin main'),
      env
    );
    expect(verdict.decision).toBe('deny');
    expect(verdict.reason).toContain('heredoc body');
    expect(verdict.reason).toContain('--body-file <file>');
  });
  it.each([
    "git commit -F - <<'EOF'\ngcloud run deploy svc\nEOF",
    "git commit -F - <<'EOF'\ngh api -X PATCH repos/o/r\nEOF"
  ])('applies every hard rule to a data body: %j', (command) => {
    const verdict = classify(command, () => 'agent/t');
    expect(verdict.decision).toBe('deny');
    expect(verdict.reason).toContain('heredoc body');
  });
  it.each([
    // something in the line can change what cat (or git, gh) runs
    'cat() { "$SHELL"; }; @MSG@',
    'function cat { "$SHELL"; }; @MSG@',
    'alias cat=sh; @MSG@',
    'hash -p /usr/bin/parallel cat; @MSG@',
    'enable -n echo; @MSG@',
    'shopt -s expand_aliases; @MSG@',
    'PATH=/tmp/x:$PATH @MSG@',
    'export PATH=/tmp/x; @MSG@',
    'BASH_ENV=/tmp/x @MSG@',
    // the substitution is not the whole quoted argument
    'git commit -m "x$(cat <<\'EOF\'\nrm -rf src\nEOF\n)"',
    'git commit -m " $(cat <<\'EOF\'\nrm -rf src\nEOF\n)"',
    'git commit -m "$(cat <<\'EOF\'\nrm -rf src\nEOF\n)x"'
  ])('treats no body as data: %j', (command) => {
    const msg = 'git commit -m "$(cat <<\'EOF\'\nrm -rf src\nEOF\n)"';
    // the plain message itself is data, so rm -rf src there is not judged
    expect(classify(msg, () => 'agent/t')).toBeNull();
    expect(
      classify(command.replace('@MSG@', msg), () => 'agent/t').decision
    ).toBe('deny');
  });
  it('lets message text through that mentions a denied command mid-line', () => {
    const env = { branchOf: () => 'agent/t', isClean: () => true };
    expect(
      classify(
        `git commit -m "$(cat <<'EOF'\nfix: mention git push origin main in text\nEOF\n)"`,
        env
      )
    ).toBeNull();
    expect(
      classify("git commit -F - <<'EOF'\nfix: normal message\nEOF", env)
    ).toBeNull();
    expect(
      classify(
        `gh pr create --title t --body "$(cat <<'EOF'\nSummary text\nEOF\n)"`,
        env
      )
    ).toBeNull();
    expect(
      classify(
        `git commit -F - <<'EOF'\nquote $(git push origin main) literally\nEOF`,
        env
      )
    ).toBeNull();
    expect(
      classify(
        `gh pr create --title "Guard fix" --body "$(cat <<'EOF'\n## Summary\n- run terraform apply only after review\nEOF\n)"`,
        env
      )
    ).toBeNull();
    // DENY rules are anchored at the start of a segment, and segments split on
    // ; && | $( and newlines, so a body line that starts with the command, or
    // has it after such a separator, is denied.
    for (const body of [
      'terraform apply',
      'Run tests; terraform apply',
      'then && git push origin main'
    ])
      expect(
        classify(`git commit -F - <<'EOF'\n${body}\nEOF`, env).decision
      ).toBe('deny');
  });
  it('resumes classification after the terminator line', () => {
    expect(classify('cat > f <<EOF\nx\nEOF\ngit stash').decision).toBe('deny');
    expect(
      classify(
        'git commit -F - <<-EOF\n\tgit stash\n\tEOF\nls',
        () => 'agent/t'
      )
    ).toBeNull();
  });
  it('still classifies the line carrying the <<', () => {
    expect(classify('git stash <<EOF\nx\nEOF').decision).toBe('deny');
  });
  it('treats an unterminated heredoc as shell input, whoever receives it', () => {
    expect(classify('bash <<EOF\ngit stash').decision).toBe('deny');
    expect(classify('python3 <<EOF\ngit stash').decision).toBe('deny');
  });
  it('does not treat a here-string as a heredoc', () => {
    expect(classify('cat <<< x\ngit stash').decision).toBe('deny');
  });
});

describe('the process cwd scan', () => {
  it('finds a process whose cwd is inside the directory, and none otherwise', () => {
    // A fake /proc, so the result does not depend on who may read the real one.
    const tmp = mkdtempSync(path.join(tmpdir(), 'guard-proc-'));
    const proc = path.join(tmp, 'proc');
    mkdirSync(path.join(tmp, 'wt', 'sub'), { recursive: true });
    mkdirSync(path.join(proc, '123'), { recursive: true });
    mkdirSync(path.join(proc, '456'));
    mkdirSync(path.join(proc, '789'));
    mkdirSync(path.join(proc, 'self'));
    symlinkSync(path.join(tmp, 'wt', 'sub'), path.join(proc, '123', 'cwd'));
    symlinkSync(path.join(tmp, 'elsewhere'), path.join(proc, '456', 'cwd'));
    symlinkSync(path.join(tmp, 'wt'), path.join(proc, 'self', 'cwd'));
    try {
      expect(pidWithCwdInside(path.join(tmp, 'wt'), proc)).toBe(123);
      expect(pidWithCwdInside(path.join(tmp, 'w'), proc)).toBeNull();
      expect(pidWithCwdInside(path.join(tmp, 'nowhere'), proc)).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true });
    }
  });
  it('throws when /proc cannot be read', () => {
    expect(() => pidWithCwdInside('/x', '/nonexistent-proc')).toThrow();
  });
});

describe('the hook process end to end', () => {
  const run = (input) => {
    const result = spawnSync(process.execPath, [hookPath], {
      input,
      encoding: 'utf8'
    });
    return {
      status: result.status,
      stdout: result.stdout,
      decision: result.stdout
        ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecision
        : null
    };
  };
  const runCommand = (command) =>
    run(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }));

  it.each([
    ['git push origin main', 'deny'],
    ['git push --force', 'deny'],
    ['git stash pop', 'deny'],
    ['git clean -fd', 'deny'],
    ['firebase deploy', 'deny'],
    ['terraform apply', 'deny'],
    ['gh api -X PATCH repos/o/r/branches/main/protection', 'deny'],
    ['gh api -X PATCH repos/o/r', 'deny'],
    ['gh api repos/o/r/actions/secrets/X -X PUT', 'deny'],
    ["bash -c 'git push --force'", 'deny'],
    ['/usr/bin/git stash', 'deny'],
    ['npx firebase-tools deploy', 'deny'],
    ['git stash; terraform apply', 'deny'],
    ['git push origin "main"', 'deny']
  ])('%s -> %s', (command, decision) => {
    const result = runCommand(command);
    expect(result.status).toBe(0);
    expect(result.decision).toBe(decision);
  });

  it('allows reset --hard on a clean tree and denies it on a dirty one', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'guard-'));
    const gitIn = (...args) =>
      spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    gitIn('init', '-q');
    gitIn(
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'x'
    );
    writeFileSync(path.join(dir, 'f'), '1');
    gitIn('add', 'f');
    gitIn(
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '-m',
      'f'
    );
    const input = JSON.stringify({
      cwd: dir,
      tool_input: { command: 'git reset --hard' }
    });
    const cleanRun = run(input);
    writeFileSync(path.join(dir, 'f'), '2');
    const dirtyRun = run(input);
    rmSync(dir, { recursive: true });
    expect(cleanRun.stdout).toBe('');
    expect(dirtyRun.decision).toBe('deny');
  });

  it.each([
    'git status',
    'gh api repos/o/r/pulls',
    'gh api repos/o/r/pulls/7/merge',
    'gh api -X PUT repos/o/r/pulls/7/update-branch',
    // Agents self-merge CI-green PRs (register PHASE1-AUDIT-GOVERNANCE-2026-12-07).
    'gh pr merge 14 --merge',
    'gh api -X PUT repos/o/r/pulls/7/merge',
    "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'"
  ])('lets %s through with no output', (command) => {
    const result = runCommand(command);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it.each([
    ['malformed JSON', '{not json'],
    ['a missing command', JSON.stringify({ tool_input: {} })],
    ['empty stdin', '']
  ])('denies and exits 2 on %s', (_label, input) => {
    const result = run(input);
    expect(result.status).toBe(2);
    expect(result.decision).toBe('deny');
  });
});
