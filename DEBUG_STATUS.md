# 除錯狀態紀錄（2026-06-08）

## 目前已完成
- config.gs 填入正確 groupId：`C2d3cc09b9ddfde3b425087aedb736b9a` → '測試'（BBQ 群組用來測試）
- Code.gs 新增 `getLastUnknownGroupId()` 與 PropertiesService 存 groupId 功能
- LINE Developers：Use webhook ✅、Allow bot to join group chats ✅
- 部署版本：版本 2（網頁應用程式）

## 問題症狀
- 在 BBQ 群組傳學號（B11234567）+ 影片（16.9MB）後，Bot 完全沒有回應
- Google Drive 沒有「測試」資料夾
- 試算表沒有「測試」分頁

## 尚未確認的關鍵問題（下次先查這兩個）

### 問題 1：9:37 PM 之後有沒有新的 doPost 執行記錄？
- Apps Script → 左側時鐘圖示（執行項目）
- 看有沒有 2026年6月8日 下午9:37 之後的 doPost 記錄
- **有** → webhook 有觸到，錯誤在 saveVideo 內部
- **沒有** → webhook 沒收到，是部署 URL 問題

### 問題 2：重新部署時是「更新現有部署」還是「建立新部署」？
- 如果建立了新部署 → 新 URL 跟 LINE Developers 設定的 Webhook URL 對不上
- 修法：LINE Developers → Webhook URL 改成新的部署 URL

## 下次繼續步驟

1. 確認執行記錄有無 9:37 PM 之後的 doPost
2. 如果沒有 → 去 LINE Developers 確認 Webhook URL 是否跟 Apps Script 部署 URL 一致
3. 如果有 → 在 saveVideo 的 catch 加這行，重新部署後再測試：
   ```javascript
   PropertiesService.getScriptProperties().setProperty('lastError', err.message);
   ```
   然後手動執行 `getLastError()` 看錯誤訊息

4. 測試完整流程確認後，把 COURSE_MAP 改為真正的課程群組 groupId

## 注意事項
- Auto-reply messages 在 LINE Official Account Manager 還是 Enabled，可能干擾 Bot，建議關閉
- BBQ 群組（`C2d3cc09b9ddfde3b425087aedb736b9a`）只是測試用，正式課程要換成真正的群組
