import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { isDirectRun } from './direct-run.mjs';

const projectId = 'beauessence-appointment-local';
const cleanupScript = fileURLToPath(
  new URL('./cleanup-local-firestore-emulator.ps1', import.meta.url)
);
const pnpmCommand = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

// `emulators:exec` 收的是一整串 shell 指令，所以只認得 `--shard=<片>/<片數>` 這一種
// 參數；其他一律拒絕，不默默忽略——被忽略的參數看起來就像有生效。
export function vitestCommand(args = []) {
  for (const argument of args) {
    const [, index, count] = /^--shard=(\d+)\/(\d+)$/.exec(argument) ?? [];
    if (
      index === undefined ||
      Number(index) < 1 ||
      Number(index) > Number(count)
    )
      throw new Error(`Unsupported Firestore test argument: ${argument}`);
  }
  if (args.length > 1) throw new Error('Pass at most one --shard argument.');
  return ['node scripts/run-firestore-vitest.mjs', ...args].join(' ');
}

function cleanupWindowsEmulator() {
  if (process.platform !== 'win32') return;

  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', cleanupScript],
    { stdio: 'inherit' }
  );

  if (result.status !== 0) {
    throw new Error('Unable to clean up the local Firestore Emulator.');
  }
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
}

function runPnpm(args) {
  const npmExecPath = process.env['npm_execpath'];
  if (npmExecPath !== undefined) {
    return run(process.execPath, [npmExecPath, ...args]);
  }

  // A .cmd file cannot be spawned directly by Node on Windows. The fallback is
  // for developers invoking this script outside a package-manager lifecycle.
  return new Promise((resolve, reject) => {
    const child = spawn(pnpmCommand, args, {
      stdio: 'inherit',
      shell: process.platform === 'win32'
    });
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
}

async function main() {
  // 預設為失敗。這不是多餘的賦值：這個腳本是 CI 的閘門，任何未預期的路徑都
  // 必須以非零結束，絕不能因為漏掉賦值而被誤判為通過。
  // eslint-disable-next-line no-useless-assignment
  let exitCode = 1;
  try {
    // Firebase CLI can leave its Java child behind on Windows after a failed
    // emulator command. The cleanup script only targets this fake project ID.
    const command = vitestCommand(process.argv.slice(2));
    cleanupWindowsEmulator();
    exitCode = await runPnpm([
      'exec',
      'firebase',
      'emulators:exec',
      '--project',
      projectId,
      '--only',
      'firestore',
      command
    ]);
  } finally {
    cleanupWindowsEmulator();
  }

  process.exitCode = exitCode;
}

if (isDirectRun(import.meta.url)) await main();
