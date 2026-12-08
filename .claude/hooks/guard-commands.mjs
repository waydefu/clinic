#!/usr/bin/env node
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// PreToolUse guard for Bash and PowerShell.
//
// Two outcomes, and the difference matters:
//
//   deny - the command is blocked and the reason says what to do instead.
//          Deployment, publication and history rewriting need fresh, explicit,
//          per-commit authority from the owner (AGENTS.md); work-destroying or
//          settings-changing commands get a safer alternative in the reason.
//   null - let through to the normal permission flow.
//
// The owner decided on 2026-12-08 that this guard never raises a confirmation
// dialog, so there is no `ask` output any more. What used to be `ask` is now
// "allow when the guard can prove it harmless, otherwise deny with the
// alternative": a reset --hard on a tree with no tracked changes, a rm -rf of
// build output, a worktree remove of an idle listed worktree. Facts about the
// environment come through the injected `env` (see `classify`), so the rules
// are testable with fakes and anything that cannot be read denies.
//
// Only the documented PreToolUse value "deny" is emitted
// (https://code.claude.com/docs/en/hooks, PreToolUse decision control).
//
// It is deliberately small. A guard nobody can read is a guard nobody trusts,
// and one that misfires on ordinary work gets disabled. Everything it cannot
// decide, it lets through to the normal permission flow.
//
// Failure mode is closed: input it cannot read or parse is denied (JSON deny
// plus exit 2, either of which blocks the call on its own). Permissions and the
// deny rules in settings.json still apply underneath.
//
// Commands are normalised before matching: shell `-c` strings and `eval`,
// absolute or relative paths to the executable, package-runner launches and
// git global options all reduce to the bare command they run.
// shortcut: this is string normalisation, not a shell parser. Variable or
// alias expansion, `xargs`/`find -exec`, wrapper options such as `sudo -u`,
// bare `pnpm <bin>` fallback and heredoc-fed shells are not unwrapped; the
// permission rules in settings.json remain the layer underneath. Upgrade to a
// real tokenizer if a bypass of that kind is ever observed.

