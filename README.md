# Teams 狀態設定

Cloudflare Workers 應用程式：使用者以公司 Microsoft 帳號登入後，透過 Microsoft Graph
`setUserPreferredPresence` 設定 Teams 狀態，並可建立排程，由 Cron Trigger 每分鐘執行，不需開著網頁。

- 每位使用者自行授權（委派權限），後端只能改授權者本人的狀態。
- refresh token 以 AES-GCM 加密後存在 D1；瀏覽器只持有 HttpOnly session cookie。
- 「登出」只結束瀏覽器登入，**排程會繼續執行**；要停止並刪除資料請按「撤銷授權並刪除我的資料」。

## 1. Entra ID 應用程式

1. 應用程式註冊（單一租用戶）
2. 驗證 → 新增平台 → **Web**（不是 SPA），Redirect URI：
   - `https://teams-status.<你的子網域>.workers.dev/auth/callback`
   - `http://localhost:8787/auth/callback`
3. API 權限 → Microsoft Graph → 委派：`User.Read`、`Presence.Read`、`Presence.ReadWrite`、`offline_access`
4. 憑證及祕密 → 新增用戶端密碼，複製「值」。**密碼到期前要換新，否則排程會停止。**

## 2. Secrets

```powershell
npx wrangler@4 secret put CLIENT_ID
npx wrangler@4 secret put TENANT_ID
npx wrangler@4 secret put CLIENT_SECRET
npx wrangler@4 secret put TOKEN_KEY
```

`TENANT_ID` 必須是租用戶 GUID。`TOKEN_KEY` 是 32 bytes 的 base64url 隨機值，更換後所有人需重新登入。

## 3. 本機執行與測試

```powershell
copy .dev.vars.example .dev.vars   # 填入四個值
npm install
npm test
npm run dev                        # http://localhost:8787
```

本機不會自動觸發 cron，需手動開啟 `http://127.0.0.1:8787/cdn-cgi/handler/scheduled`。

## 4. 部署

```powershell
npx wrangler@4 login
npm run deploy
```

`npm run deploy` 會建置、套用 D1 migrations（含 `0002_renew.sql`）、上傳 Worker。
換帳號部署時，先 `npx wrangler@4 d1 create teams-status` 並更新 `wrangler.jsonc` 的 `database_id`。

## 排程

- 時段內每 2 分鐘重新送出一次，所以你在手機或電腦 Teams 手動改的狀態，最多 2 分鐘內會被排程蓋回來；時段結束後才由你自己決定。網頁上手動設定的狀態同樣會被蓋掉。
- 「可用」排程：先清除偏好狀態，再用 `setPresence`（session presence，`sessionId` 為 CLIENT_ID，每次有效 10 分鐘）保持綠燈。原因：`setUserPreferredPresence` 的「可用」等同手動選可用，Teams 用戶端鎖定或閒置時仍會改成離開。
- session presence 能否蓋過用戶端回報的離開，需實際鎖定電腦驗證；若無效請改用「忙碌」或「請勿打擾」。
- 時段重疊時，開始較晚的排程生效；它結束後，外層排程會在 2 分鐘內重新生效。
- 每分鐘最多送出 10 條排程，超過的下一分鐘處理。
- 以建立排程時瀏覽器的時區計算；時段結束後 Teams 回到自動偵測。
- 不支援跨午夜；時段至少 5 分鐘，剩餘不足 5 分鐘時不套用。
- 套用失敗時每 5 分鐘重試，每天最多 3 次。
- 授權失效（密碼變更、管理員撤銷、長期未使用等）時排程暫停，重新登入即恢復。
- 沒有任何 Teams 用戶端登入時，Teams 仍會顯示離線。
- Workers 免費方案每次執行的對外請求有上限，使用人數多時需分批或升級方案。
