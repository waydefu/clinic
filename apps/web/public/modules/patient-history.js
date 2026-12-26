// 手機的返回鍵與返回手勢：在預約流程裡先關掉對話框、再一步一步退，不要一按就離開。
// 瀏覽紀錄的第幾格＝第幾步（第一步是進頁面時的那一格），開著的對話框再多一格。
// 只記「第幾格」，不記任何填寫內容。
//
// 畫面往前才補格子。畫面自己退回去（「上一步」、關對話框、約好了）時不動瀏覽紀錄，
// 多出來的格子等客人真的按返回再跳過：history.go() 是非同步的，畫面一換就呼叫，會
// 打斷客人緊接著點的連結。
const DEPTH = 'bookingDepth';
const RESULT = 'result';

// 第二步起的葉蔭與樹：第一步用不到，跟著這個模組一起到，不佔首屏。沒下載到只是少了裝飾。
const brand = document.createElement('link');
brand.rel = 'stylesheet';
brand.href = '../patient-brand.css';
document.head.append(brand);

// 送出後結果不明時只留「重試」（patient-app.js 標上 data-only）。客人改了內容或時段，
// 就把「送出預約」還給他；訊息換掉時按鈕跟著消失，本來就會還。
for (const [type, where] of [
  ['input', '#patient-booking-form'],
  ['click', '[data-patient-slot]']
])
  document.addEventListener(type, ({ target }) => {
    if (target instanceof Element && target.closest(where))
      document.querySelector('[data-only]')?.removeAttribute('data-only');
  });

// 送出後有漏填：表單上緣寫「還差 N 項」，和紅字一樣多，補好一項就少一項。不設成
// 會自動唸的區塊：「尚未送出」那句已經唸過。
const form = document.querySelector('#patient-booking-form');
const left = document.createElement('p');
left.className = 'patient-left';
// 按過送出的人回到送出鈕時，看得到要補的是哪幾項。
const lacks = document.createElement('p');
lacks.className = 'patient-lacks';
// 鍵是錯誤訊息 id 的第二段。
const NAMES = {
  name: '姓名',
  nationality: '國籍',
  phone: '電話',
  birth: '生日',
  confirmation: '勾選框'
};
// 按過送出才列；表單重設就從頭算。
let asked = false;
const countLeft = () => {
  const errors = [
    // 走回診時身分那一塊整個收著：裡面的紅字看不到，不算。
    ...form.querySelectorAll(
      '.field-error:not([hidden], #patient-identity-section[hidden] *)'
    )
  ];
  if (errors.length === 0) {
    left.remove();
    lacks.remove();
  } else {
    left.textContent = `還差 ${errors.length} 項`;
    const last = errors.length - 1;
    const words = errors.map(
      ({ id }, at) => NAMES[id.split('-')[1]] + (at < last ? '、' : '')
    );
    // 一項一塊：放不下就整項換行，「生日」不拆成兩行。
    lacks.replaceChildren(
      '要補：',
      ...words.flatMap((word) => {
        const item = document.createElement('span');
        item.className = 'hold';
        item.textContent = word;
        return [document.createElement('wbr'), item];
      })
    );
    // 補完或改走回診時拿掉了：又有漏的（再選回初診）就放回去。
    if (asked && !left.isConnected) {
      form.before(left);
      document.querySelector('#patient-submit-status').after(lacks);
    }
  }
};
form.addEventListener('submit', () => {
  asked = true;
  countLeft();
});
form.addEventListener('reset', () => {
  asked = false;
});
new MutationObserver(countLeft).observe(form, {
  attributeFilter: ['hidden'],
  subtree: true
});

/**
 * @param {{ allow: (step: number) => boolean, show: (step: number) => void }} options
 *   `allow`：現在可不可以換到這一步；`show`：換到這一步
 * @returns {() => void} 畫面換步驟之後呼叫，讓瀏覽紀錄跟上
 */
export function followSteps({ allow, show }) {
  // 自己呼叫 history.go() 之後，到達前的這段時間；值是到了之後要做的事。
  let arrive;
  const base = location.hash;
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
    if (arrive !== undefined) return;
    if (current() === undefined) mark(position);
    while (current() < shown() + dialogs().length)
      history.pushState({ [DEPTH]: current() + 1 }, '');
    position = current();
  }

  function travel(delta, then = follow) {
    if (delta === 0) return then();
    arrive = then;
    history.go(delta);
  }

  function goBack(to) {
    const open = [...dialogs()].at(-1);
    if (open !== undefined) {
      open.close('cancel');
      travel(Math.max(0, shown() + dialogs().length - to));
    } else if (flowStep() === RESULT || shown() === 1)
      // 要離開：先回到第一格，再退一頁。一次跳過去的話，前面沒有頁時會整個沒反應。
      travel(1 - to, () => history.back());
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
    if (to === undefined) {
      // 頁內連結（跳至預約內容、日曆 App 沒裝時的標記）多出來的一格：畫面沒有換，
      // 退掉它，返回鍵才不會有一下沒反應。同一個標記再按一次是取代，沒有多一格。
      if (location.hash === base) mark(position);
      else travel(-1);
    } else if (arrive !== undefined) {
      const then = arrive;
      arrive = undefined;
      position = to;
      then();
    } else {
      if (to < position) goBack(to);
      else if (to > position) {
        if (flowStep() !== RESULT && dialogs().length === 0 && allow(to))
          show(to);
        else travel(position - to);
      }
      if (arrive === undefined) position = to;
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