const SEPARATORS = /&&|\|\||;|\||&|\n|\r|\$\(|`/;
const LEADING_ASSIGNMENT =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/;
const WRAPPERS =
  /^(?:sudo|env|timeout(?:\s+\S+)?|time|nice(?:\s+-n\s+\S+)?|nohup|stdbuf(?:\s+\S+)?|command|builtin|exec|eval|(?:ba|da|z|k)?sh\s+(?:-[A-Za-z]+\s+)*?-[A-Za-z]*c[A-Za-z]*|(?:npx|pnpx|bunx|bun\s+x|npm\s+(?:exec|x)|(?:corepack\s+)?(?:pnpm|yarn)\s+(?:dlx|exec))(?:\s+(?:-p|--package)\s+\S+|\s+-\S+)*)\s+/;
const GIT_GLOBAL_OPTIONS =
  /^git\s+(?:(?:-C|-c|--git-dir|--work-tree|--namespace)\s+\S+\s+|--?[A-Za-z][\w-]*(?:=\S+)?\s+)+/;

const DENY = [
  [
    /^terraform\b(?:\s+-\S+)*\s+(?:apply|destroy)\b/i,
    'terraform apply/destroy changes live cloud state. AGENTS.md places this behind a reviewed Stage 2 change plan and separate deployment authority; a recorded D-006/D-010 approval is not deployment authority. Give the exact command to the user to run.'
  ],
  [
    /^firebase\b.*\bdeploy\b/i,
    'firebase deploy targets a real Firebase project. Only an expiring synthetic-review Hosting channel has ever been authorised, per commit, and that authority is not reusable. Hand the command to the user.'
  ],
  [
    /^firebase\b.*\b(?:firestore:delete|auth:import|auth:export)\b/i,
    'This mutates or exports cloud Firestore/Auth data. Phase 1 forbids connecting to Firebase cloud without an approved change record.'
  ],
  [
    /^gh\s+repo\s+(?:edit\b.*--visibility\s+public|create\b.*--public)/i,
    'Changing repository visibility or creating a public repository requires explicit owner authority. GC-001 records the current visibility boundary of waydefu/clinic, and remote settings remain UNVERIFIED offline. The curated public reference is exported separately through the allowlist.'
  ],
  [
    /^git\s+push\b(?=.*(?:\s|:)main(?:\s|$))/i,
    'Direct pushes to main bypass the PR review and Verification evidence workflow (D-013 requires enforce_admins=true; remote branch protection stays UNVERIFIED offline). Push an agent/* branch and open a pull request.'
  ],
  [
    /^git\s+push\b(?=.*(?:--force(?!-with-lease)|\s-f\b))/i,
    'Plain force-push discards commits without checking what is on the remote, and another agent may have pushed since you fetched. Use --force-with-lease, and only on your own branch.'
  ],
  [
    /^(?:git\s+filter-branch|git\s+filter-repo|bfg)\b/i,
    'History rewriting is forbidden here: the canonical history is the project record, and the publication boundary explicitly bars reusing it. Export through the allowlist instead.'
  ],
  [
    /^(?:npm|pnpm|yarn|corepack\s+pnpm)\s+publish\b/i,
    'This workspace is private and is never published to a registry.'
  ]
];

// Plain pattern rules that deny outright, each with the alternative to use.
const DENY_WITH_ALTERNATIVE = [
  [
    /^git\s+clean\b.*-\w*f/i,
    'git clean -f deletes untracked files, which may be another agent worktree scratch or an unstaged new file. To remove files you generated, use `rm <path>` (bound by the rm rule: /tmp/claude-0 temp files or build output inside the repo).'
  ],
  [
    /^git\s+stash\b(?!\s+(?:list|show)\b)/i,
    'git stash is shared by every worktree, so another agent can pop or lose your entry. Make a WIP commit on your own branch instead.'
  ],
  [
    /^git\s+branch\b.*\s(?:-D|-\w*f\w*|--force)\b/,
    'Force-deleting a branch can remove another agent unmerged work. Use `git branch -d <branch>` (git refuses when it is unmerged); deleting an unmerged branch is the owner decision.'
  ],
  [
    /^git\s+config\s+--global\b/i,
    'This changes machine-wide Git configuration outside the repository. For one command use `git -c key=value ...`; otherwise change the repository-local config (`git config <key> <value>`).'
  ],
  [
    /^Remove-Item\b.*-Recurse\b/i,
    'Recursive delete through PowerShell is not allowed. Use `rm -rf <literal path>`, which is bound by the rm rule (/tmp/claude-0 temp files or build output inside the repo).'
  ],
  [
    /^npm\s+(?:-\S+\s+)*(?:install|i|ci)\b/i,
    'This is a pnpm workspace; npm would create a second lockfile. Use `corepack pnpm install --frozen-lockfile`.'
  ]
];

function normalise(part) {
  let current = part;
  for (let i = 0; i < 8; i += 1) {
    const before = current;
    current = current
      .trim()
      .replace(/^[({\s"'\\]+/, '')
      .replace(/[)}\s"']+$/, '')
      .replace(LEADING_ASSIGNMENT, '')
      .replace(/^(\S+)/, (word) => word.replace(/["'\\]/g, ''))
      .replace(/^[^\s'"]*\//, '')
      .replace(/^([^\s@]+)@\S+/, '$1')
      .replace(/^firebase-tools\b/, 'firebase')
      .replace(WRAPPERS, '')
      .replace(GIT_GLOBAL_OPTIONS, 'git ');
    if (current === before) break;
  }
  // Quotes and escapes go only after unwrapping, so `VAR="a b"` is still
  // removed as one assignment. Every rule is anchored at the command name, so
  // quoted text inside an argument (a commit message) cannot start a match.
  return current.replace(/["'\\]/g, '').trim();
}

const HEREDOC =
  /(?<!<)<<(?!<)(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_]\w*))/g;
const SHELL_COMMAND = /^(?:ba|da|z|k)?sh(?:\s|$)/;

// Heredoc body lines are data unless the heredoc feeds a shell. An unterminated
// heredoc is treated as feeding a shell: classify too much rather than miss.
export function stripHeredocBodies(command) {
  const lines = command.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    out.push(line);
    for (const match of line.matchAll(HEREDOC)) {
      const word = match[2] ?? match[3] ?? match[4];
      const before = line.slice(0, match.index).split(SEPARATORS).pop();
      const feedsShell = SHELL_COMMAND.test(normalise(before));
      let end = i + 1;
      while (
        end < lines.length &&
        (match[1] ? lines[end].replace(/^\t+/, '') : lines[end]).trimEnd() !==
          word
      )
        end += 1;
      const terminated = end < lines.length;
      if (feedsShell || !terminated) out.push(...lines.slice(i + 1, end));
      i = terminated ? end : lines.length;
    }
  }
  return out.join('\n');
}

function segments(command) {
  return stripHeredocBodies(command)
    .split(SEPARATORS)
    .map(normalise)
    .filter(Boolean);
}

const GCLOUD_MUTATION_REASON =
  'Mutating gcloud commands change live cloud state. AGENTS.md requires fresh, explicit, per-commit owner authority before any cloud mutation. Hand the exact command to the owner.';

const GCLOUD_VALUE_FLAGS = new Set([
  '--project',
  '--region',
  '--location',
  '--zone',
  '--format',
  '--filter',
  '--configuration',
  '--account',
  '--impersonate-service-account',
  '--platform',
  '--limit',
  '--sort-by',
  '--member',
  '--role',
  '--image',
  '--service-account',
  '--tag',
  '--to-revisions',
  '--remove-tags',
  '--set-env-vars',
  '--set-secrets',
  '--data-file',
  '--key-file',
  '--config',
  '--substitutions',
  '--uri',
  '--http-method',
  '--attempt-deadline',
  '--audiences',
  '--oidc-service-account-email',
  '--oidc-token-audience'
]);

const GCLOUD_MUTATION_VERBS = new Set([
  'deploy',
  'delete',
  'destroy',
  'create',
  'update',
  'update-traffic',
  'set-iam-policy',
  'add-iam-policy-binding',
  'remove-iam-policy-binding',
  'enable',
  'disable',
  'pause',
  'resume',
  'submit',
  'apply',
  'import',
  'export',
  'restore',
  'patch',
  'revoke',
  'activate-service-account'
]);

function isMutatingGcloud(part) {
  const tokens = part.trim().split(/\s+/);
  if (tokens[0]?.toLowerCase() !== 'gcloud') return false;
  const positional = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.startsWith('-')) {
      const flag = token.toLowerCase();
      if (!token.includes('=') && GCLOUD_VALUE_FLAGS.has(flag)) {
        i += 1;
      }
      continue;
    }
    positional.push(token.toLowerCase());
  }
  if (positional.some((token) => GCLOUD_MUTATION_VERBS.has(token))) {
    return true;
  }
  if (
    positional.includes('secrets') &&
    positional.includes('versions') &&
    positional.includes('add')
  ) {
    return true;
  }
  return false;
}

const GH_API_REASON =
  'This gh api call writes repository settings, branch protection, rulesets, secrets or variables, environments, or commit statuses/checks. Repository settings belong to the owner: hand the complete command to the user to run. Read-only GET calls are not affected, and merging a pull request is not blocked: agents self-merge once required checks pass (register PHASE1-AUDIT-GOVERNANCE-2026-12-07).';

const GH_API_SETTINGS_PATH =
  /^repos\/[^/]+\/[^/]+\/?$|\/branches\/.+\/protection|\/rulesets\b|\/(?:secrets|variables)(?:\/|$)|\/actions\/permissions|\/statuses\/|\/check-runs|\/environments\b/i;
const GH_GRAPHQL_SETTINGS_MUTATION =
  /\bmutation\b[\s\S]*\b(?:(?:create|update|delete)(?:BranchProtectionRule|RepositoryRuleset|Environment|CheckRun|CheckSuite)|updateRepository)\b/;

// `gh api` defaults to GET and switches to POST once a field or body is given;
// an explicit -X/--method wins either way.
export function isGhApiSettingsWrite(part) {
  const tokens = part
    .split(/\s+/)
    .map((token) => token.replace(/^["']+|["']+$/g, ''));
  if (tokens[0] !== 'gh' || tokens[1] !== 'api') return false;
  let method = null;
  let hasBody = false;
  for (let i = 2; i < tokens.length; i += 1) {
    const flag = /^(?:-X|--method)=?(.*)$/.exec(tokens[i]);
    if (flag) {
      method = (flag[1] || tokens[(i += 1)] || '').toUpperCase();
    } else if (/^(?:-[fF]|--field|--raw-field|--input)/.test(tokens[i])) {
      hasBody = true;
    }
  }
  const effective = method ?? (hasBody ? 'POST' : 'GET');
  if (effective === 'GET' || effective === 'HEAD') return false;
  const endpoints = tokens.map((token) =>
    token
      .replace(/^https?:\/\/[^/]+\//, '')
      .replace(/^\//, '')
      .replace(/\?.*$/, '')
  );
  return (
    endpoints.some((endpoint) => GH_API_SETTINGS_PATH.test(endpoint)) ||
    (endpoints.includes('graphql') && GH_GRAPHQL_SETTINGS_MUTATION.test(part))
  );
}

// Rules that need to know which branch HEAD is on. `git push origin main` is
// caught by the pattern above; these catch the forms that never name the branch
// because it is implied — which is how work lands on main by accident.
// Rules that need to know which branch HEAD is on. `git push origin main` is
// caught by the pattern above; these catch the forms that never name the branch
// because it is implied — which is how work lands on main by accident.
const ON_MAIN = [
  [
    /^git\s+push\b/i,
    'HEAD is on main, so this pushes main directly instead of opening a PR through the Verification evidence gate (D-013 requires enforce_admins=true; remote settings stay UNVERIFIED offline). Move the work to an agent/* branch.'
  ],
  [
    /^git\s+commit\b/i,
    'HEAD is on main. Work belongs on an agent/* branch and reaches main through a reviewed pull request. Run `git switch -c agent/<topic>` first (it keeps your changes), then commit.'
  ]
];

// Rules that are harmless when the tracked tree has no changes.
const NEEDS_CLEAN_TREE = [
  [
    /^git\s+reset\b.*--hard\b/i,
    'reset --hard would discard tracked changes that may not be yours. Commit first (a WIP commit is fine); to drop only your own edits use `git restore <the paths you changed>`.'
  ],
  [
    /^git\s+(?:checkout|restore)\b(?!.*(?:^|\s)-b\b).*(?:\s--\s+\.|\s\.\s*$)/i,
    'This would discard every uncommitted change in the tree, not only yours. Restore only the specific paths you changed: `git restore <path>`.'
  ]
];

const TMP_ROOT = '/tmp/claude-0';
const BUILD_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.turbo',
  'test-results',
  'playwright-report',
  '.next',
  'out',
  '.cache'
]);
const NOT_LITERAL = /[$*?[\]~`{}]/;
// A cd or git -C earlier in the command means a relative path has no known base.
const BASE_CHANGED = /\bcd\b|\s-C\b|--git-dir|--work-tree/;

