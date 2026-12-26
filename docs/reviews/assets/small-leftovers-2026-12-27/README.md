# 以前記下的小瑕疵：三個 PR 的驗收截圖（2026-12-27）

| 資料夾 | 畫面 | 拍的版本 |
| --- | --- | --- |
| `booking` | 客人預約頁 | `3ff995cf82e24bdf84cf8e5e8e84286cda930faf` |
| `workbench` | 員工工作臺、用量與匯出頁 | `208c635645d4e3f5f63927220577e51afbd6eacc` |
| `calendar` | 日曆審核 | `679c2f0f827e13383713c20160cab75b39d5a0f6` |

- 檔名：畫面－寬度－主題。390 與 1280 各拍三個主題；320、1024 與文字放大 200% 只拍淺色。
- 太長的頁面由上往下分成幾段。兩倍解析度。
- 姓名、電話、預約都是合成資料。
- 「改期確認」和「改期完成」走的是兩次不同的操作，日期不一樣是正常的。

重拍：`tests/ui-screenshots/small-leftovers.spec.ts`（`SHOT_PART` 選 booking、workbench 或 calendar）、`tests/ui-screenshots/ink_tint.py`。
