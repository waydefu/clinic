import { describe, expect, it } from 'vitest';

import {
  firestoreDatabaseId,
  INVALID_FIRESTORE_DATABASE_ID
} from './firestore-database.node.js';

describe('firestoreDatabaseId', () => {
  it.each([undefined, '', '(default)'])(
    'opens the default database for %j',
    (configured) => {
      expect(firestoreDatabaseId(configured)).toBe('(default)');
    }
  );

  it.each(['restore-20261227', 'abcd', `a${'b'.repeat(62)}`])(
    'opens the named database %s',
    (configured) => {
      expect(firestoreDatabaseId(configured)).toBe(configured);
    }
  );

  it.each([
    ' ',
    'restore-20261227 ',
    'abc',
    `a${'b'.repeat(63)}`,
    'Restore-20261227',
    '20261227-restore',
    'restore-',
    'restore_20261227',
    'default)',
    'projects/synthetic/databases/restore',
    'f47ac10b-58cc-4372-a567-0e02b2c3d479'
  ])('refuses %j instead of falling back to the default', (configured) => {
    expect(() => firestoreDatabaseId(configured)).toThrow(
      INVALID_FIRESTORE_DATABASE_ID
    );
  });

  it('does not repeat the value, which may have been pasted by mistake', () => {
    expect(() => firestoreDatabaseId('Synthetic_Mistake')).toThrow(
      expect.not.objectContaining({
        message: expect.stringContaining('Synthetic_Mistake') as string
      })
    );
  });
});