const RM_RECURSIVE_FORCE =
  /^rm\s+(?:-\w+\s+)*-\w*[rR]\w*f|^rm\s+(?:-\w+\s+)*-\w*f\w*[rR]/;
const WORKTREE_REMOVE = /^git\s+worktree\s+remove\b/i;
// Existing exemption: a single scratch worktree under /tmp/claude-0.
const WORKTREE_REMOVE_TMP =
  /^git\s+worktree\s+remove\s+\/tmp\/claude-0\/(?!\S*\.\.)[\w./-]+\s*$/i;

const deny = (part, reason) => ({ decision: 'deny', reason, part });

// Runs an environment probe; any failure is reported as `error`, never as a value.
function probe(fn, ...args) {
  try {
    if (typeof fn !== 'function') return { error: 'not available' };
    return { value: fn(...args) };
  } catch (error) {
    return { error: error?.message ?? String(error) };
  }
}

// Literal, `..`-free path resolved against the payload cwd.
function resolveLiteral(raw, command, env) {
  if (NOT_LITERAL.test(raw))
    return {
      error: `path "${raw}" is not a literal (contains $ * ? [ ] ~ { } or a backtick)`
    };
  if (raw.split('/').includes('..'))
    return { error: `path "${raw}" contains ..` };
  if (path.posix.isAbsolute(raw)) return { path: path.posix.resolve(raw) };
  if (BASE_CHANGED.test(command))
    return {
      error: `relative path "${raw}" in a command that also uses cd or git -C has no known base; write it as an absolute path`
    };
  if (!env.cwd)
    return {
      error: `relative path "${raw}" but the working directory is unknown`
    };
  return { path: path.posix.resolve(env.cwd, raw) };
}

