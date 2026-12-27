import { describe, expect, it } from 'vitest';

import { decodeListCursor, encodeListCursor } from './list-cursor.js';

describe('business-delivery list cursor', () => {
  const POSITION = {
    at: '2030-10-20T00:00:00.000Z',
    id: `exp_${'a'.repeat(40)}`
  };
  const raw = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');

  it('round-trips a position as URL-safe text', () => {
    const cursor = encodeListCursor(POSITION);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeListCursor(cursor)).toEqual(POSITION);
  });

  it.each([
    ['not json', Buffer.from('nope').toString('base64url')],
    ['wrong shape', raw({ at: POSITION.at, id: POSITION.id })],
    ['non-UTC time', raw(['2030-10-20', POSITION.id])],
    ['unsafe id', raw([POSITION.at, 'a/b'])],
    ['extra element', raw([POSITION.at, POSITION.id, 'b'])],
    ['padded', `${encodeListCursor(POSITION)}=`],
    ['empty', '']
  ])('rejects %s', (_label, cursor) => {
    expect(() => decodeListCursor(cursor)).toThrow(
      expect.objectContaining({ code: 'INVALID_VALUE' })
    );
  });
});
