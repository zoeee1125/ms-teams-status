import { checkKey, open, seal, unb64url } from "./crypto.js";
import { STATUSES } from "../shared/statuses.js";

export const SCOPES = "openid profile offline_access User.Read Presence.Read Presence.ReadWrite";
const GRAPH = "https://graph.microsoft.com/v1.0";

export class AuthRequiredError extends Error {
  constructor() { super("授權已失效，請重新登入"); }
}

export const authority = (env) => `https://login.microsoftonline.com/${env.TENANT_ID}/oauth2/v2.0`;

export async function tokenRequest(env, params) {
  const res = await fetch(`${authority(env)}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.CLIENT_ID,
      client_secret: env.CLIENT_SECRET,
      scope: SCOPES,
      ...params,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (body.error === "invalid_grant" || body.error === "interaction_required") throw new AuthRequiredError();
    // 只回報錯誤代碼，避免把敏感內容寫進記錄
    throw new Error(`token ${res.status} ${body.error ?? ""} ${body.error_codes?.join(",") ?? ""}`);
  }
  return body;
}

// id_token 是伺服器直接向 token 端點以 TLS 取得，這裡只需解析內容
export const idClaims = (idToken) =>
  JSON.parse(new TextDecoder().decode(unb64url(idToken.split(".")[1])));

export const sealRefreshToken = (env, oid, token) => seal(env.TOKEN_KEY, `refresh:${oid}`, token);

// 解不開（TOKEN_KEY 遺失或更換）視同需要重新登入
const unseal = (env, purpose, sealed) =>
  open(env.TOKEN_KEY, purpose, sealed).catch(() => { throw new AuthRequiredError(); });

export async function accessTokenFor(env, oid) {
  const user = await env.DB.prepare(
    "SELECT refresh_token, needs_login, access_token, access_expires FROM users WHERE oid = ?").bind(oid).first();
  if (!user || user.needs_login) throw new AuthRequiredError();
  await checkKey(env.TOKEN_KEY); // 設定錯誤不可把使用者標成需要重新登入
  try {
    // 快取 access token，避免每個請求都換權杖並寫入 D1
    if (user.access_token && user.access_expires > Date.now() + 60_000) {
      return await unseal(env, `access:${oid}`, user.access_token);
    }
    const refresh = await unseal(env, `refresh:${oid}`, user.refresh_token);
    const t = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: refresh });
    // 只在期間沒有重新登入時寫回
    await env.DB.prepare(
      `UPDATE users SET refresh_token = ?, access_token = ?, access_expires = ?, updated_at = ?
       WHERE oid = ? AND refresh_token = ?`)
      .bind(
        t.refresh_token ? await sealRefreshToken(env, oid, t.refresh_token) : user.refresh_token,
        await seal(env.TOKEN_KEY, `access:${oid}`, t.access_token),
        Date.now() + (t.expires_in ?? 0) * 1000, Date.now(), oid, user.refresh_token)
      .run();
    return t.access_token;
  } catch (e) {
    if (e instanceof AuthRequiredError) {
      // 舊權杖的失敗不可蓋掉剛完成的重新登入
      await env.DB.prepare("UPDATE users SET needs_login = 1 WHERE oid = ? AND refresh_token = ?")
        .bind(oid, user.refresh_token).run();
    }
    throw e;
  }
}

async function graph(token, path, body) {
  const res = await fetch(GRAPH + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    let code = "";
    try { code = JSON.parse(text).error?.code ?? ""; } catch {}
    throw new Error(`Graph ${res.status} ${code}`.trim());
  }
  return text ? JSON.parse(text) : null;
}

export const getPresence = (token) => graph(token, "/me/presence");

export const clearPresence = (token) => graph(token, "/me/presence/clearUserPreferredPresence", {});

export function setPresence(token, availability, expirationDuration) {
  const s = STATUSES.find((x) => x.availability === availability);
  return graph(token, "/me/presence/setUserPreferredPresence", {
    availability: s.availability,
    activity: s.activity,
    expirationDuration,
  });
}

// Teams 用戶端鎖定／閒置時會把「偏好狀態：可用」改成離開；
// session presence 是另一條通道（sessionId = 應用程式 ID），可和用戶端的狀態一起計算，需定期續期（5 分鐘～4 小時）
export function setSessionPresence(token, env, availability, expirationDuration) {
  const s = STATUSES.find((x) => x.availability === availability);
  return graph(token, "/me/presence/setPresence", {
    sessionId: env.CLIENT_ID,
    availability: s.availability,
    activity: s.activity,
    expirationDuration,
  });
}

export const clearSessionPresence = (token, env) =>
  graph(token, "/me/presence/clearPresence", { sessionId: env.CLIENT_ID });

// 排程送出的狀態；會蓋掉使用者在其他裝置手動設定的狀態。
// 「可用」：先清除偏好狀態（否則 Teams 用戶端鎖定時會把偏好的「可用」改成離開），再用 session presence 保持綠燈；
// 其他狀態：直接設為偏好狀態，持續到時段結束。
export async function applyPresence(token, env, availability, remainingMinutes) {
  if (availability !== "Available") return setPresence(token, availability, `PT${remainingMinutes}M`);
  await clearPresence(token);
  return setSessionPresence(token, env, availability, `PT${Math.min(remainingMinutes, 10)}M`);
}