function underRepoBuildDir(p, root) {
  const rel = path.posix.relative(root, p);
  if (!rel || rel === '..' || rel.startsWith('../')) return false;
  const segments = rel.split('/');
  return !segments.includes('.git') && segments.some((s) => BUILD_DIRS.has(s));
}

const RM_REASON =
  'rm -rf is only allowed on temp files strictly under /tmp/claude-0 or on build output inside the repository (a path segment named node_modules, dist, build, coverage, .turbo, test-results, playwright-report, .next, out or .cache), written as literal paths. Never delete a shared pnpm store or a Playwright cache.';

function classifyRm(part, command, env) {
  const paths = [];
  let options = true;
  for (const token of part.split(/\s+/).slice(1)) {
    if (options && token === '--') options = false;
    else if (options && token.startsWith('-')) continue;
    else paths.push(token);
  }
  if (paths.length === 0)
    return deny(part, `${RM_REASON} No path argument was found.`);
  let root;
  for (const raw of paths) {
    const resolved = resolveLiteral(raw, command, env);
    if (resolved.error) return deny(part, `${RM_REASON} ${resolved.error}.`);
    const real = env.realpath
      ? probe(env.realpath, resolved.path)
      : { value: resolved.path };
    if (real.error)
      return deny(part, `${RM_REASON} Cannot resolve "${raw}": ${real.error}.`);
    for (const p of new Set([resolved.path, real.value])) {
      if (p.startsWith(`${TMP_ROOT}/`)) continue;
      if (root === undefined) {
        const found = probe(env.repoRoot);
        if (found.error || !found.value)
          return deny(
            part,
            `${RM_REASON} The repository root cannot be determined (${found.error ?? 'empty'}).`
          );
        root = found.value;
      }
      if (!underRepoBuildDir(p, root))
        return deny(
          part,
          `${RM_REASON} "${raw}" resolves to ${p}, which is not allowed.`
        );
    }
  }
  return null;
}

