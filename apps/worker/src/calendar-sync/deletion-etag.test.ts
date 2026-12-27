import { describe, expect, it } from 'vitest';

import { deletionEtag, isDeletionEtag } from './deletion-etag.js';

describe('the etag of a deletion that Google listed without one', () => {
  it('differs for every version the event had before', () => {
    const etags = [
      deletionEtag('event_a'),
      deletionEtag('event_a', '"1"'),
      deletionEtag('event_a', '"2"')
    ];
    expect(new Set(etags).size).toBe(3);
    expect(etags.every((etag) => isDeletionEtag(etag, 'event_a'))).toBe(true);
  });

  it.each(['"1"', '', deletionEtag('event_ab'), deletionEtag('event_ab', '1')])(
    'does not take %j for one of the event',
    (etag) => {
      expect(isDeletionEtag(etag, 'event_a')).toBe(false);
    }
  );
});
