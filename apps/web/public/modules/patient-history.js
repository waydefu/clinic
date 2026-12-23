// 手機的返回鍵與返回手勢：在預約流程裡先關掉對話框、再一步一步退，不要一按就離開。
// 瀏覽紀錄的第幾格＝第幾步（第一步是進頁面時的那一格），開著的對話框再多一格。
// 只記「第幾格」，不記任何填寫內容。
//
// 畫面往前才補格子。畫面自己退回去（「上一步」、關對話框、約好了）時不動瀏覽紀錄，
// 多出來的格子等客人真的按返回再跳過：history.go() 是非同步的，畫面一換就呼叫，會
// 打斷客人緊接著點的連結。
const DEPTH = 'bookingDepth';
const RESULT = 'result';

/**
 * @param {{ allow: (step: number) => boolean, show: (step: number) => void }} options
 *   `allow`：現在可不可以換到這一步；`show`：換到這一步
 * @returns {() => void} 畫面換步驟之後呼叫，讓瀏覽紀錄跟上
 */
export function followSteps({ allow, show }) {
  // 自己呼叫 history.go() 之後，到達前的這段時間。
  let moving;
  let position = 1;

  const flowStep = () => document.body.dataset.bookingFlowStep;
  // 完成頁算第一格：再返回就離開，不會退回已經送出的表單。
  const shown = () => (flowStep() === RESULT ? 1 : Number(flowStep()));
  const dialogs = () =>
    /** @type {NodeListOf<HTMLDialogElement>} */ (
      document.querySelectorAll('dialog[open]')
    );
  const current = () => history.state?.[DEPTH];
  const mark = (depth) =>
    history.replaceState({ ...history.state, [DEPTH]: depth }, '');

  function follow() {
    if (moving !== undefined) return;
    if (current() === undefined) mark(position);
    while (current() < shown() + dialogs().length)
      history.pushState({ [DEPTH]: current() + 1 }, '');
    position = current();
  }

  function travel(delta) {
    if (delta === 0) return;
    moving = setTimeout(() => {
      moving = undefined;
      // 沒有上一頁可以離開：退到第一格，下一次返回就由瀏覽器處理。
      if (delta < 0 && current() > 1) travel(1 - current());
    }, 500);
    history.go(delta);
  }

  function goBack(to) {
    const open = [...dialogs()].at(-1);
    if (open !== undefined) {
      open.close('cancel');
      travel(Math.max(0, shown() + dialogs().length - to));
    } else if (flowStep() === RESULT || shown() === 1) travel(-to);
    else {
      const step = Math.min(to, shown() - 1);
      if (!allow(step)) travel(position - to);
      else {
        show(step);
        travel(step - to);
      }
    }
  }

  window.addEventListener('popstate', () => {
    const to = current();
    if (moving !== undefined) {
      clearTimeout(moving);
      moving = undefined;
      follow();
    }
    // 頁內連結（跳至預約內容、日曆 App 沒裝時的標記）新增的那一格：畫面沒有換。
    else if (to === undefined) mark(position);
    else {
      if (to < position) goBack(to);
      else if (to > position) {
        if (flowStep() !== RESULT && dialogs().length === 0 && allow(to))
          show(to);
        else travel(position - to);
      }
      if (moving === undefined) position = to;
    }
  });

  // 換步驟時畫面自己會捲到對的位置，不要瀏覽器再捲一次。
  history.scrollRestoration = 'manual';
  // 對話框可能是任何模組開的，看屬性就好，不必每個都來通知。
  new MutationObserver(follow).observe(document.body, {
    attributeFilter: ['open'],
    subtree: true
  });
  follow();
  return follow;
}
