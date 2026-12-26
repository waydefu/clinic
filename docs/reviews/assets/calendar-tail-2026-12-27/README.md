# 日曆審核剩下的瑕疵（waydefu/clinic#1000）

合成資料。拍攝時的程式：`16012f82`（`claude/r17b-calendar-tail` 併入最新 main 之後）。

- 390 與 1280、淺色／深色／護眼：清單、採用 Google 的時間、保留診所的時間、忙碌沒選原因。
- 320：清單、採用確認。390 文字 200%：清單、採用確認（整個確認框）。

重拍：`tests/ui-screenshots/small-leftovers.spec.ts`（`SHOT_PART=calendar`，`-g '清單與確認框|放大'`）、`tests/ui-screenshots/ink_tint.py`。
