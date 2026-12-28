import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportStuckTab } from '../tests/e2e/support/stuck-tab.ts';

const NEVER = new Promise(() => {});
const FAST = { answer: 20, browser: 20, watch: 1 };

/** `alive`：每次問分頁有沒有回答；用完就照最後一個。 */
async function report({
  alive = [false],
  stop = async () => ({}),
  connect = async () => ({ send: async () => ({ processInfo: [] }) }),
  status = 'timedOut'
} = {}) {
  const said = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const answers = [...alive];
  const stopped = vi.fn(stop);
  const page = {
    isClosed: () => false,
    context: () => ({ browser: () => ({ newBrowserCDPSession: connect }) }),
    evaluate: vi.fn(() => {
      const now = answers.length > 1 ? answers.shift() : answers[0];
      return now ? Promise.resolve(true) : NEVER;
    })
  };
  await reportStuckTab(
    page,
    { send: stopped },
    { status, titlePath: ['檔', '測試'] },
    FAST
  );
  return { page, stopped, words: said.mock.calls.flat().join('\n') };
}

describe('逾時後看分頁是不是停住了', () => {
  afterEach(() => vi.restoreAllMocks());

  it('沒有逾時就什麼都不問', async () => {
    const { page, words } = await report({ status: 'failed' });
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(words).toBe('');
  });

  it('逾時但分頁還會回答：不印', async () => {
    const { stopped, words } = await report({ alive: [true] });
    expect(stopped).not.toHaveBeenCalled();
    expect(words).toBe('');
  });

  it('叫停之後活過來：是我們的程式', async () => {
    const { words } = await report({ alive: [false, false, true] });
    expect(words).toContain('分頁停住了：檔 › 測試');
    expect(words).toContain('是我們的程式停不下來');
  });

  it('叫停成功也沒有活過來：是瀏覽器自己', async () => {
    const { words } = await report();
    expect(words).toContain('停在瀏覽器自己');
  });

  it.each([
    ['逾時', () => NEVER, '沒有回答'],
    [
      '失敗',
      () => Promise.reject(new Error('Target closed')),
      '失敗：Error: Target closed'
    ]
  ])('叫停%s：寫不知道，不寫停在哪裡', async (_name, stop, why) => {
    const { words } = await report({ stop });
    expect(words).toContain('不知道停在哪裡');
    expect(words).toContain(why);
    expect(words).not.toContain('瀏覽器自己');
    expect(words).not.toContain('我們的程式');
  });

  it('還沒叫停就自己好了：不叫停，也不算到我們的程式頭上', async () => {
    const { stopped, words } = await report({ alive: [false, true] });
    expect(stopped).not.toHaveBeenCalled();
    expect(words).toContain('自己恢復了');
    expect(words).not.toContain('我們的程式');
  });

  it.each([
    ['接不上瀏覽器', () => NEVER],
    ['瀏覽器不回答', async () => ({ send: () => NEVER })]
  ])('%s：照樣印得出結論', async (_name, connect) => {
    const { words } = await report({ connect });
    expect(words).toContain('問不到行程');
    expect(words).toContain('停在瀏覽器自己');
  });
});