function classifyWorktreeRemove(part, command, env) {
  const why = (text) =>
    deny(
      part,
      `git worktree remove is only allowed for a listed, idle worktree given as a literal path without --force: ${text}.`
    );
  const args = part.split(/\s+/).slice(3);
  if (
    args.some((a) => a === '-f' || /^--force/.test(a)) ||
    args.some((a) => /^-\w*f/.test(a))
  )
    return why('--force / -f is not allowed');
  const paths = args.filter((a) => !a.startsWith('-'));
  if (paths.length !== 1) return why('exactly one path is required');
  const resolved = resolveLiteral(paths[0], command, env);
  if (resolved.error) return why(resolved.error);
  const list = probe(env.worktrees);
  if (list.error)
    return why(`the worktree list cannot be read (${list.error})`);
  const target = resolved.path;
  if (!list.value.includes(target))
    return why(`${target} is not in git worktree list`);
  const used = probe(env.worktreeInUse, target);
  if (used.error)
    return why(
      `process cwd scan failed (${used.error}), so use cannot be ruled out`
    );
  if (used.value)
    return why(`process ${used.value} has its cwd inside ${target}`);
  return null;
}

const LN_NODE_MODULES_REASON =
  'Do not borrow another worktree node_modules: a write through a symlink triggers the built-in Claude Code safety check and a confirmation dialog (three sub-agent cases on 2026-12-08). Run `corepack pnpm install --frozen-lockfile` in your own worktree (the pnpm store is hard-linked, so it is cheap).';

function isSymlinkIntoNodeModules(part) {
  const tokens = part.split(/\s+/);
  if (tokens[0] !== 'ln') return false;
  const args = tokens.slice(1);
  const symbolic = args.some(
    (a) => a === '--symbolic' || /^-[A-Za-z]*s[A-Za-z]*$/.test(a)
  );
  return (
    symbolic &&
    args.some(
      (a) => !a.startsWith('-') && a.split('/').includes('node_modules')
    )
  );
}

