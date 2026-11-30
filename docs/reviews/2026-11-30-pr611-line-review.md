# #611（含 #612、#613、#616）逐行審查彙整（2026-11-30）

範圍：main `a9afbdd2` → head `50854088`，137 檔、+9408/−1192。6 個 Haiku 分組逐 hunk 看完，Claude 複核。
各組報告是 Claude 的工作檔，未入庫；重點摘要於下。

**結果**：下列「要修」1～5 項由 Sonnet 修在 #611 分支，CI 綠後合併（#611 最後 head `7c8cda4d`）。合併後 main 的 WebKit 測試仍偶發失敗，由 #635 修好。A 項由負責人決定改用帳號額度，已由 #636 實作。修完的 main 是 `ff0e5a8c`，verify run 46365019309 綠。以上都還沒部署到 C1。

## 要修（已派 Sonnet，推到 #611 分支）
1. 高：`wp-b2-rate-limiter.ts` `authenticateAttempt` 驗證前檢查共用 IP 額度（60 次／分）。診所 Wi-Fi 額度用完時，有效 session 的員工 API 也會 429；`calendar-pilot.guard` 保護的 API 是 #611 新加的擋法。
2. 中：`patient.html` `#booking-fallback` 預設顯示，正常載入時患者會先看到「線上預約暫時無法顯示…請直接來電」（Claude 已核屬實）。
3. CI：WebKit `internal-test-booking.spec.ts:2546` 發布班表的測試不穩定（run 46354298945），`failOnFlakyTests` 使其變紅。
4. 低：`${pending && 'disabled'}` 輸出 `false`；患者確認頁「（Asia/Taipei）」；business-view「已確認主資料庫無檔案分塊」；retention 測試姓名 `'synthetic'`。
5. 待查：week-view `extra_open` 由取代改併入、未去重，需對齊伺服器規則。

## Claude 複核後判定不是問題
- 班表讀取權限：改回 WP-B5-1A，能讀的角色完全相同。
- 「約好回診後來源列仍顯示」：線上改顯示為一般「已完成到診」，不再列「待安排回診」，符合 #606 目標。
- `mergeServerFollowUps` 忽略本機回診條目：以伺服器為準，合理。
- outbox「required 但未排日期」改為取消既有提醒：仍斷言不投影事件，合理。
- 回診查詢每次都計 IP 額度：那是一般請求額度（60 次／分），不是失敗計次。
- 「第 8 次 429」：審查規則寫錯；登記與程式是 5 次鎖 15 分＋同身分 10 次／15 分，#611 沒改數值。

## 待負責人決定（不擋 #611）
- A：已登入員工的「讀取」在 main 上本來就吃診所 IP 共用額度（appointment、schedule controller 的 `assertRequest`）；#605 之後工作台每次載入最多約 8 個請求。建議改成員工用自己帳號的額度。
- B：`scripts/check-branch-protection.mjs` 新要求 `required_conversation_resolution`，D-013 沒有這一項（RC-04 已延 12 月，暫不影響）。
- C：`reauthentication.ts:44` 重新驗證容許 auth_time 比伺服器晚 60 秒（main 既有），與 session 的嚴格拒絕不一致。

## 開窗加測
- 帶失效回診 session 查詢改回 401（不再當匿名），確認患者端顯示正常。

## 11/30 負責人決定
- A：「改用帳號額度」。員工（manager、front_desk、system_admin）讀取改走新政策 `identified_read`（每人 60 次／分），患者與匿名照舊；已派 Sonnet 開 PR，並寫進決定登記 STAFF-READ-QUOTA-2026-11-30。
- #635（E2E 登入不在開機途中重新載入）已合併，修 main 上 WebKit 發布班表測試的不穩定。
