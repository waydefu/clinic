// 送出途中清單重畫，畫面上換成新的一顆：那一顆也要是「處理中」，不能再按一次。
import { elements } from './shared.js';
import { dataMarks } from '../press.js';

const marks = (node) => dataMarks(node, /^data-busy$/);

/**
 * 畫面上做同一件事的按鈕（重畫後的、別頁同一筆的）一起停用、換成 `label`，之後每次重畫都
 * 再看一次。用按鈕自己和所在表單、名單那一列的 data-* 找；都沒有的是固定的按鈕，不會被換掉。
 * 回傳的函式＝結束了：字和能不能按都放回原本的樣子，並回傳還在畫面上的那幾顆。
 */
export function keepBusy(control, label) {
  const own = marks(control);
  const scope = marks(control?.closest('form, [data-contact-row]'));
  if (!own && !scope) return () => [];
  // 取消、加上注意這幾張表單自己沒寫是哪一筆：加上所在的那一列，才不會鎖到別人的。自己寫了的
  // 不加：回診頁同一筆的那一顆不在這種列裡。
  const card = marks(control.closest('[data-appointment-card]')).match(
    /\[data-appointment-card(=[^\]]+\])/
  );
  const row = card && !own.includes(card[1]) ? `${card[0]} ` : '';
  const same = `${row}${scope} ${control.localName}${own || '[type="submit"]'}`;
  const locked = new Map();
  const lock = () => {
    for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (
      elements['main-content'].querySelectorAll(same)
    )) {
      if (button === control || locked.has(button)) continue;
      locked.set(button, [button.disabled, [...button.childNodes]]);
      button.disabled = true;
      button.textContent = label;
    }
  };
  lock();
  // 重畫完、畫面還沒更新以前就會叫到：看不到、也按不到原本那個樣子。
  const watching = new MutationObserver(lock);
  watching.observe(elements['main-content'], {
    childList: true,
    subtree: true
  });
  return () => {
    watching.disconnect();
    for (const [button, [disabled, nodes]] of locked) {
      button.disabled = disabled;
      button.replaceChildren(...nodes);
    }
    return [...locked.keys()].filter((button) => button.isConnected);
  };
}
