import { readFileSync, readdirSync } from 'node:fs';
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

// 沒做成的那一句要說得出是哪一位：同時在做兩位時，「這位患者」「這筆資料」分不出說的是誰。
describe('對一筆預約或一位客人做的動作', () => {
  const MODULES = new URL('../public/', import.meta.url);
  const sources = readdirSync(MODULES, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.js') && !file.startsWith('vendor'))
    .map((file) => ({
      file,
      source: readFileSync(new URL(file, MODULES), 'utf8')
    }));
  /** 送到哪裡算是對一筆預約或一位客人做的。 */
  const TO_ONE =
    /\/bookings\/\$\{|\/follow-ups\/\$\{|\/case-assignments|saveAndBook\(|reassignContact\(|await action\(\)|save\(seenNotes\)/;
  /** 自己已經逐筆寫了名字的。 */
  const NAMED = ['正在${verb} ${ids.length} 筆預約，請稍候。'];

  /** 每一處 `runUiAction({ … })`，照括號切到結尾。 */
  const calls = sources
    .filter(({ file }) => !file.includes('patient-'))
    .flatMap(({ file, source }) =>
      [...source.matchAll(/runUiAction\(\{/g)].map(({ index }) => {
        let depth = 0;
        let end = index + 'runUiAction('.length;
        do {
          if (source[end] === '{') depth += 1;
          if (source[end] === '}') depth -= 1;
          end += 1;
        } while (depth > 0);
        return { file, text: source.slice(index, end) };
      })
    );

  it('每一處都傳了 about', () => {
    const toOne = calls.filter(
      ({ text }) =>
        TO_ONE.test(text) && !NAMED.some((known) => text.includes(known))
    );
    // 少了就是這條測試自己找不到了；以後多了不會紅。
    expect(toOne.length).toBeGreaterThanOrEqual(14);
    // 備註自己接名字（別人先改了的那一句要用冒號），其他都用 about。
    expect(
      toOne
        .filter(({ text }) => !/\babout\b|named\(who, said/.test(text))
        .map(({ file, text }) => `${file}：${text.slice(0, 120)}`)
    ).toEqual([]);
  });
});
