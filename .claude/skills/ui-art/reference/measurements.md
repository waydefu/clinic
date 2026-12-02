# Measurement snippets

From section 10 of `docs/design/art-layout-standard.md`.

在瀏覽器分頁裡執行。這些是起點，結果一定要對照截圖。

可點區域（不是元素外框；先把元素捲進視窗）：

```js
function hitBox(el, pad = 30, step = 2) {
  const r = el.getBoundingClientRect();
  const owns = (n) => n && (n === el || el.contains(n) || n.closest?.('label')?.control === el);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let y = r.top - pad; y <= r.bottom + pad; y += step)
    for (let x = r.left - pad; x <= r.right + pad; x += step)
      if (owns(document.elementFromPoint(x, y))) {
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
      }
  return { w: x1 - x0 + step, h: y1 - y0 + step };
}
```

行數、最後一行寬度、行高（給 ART-T2、T6、T7）：

```js
function lineStats(el) {
  const range = document.createRange(); range.selectNodeContents(el);
  const lines = [];
  for (const r of range.getClientRects()) {
    if (!r.width) continue;
    const l = lines.find((l) => Math.abs(l.top - r.top) < 2);
    if (l) { l.left = Math.min(l.left, r.left); l.right = Math.max(l.right, r.right); }
    else lines.push({ top: r.top, left: r.left, right: r.right });
  }
  lines.sort((a, b) => a.top - b.top);
  const cs = getComputedStyle(el), fs = parseFloat(cs.fontSize);
  return { lines: lines.length, lastLineEm: (lines.at(-1).right - lines.at(-1).left) / fs,
    widestEm: Math.max(...lines.map((l) => l.right - l.left)) / fs,
    lineHeight: parseFloat(cs.lineHeight) / fs, tracking: parseFloat(cs.letterSpacing) / fs || 0 };
}
```

同時釘住的總高（先捲動至少 200px 再量；跳過移出畫面的略過連結）：

```js
function stuckStack() {
  const vh = visualViewport.height, top = [], bottom = [];
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el);
    if (cs.position !== 'sticky' && cs.position !== 'fixed') continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || r.bottom <= 0 || r.top >= vh || cs.visibility === 'hidden') continue;
    const t = parseFloat(cs.top), b = parseFloat(cs.bottom);
    if (cs.position === 'fixed' ? r.top < vh / 2 : Math.abs(r.top - t) < 1) top.push([r.top, r.bottom, el]);
    else if (cs.position === 'fixed' || Math.abs(vh - r.bottom - b) < 1) bottom.push([r.top, r.bottom, el]);
  }
  const span = (a) => a.length ? Math.max(...a.map((x) => x[1])) - Math.min(...a.map((x) => x[0])) : 0;
  return { layersTop: top.length, px: span(top) + span(bottom), share: (span(top) + span(bottom)) / vh };
}
```

其他量法：整頁橫向溢出是 `documentElement.scrollWidth - clientWidth`，並列出右緣超出視窗的元素；對比沿用上一輪輔助程式的函式（往上找有效底色、處理透明度）；元件簽章用 `getComputedStyle` 取 3 個以上實例比對；鍵盤遮蓋替身是把 `0.55 × 視窗高` 當成可用高度，對每個輸入欄 `focus()` 後 `scrollIntoView({ block: 'start' })` 再量。

Limits: the keyboard stand-in is not a real keyboard, and the root-font-size 200% method does not replace a device check; both are `JUDGE` evidence at best.
