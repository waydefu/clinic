// 工作臺各個小檔共用的東西。載入時就取值的寫成 PURE，規則見 scripts/web-merge.mjs。

// 工作臺的標記與樣式直接寫在 index.html 裡，不再於執行期 fetch 一份 shell
// 再抽換 document.body。那個做法多一次往返、會讓畫面從假骨架跳成真介面，
// 而且是先前 CSP 事故的成因（connect-src 少了 'self' 就整頁掛掉）。
const elements = /* @__PURE__ */ (() =>
  Object.fromEntries(
    [...document.querySelectorAll('[id]')].map((element) => [
      element.id,
      element
    ])
  ))();

let state;
// 線上才有的諮詢師與注意標記畫面（modules/consultant-ui.js）。
let extras;
// 展開的預約卡片（appointment-card.js）第一次按名字才載入，不佔工作臺首次傳輸量。
let cardModule;

// 今天、找預約與本週；展開的卡片在列裡面，所以三處共用同一組事件。
const rowLists = /* @__PURE__ */ (() => [
  elements['today-list'],
  elements.appointments,
  elements['week-view']
])();

/** 剛處理完的那幾筆亮一下：改期會換位置，看得出它現在在哪裡。 */
let flashing = [];
function paintFlash() {
  for (const id of flashing)
    for (const list of rowLists)
      list
        .querySelector(`[data-appointment-card="${CSS.escape(id)}"]`)
        ?.classList.add('is-flash');
}

// 只畫目前看得到的面板：資料一更新全部重畫，等於每次都白做看不到的工作；
// 換到某個面板時再畫，畫的就是最新的資料。
let activePanel = 'overview';

// 匯入的值不能直接改，別的檔要改就呼叫這些。
const setState = (value) => {
  state = value;
};
const setFlashing = (value) => {
  flashing = value;
};
const setActivePanel = (value) => {
  activePanel = value;
};
const setExtras = (value) => {
  extras = value;
};
const setCardModule = (value) => {
  cardModule = value;
};

export {
  elements,
  state,
  activePanel,
  extras,
  paintFlash,
  cardModule,
  rowLists,
  flashing,
  setState,
  setFlashing,
  setActivePanel,
  setExtras,
  setCardModule
};
