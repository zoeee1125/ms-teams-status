# Teams 狀態設定

純前端 SPA（Vite + MSAL.js），部署在 Cloudflare Pages。使用者以 Microsoft 帳號登入後，
透過 Microsoft Graph `setUserPreferredPresence` 設定 Teams 狀態（可用 / 忙碌 / 請勿打擾 / 馬上回來 / 離開 / 顯示為離線），
也可清除手動狀態。沒有後端、不儲存任何 token（MSAL 存在 sessionStorage）。

## 1. 建立 Entra ID 應用程式

1. Entra 系統管理中心 → 應用程式註冊 → 新增註冊
2. 支援的帳戶類型依需求選擇（組織內 / 任何組織）
3. 平台設定 → **單頁應用程式 (SPA)**，Redirect URI 加入：
   - `http://localhost:5173`
   - `https://<你的專案>.pages.dev`（及自訂網域）
4. API 權限 → Microsoft Graph → **委派**權限：`User.Read`、`Presence.Read`、`Presence.ReadWrite`
   （皆可由使用者自行同意；若租用戶限制同意，需管理員同意）
5. 記下「應用程式 (用戶端) 識別碼」與「目錄 (租用戶) 識別碼」

## 2. 本機執行

```powershell
copy .env.example .env   # 填入 VITE_CLIENT_ID / VITE_TENANT_ID
npm install
npm run dev
```

## 3. 部署到 Cloudflare Pages

```powershell
npx wrangler login
$env:VITE_CLIENT_ID = "<client id>"
$env:VITE_TENANT_ID = "<tenant id 或 common>"
npm run deploy
```

或在 Cloudflare 儀表板連接 Git repo：Build command `npm run build`、Output `dist`，
並在環境變數設定 `VITE_CLIENT_ID`、`VITE_TENANT_ID`。

## 排程

指定星期、開始與結束時間及狀態，時段結束後回到自動偵測。

- 排程在瀏覽器執行，**頁面必須保持開啟**；登入過期時頁面會顯示「重新登入」按鈕。
- 不支援跨午夜；時段至少 5 分鐘，剩餘不足 5 分鐘時不套用。
- 套用失敗時每 5 分鐘重試，每天最多 3 次。

## 注意

- Cloudflare 的預覽網址（`<hash>.<專案>.pages.dev`）未登錄為 Redirect URI，無法登入；請用正式網址。
- 手動狀態有持續時間（預設 8 小時），到期後 Teams 會回到自動偵測。
- 「顯示為離線」對應 Graph 的 `Offline` / `OffWork`。
- 未使用 Teams 網頁版內部 API（`/ups/.../forceavailability`）；該 API 未公開且需 Teams 自己的 token。
