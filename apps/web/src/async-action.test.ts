import { describe, expect, it } from 'vitest';

import {
  latestTurn,
  runPendingAction
} from '../public/modules/async-action.js';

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

describe('runPendingAction：按鈕裡的圖示在結束後放回去', () => {
  for (const [name, action, ok] of [
    ['成功', () => Promise.resolve(), true],
    ['失敗', () => Promise.reject(new Error('伺服器拒絕')), false]
  ] as const)
    it(name, async () => {
      const icon = { tag: 'svg' };
      const label = { data: '刪除紀錄' };
      let nodes: unknown[] = [icon, label];
      const control = {
        disabled: false,
        dataset: {} as Record<string, string>,
        get childNodes() {
          return nodes;
        },
        set textContent(value: string) {
          nodes = [{ data: value }];
        },
        replaceChildren(...next: unknown[]) {
          nodes = next;
        }
      };
      const running = runPendingAction({
        control,
        pendingLabel: '處理中…',
        action
      });
      expect(nodes).toEqual([{ data: '處理中…' }]);
      expect((await running).ok).toBe(ok);
      expect(nodes).toEqual([icon, label]);
    });
});
