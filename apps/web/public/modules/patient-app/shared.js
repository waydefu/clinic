// 預約頁各個小檔共用的東西。載入時就取值的寫成 PURE，規則見 scripts/web-merge.mjs。

const elements = /* @__PURE__ */ (() =>
  Object.fromEntries(
    [...document.querySelectorAll('[id]')].map((element) => [
      element.id,
      element
    ])
  ))();

export { elements };
