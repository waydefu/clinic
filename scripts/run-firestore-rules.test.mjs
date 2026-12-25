import { describe, expect, it } from 'vitest';

import { vitestCommand } from './run-firestore-rules.mjs';

describe('the command run inside the Firestore Emulator', () => {
  it('runs the whole suite by default and one shard when asked', () => {
    expect(vitestCommand()).toBe('node scripts/run-firestore-vitest.mjs');
    expect(vitestCommand(['--shard=1/2'])).toBe(
      'node scripts/run-firestore-vitest.mjs --shard=1/2'
    );
  });

  // The command is a shell string, and a dropped argument looks like a pass.
  it.each([
    [['--shard=0/2']],
    [['--shard=3/2']],
    [['--shard=']],
    [['--shard=1/2; true']],
    [['--testNamePattern=x']],
    [['--shard=1/2', '--shard=2/2']]
  ])('refuses %j instead of ignoring it', (args) => {
    expect(() => vitestCommand(args)).toThrow();
  });
});
