import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/** A plain Node process, as a script runs: no build and no test aliases. */
function open(configured) {
  const environment = { ...process.env };
  delete environment['FIRESTORE_DATABASE_ID'];
  if (configured !== undefined)
    environment['FIRESTORE_DATABASE_ID'] = configured;
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { openFirestore } from ${JSON.stringify(new URL('./firestore-database.mjs', import.meta.url).href)};
       process.stdout.write(openFirestore('synthetic-database-setting').databaseId);`
    ],
    {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      encoding: 'utf8',
      env: environment
    }
  );
  return { status, stdout, stderr };
}

describe('the database a script opens', () => {
  it.each([
    ['unset', undefined, '(default)'],
    ['empty', '', '(default)'],
    ['a restored database', 'restore-synthetic', 'restore-synthetic']
  ])('is named on stderr when the setting is %s', (_name, configured, id) => {
    expect(open(configured)).toEqual({
      status: 0,
      stdout: id,
      stderr: `Firestore database: ${id}\n`
    });
  });

  it('is none at all when the setting is malformed', () => {
    const { status, stdout, stderr } = open('Restore Synthetic');
    expect(status).not.toBe(0);
    expect(stdout).toBe('');
    expect(stderr).toContain('FIRESTORE_DATABASE_ID is not a Firestore');
  });
});
