import { expect, type Locator } from '@playwright/test';

/** 怎麼按一個按鈕。共用步驟沒有指定時，就是 Playwright 的點擊。 */
export type Tap = (target: Locator) => Promise<void>;
export const click: Tap = (target) => target.click();

/**
 * 按下去，但不等按鈕連續兩格不動。Playwright 的點擊會等；CI 的 WebKit 慢的時候，等這
 * 兩格的中位數是 0.4 秒，占點擊時間的八成。一條測試按十幾次，就離 30 秒很近。
 *
 * 其他檢查照舊：沒停用、看得到、正中央沒被蓋住，最多等 5 秒。檢查和按下是同一個 task，
 * 不會按空。事件照滑鼠的順序送：產品從 `mousedown` 起算「按著」，`detail` 是 0 會當成鍵盤。
 *
 * 測不到的：按下到放開之間版面移動。真的滑鼠那一下會落空，`press` 照樣送出。所以只用在
 * 走到要驗的畫面之前的準備步驟；要驗的那一下，以及每個流程至少一條測試，用真的滑鼠。
 * 要量畫面的也用真的滑鼠：整頁沒有真的點過，瀏覽器會替程式移過去的焦點畫出焦點框。
 */
export const press: Tap = (target) =>
  expect
    .poll(
      () =>
        target.evaluate((node) => {
          const button = node as HTMLElement;
          if (
            button.matches(':disabled') ||
            button.closest('[aria-disabled="true"]') !== null
          )
            return '停用中';
          const middle = () => {
            const box = button.getBoundingClientRect();
            return {
              clientX: box.x + box.width / 2,
              clientY: box.y + box.height / 2
            };
          };
          const reachable = () => {
            const { clientX, clientY } = middle();
            return button.contains(document.elementFromPoint(clientX, clientY));
          };
          if (!reachable())
            button.scrollIntoView({ block: 'center', behavior: 'instant' });
          if (!reachable()) return '看不到，或被蓋住';
          const mouse = {
            ...middle(),
            bubbles: true,
            cancelable: true,
            composed: true,
            view: window,
            detail: 1
          };
          const pointer = { ...mouse, pointerId: 1, pointerType: 'mouse' };
          button.dispatchEvent(new PointerEvent('pointerdown', pointer));
          if (button.dispatchEvent(new MouseEvent('mousedown', mouse)))
            button.focus({ preventScroll: true });
          button.dispatchEvent(new PointerEvent('pointerup', pointer));
          button.dispatchEvent(new MouseEvent('mouseup', mouse));
          button.dispatchEvent(new MouseEvent('click', mouse));
          return '按了';
        }),
      { intervals: [20, 50, 100] }
    )
    .toBe('按了');

/** 勾起來。沒有指定按法就是 `check()`；指定了也一樣：已經勾著不按，按完要真的勾著。 */
export async function tick(box: Locator, tap: Tap = click): Promise<void> {
  if (tap === click) return box.check();
  if (!(await box.isChecked())) await tap(box);
  await expect(box).toBeChecked();
}