function classifyPart(part, command, env) {
  for (const [pattern, reason] of DENY)
    if (pattern.test(part)) return deny(part, reason);
  if (isMutatingGcloud(part)) return deny(part, GCLOUD_MUTATION_REASON);
  for (const [pattern, reason] of DENY_WITH_ALTERNATIVE)
    if (pattern.test(part)) return deny(part, reason);
  if (isGhApiSettingsWrite(part)) return deny(part, GH_API_REASON);
  if (isSymlinkIntoNodeModules(part)) return deny(part, LN_NODE_MODULES_REASON);
  for (const [pattern, reason] of NEEDS_CLEAN_TREE)
    if (pattern.test(part)) {
      const clean = probe(env.isClean);
      if (clean.error)
        return deny(
          part,
          `${reason} (The tracked tree state could not be read: ${clean.error}.)`
        );
      return clean.value === true ? null : deny(part, reason);
    }
  if (RM_RECURSIVE_FORCE.test(part)) return classifyRm(part, command, env);
  if (WORKTREE_REMOVE.test(part) && !WORKTREE_REMOVE_TMP.test(part))
    return classifyWorktreeRemove(part, command, env);
  for (const [pattern, reason] of ON_MAIN)
    if (pattern.test(part) && probe(env.branchOf).value === 'main')
      return deny(part, reason);
  return null;
}

// `env` carries every question about the machine, as functions, so the process
// only runs for the commands that need the answer and tests can pass fakes:
//   branchOf()        current branch name or null
//   isClean()         true when tracked files have no changes
//   repoRoot()        absolute repository root (parent of the common git dir)
//   worktrees()       absolute paths from `git worktree list --porcelain`
//   worktreeInUse(p)  pid whose cwd is inside p, or null
//   realpath(p)       symlink-resolved p (optional)
//   cwd               working directory from the hook payload
// A bare function is accepted as `branchOf`. A probe that throws or is absent
// never allows anything. A deny anywhere in a compound command wins.
export function classify(command, env = {}) {
  if (typeof command !== 'string' || command.trim() === '') return null;
  const resolvedEnv = typeof env === 'function' ? { branchOf: env } : env;
  for (const part of segments(command)) {
    const verdict = classifyPart(part, command, resolvedEnv);
    if (verdict) return verdict;
  }
  return null;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  });
}

function currentBranch(cwd) {
  try {
    return git(cwd, ['branch', '--show-current']).trim();
  } catch {
    return null;
  }
}

// Reads every /proc/<pid>/cwd; verified on this PRoot machine to see a child
// started inside a worktree. A vanished process, or another user's whose cwd
// this user may not read (EACCES/EPERM, e.g. pid 1 on CI), is skipped; any
// other read error throws, which the caller turns into a deny.
export function pidWithCwdInside(dir, procDir = '/proc') {
  for (const entry of readdirSync(procDir)) {
    if (!/^\d+$/.test(entry)) continue;
    let cwd;
    try {
      cwd = readlinkSync(`${procDir}/${entry}/cwd`);
    } catch (error) {
      if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error?.code)) continue;
      throw error;
    }
    if (cwd === dir || cwd.startsWith(`${dir}/`)) return Number(entry);
  }
  return null;
}

// Resolves symlinks in the deepest existing ancestor, then re-appends the rest.
function realpathOfPossiblyMissing(p) {
  let existing = p;
  const rest = [];
  while (!existsSync(existing) && existing !== '/') {
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  return path.join(realpathSync(existing), ...rest);
}

function emit(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason
      }
    })
  );
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const command = payload?.tool_input?.command;
  if (typeof command !== 'string')
    throw new Error('tool_input.command is missing or is not a string');

  const cwd = payload?.cwd ?? process.cwd();
  const verdict = classify(command, {
    cwd,
    branchOf: () => currentBranch(cwd),
    isClean: () =>
      git(cwd, ['status', '--porcelain', '--untracked-files=no']).trim() === '',
    repoRoot: () =>
      path.dirname(
        git(cwd, [
          'rev-parse',
          '--path-format=absolute',
          '--git-common-dir'
        ]).trim()
      ),
    worktrees: () =>
      git(cwd, ['worktree', 'list', '--porcelain'])
        .split('\n')
        .filter((line) => line.startsWith('worktree '))
        .map((line) => line.slice('worktree '.length)),
    worktreeInUse: (dir) => pidWithCwdInside(realpathSync(dir)),
    realpath: realpathOfPossiblyMissing
  });
  if (!verdict) return;
  emit(`[blocked] ${verdict.part}\n${verdict.reason}`);
}

// Same entry guard the repository's own gate scripts use, so the rule table can
// be imported and tested without touching stdin.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    // Fail closed: input the guard cannot read is not evidence the command is safe.
    const reason = `[blocked] guard-commands could not read the hook input, so the command is denied.\n${error?.message ?? error}`;
    emit(reason);
    process.stderr.write(`${reason}\n`);
    process.exitCode = 2;
  }
}
