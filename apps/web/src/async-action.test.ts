import { describe, expect, it } from 'vitest';

import { latestTurn } from '../public/modules/async-action.js';

describe('latestTurn：同一個位置連續要求時只有最後一次算數', () => {
  it('先要求的後等到，也不會蓋掉後要求的', async () => {
    const turn = latestTurn();
    const host = {};
    const drawn: string[] = [];
    const releases: (() => void)[] = [];
    const draw = async (kind: string) => {
      const isLatest = turn(host);
      await new Promise<void>((resolve) => releases.push(resolve));
      if (isLatest()) drawn.push(kind);
    };
    const first = draw('初診');
    const second = draw('回診');
    releases[1]!();
    await second;
    releases[0]!();
    await first;
    expect(drawn).toEqual(['回診']);
  });

  it('不同位置互不影響', () => {
    const turn = latestTurn();
    const booking = turn({});
    const reschedule = turn({});
    expect([booking(), reschedule()]).toEqual([true, true]);
  });
});
