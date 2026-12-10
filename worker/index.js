import { open, randomToken, seal, sha256 } from "./crypto.js";
import {
  AuthRequiredError, SCOPES, accessTokenFor, authority, clearPresence, clearSessionPresence, getPresence,
  idClaims, sealRefreshToken, setPresence, tokenRequest,
} from "./microsoft.js";
import { LEASE_MS, RUN_KEEP_MS, inWindow, localClock, pruneRuns, runSchedules } from "./scheduler.js";
import { DURATIONS, MIN_MINUTES, STATUSES, isTime, toMin } from "../shared/statuses.js";

const SESSION_DAYS = 30;
const MAX_SCHEDULES = 50;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
const fail = (status, error) => json({ error }, status);

// ---------- cookie ----------
const secure = (url) => url.protocol === "https:";
const cookieName = (url, name) => (secure(url) ? `__Host-${name}` : name);
const setCookie = (url, name, value, maxAge) =>
  `${cookieName(url, name)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure(url) ? "; Secure" : ""}`;
function getCookie(request, url, name) {
  const prefix = `${cookieName(url, name)}=`;
  const hit = (request.headers.get("Cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(prefix));
  return hit?.slice(prefix.length);
}
const redirect = (location, cookies = []) => {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  cookies.forEach((c) => headers.append("Set-Cookie", c));
  return new Response(null, { status: 302, headers });
};

// ---------- 登入（authorization code + PKCE，機密用戶端） ----------
async function login(env, url) {
  const state = randomToken();
  const verifier = randomToken(48);
  const flow = await seal(env.TOKEN_KEY, "flow", JSON.stringify({ state, verifier, at: Date.now() }));
  const params = new URLSearchParams({
    client_id: env.CLIENT_ID,
    response_type: "code",
    redirect_uri: `${url.origin}/auth/callback`,
    scope: SCOPES,
    state,
    code_challenge: await sha256(verifier),
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  return redirect(`${authority(env)}/authorize?${params}`, [setCookie(url, "flow", flow, 600)]);
}

async function callback(request, env, url) {
  const done = (error) =>
    redirect(`/${error ? `?error=${encodeURIComponent(error)}` : ""}`, [setCookie(url, "flow", "", 0)]);
  let flow;
  try {
    flow = JSON.parse(await open(env.TOKEN_KEY, "flow", getCookie(request, url, "flow")));
  } catch {
    return done("flow");
  }
  const code = url.searchParams.get("code");
  if (!code || url.searchParams.get("state") !== flow.state || Date.now() - flow.at > 600_000) {
    return done(url.searchParams.get("error") ?? "state");
  }

  const tokens = await tokenRequest(env, {
    grant_type: "authorization_code",
    code,
    redirect_uri: `${url.origin}/auth/callback`,
    code_verifier: flow.verifier,
  });
  const claims = idClaims(tokens.id_token);
  if (claims.tid !== env.TENANT_ID || claims.aud !== env.CLIENT_ID || !claims.oid) return done("tenant");
  if (!tokens.refresh_token) return done("offline_access");

  const session = randomToken();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (oid, username, refresh_token, needs_login, updated_at) VALUES (?, ?, ?, 0, ?)
       ON CONFLICT (oid) DO UPDATE SET username = excluded.username, refresh_token = excluded.refresh_token,
         needs_login = 0, access_token = NULL, access_expires = 0, updated_at = excluded.updated_at`)
      .bind(claims.oid, claims.preferred_username ?? claims.oid,
        await sealRefreshToken(env, claims.oid, tokens.refresh_token), Date.now()),
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(Date.now()),
    env.DB.prepare("INSERT INTO sessions (id_hash, oid, expires_at) VALUES (?, ?, ?)")
      .bind(await sha256(session), claims.oid, Date.now() + SESSION_DAYS * 86_400_000),
  ]);
  return redirect("/", [
    setCookie(url, "flow", "", 0),
    setCookie(url, "session", session, SESSION_DAYS * 86_400),
  ]);
}

async function currentUser(request, env, url) {
  const session = getCookie(request, url, "session");
  if (!session) return null;
  return env.DB.prepare(
    `SELECT u.oid, u.username, u.needs_login FROM sessions s JOIN users u ON u.oid = s.oid
     WHERE s.id_hash = ? AND s.expires_at > ?`)
    .bind(await sha256(session), Date.now()).first();
}

// ---------- 排程 ----------
const isZone = (tz) => {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return typeof tz === "string"; } catch { return false; }
};
const isRule = (r) =>
  !!r && isTime(r.start) && isTime(r.end) && toMin(r.end) - toMin(r.start) >= MIN_MINUTES &&
  Array.isArray(r.days) && r.days.length > 0 && r.days.length <= 7 &&
  r.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) &&
  STATUSES.some((s) => s.availability === r.availability) && isZone(r.tz);

async function listSchedules(env, oid) {
  const { results } = await env.DB.prepare("SELECT * FROM schedules WHERE oid = ? ORDER BY start_time, id")
    .bind(oid).all();
  return results.map((r) => ({
    id: r.id, days: JSON.parse(r.days), start: r.start_time, end: r.end_time, availability: r.availability, tz: r.tz,
  }));
}

// 新增或修改後，這位使用者的排程一起重送：同一次執行才排得出「開始較晚的最後生效」
const makeAllDue = (env, oid) =>
  env.DB.prepare("UPDATE schedules SET renew_at = 0 WHERE oid = ?").bind(oid).run();

async function addSchedule(env, oid, r) {
  if (!isRule(r)) return fail(400, "排程格式不正確");
  const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM schedules WHERE oid = ?").bind(oid).first();
  if (n >= MAX_SCHEDULES) return fail(400, `最多 ${MAX_SCHEDULES} 條排程`);
  const days = [...new Set(r.days)].sort();
  await env.DB.prepare(
    "INSERT INTO schedules (id, oid, days, start_time, end_time, availability, tz) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), oid, JSON.stringify(days), r.start, r.end, r.availability, r.tz).run();
  await makeAllDue(env, oid);
  const applied = await runSchedules(env, oid); // 若正在時段內立即套用
  return json({ applied }, 201);
}

// 執行紀錄與排程器心跳（cron 最近一次執行時間）
async function listRuns(env, oid) {
  const { results } = await env.DB.prepare(
    "SELECT ts, availability, span, ok, error FROM runs WHERE oid = ? AND ts > ? ORDER BY ts DESC, id DESC LIMIT 30")
    .bind(oid, Date.now() - RUN_KEEP_MS).all();
  const cron = await env.DB.prepare("SELECT value FROM meta WHERE name = 'last_cron'").first();
  return {
    now: Date.now(), // 以伺服器時間計算排程器多久沒回報，避免受瀏覽器時鐘影響
    cron: cron?.value ?? null,
    runs: results.map((r) => ({ at: r.ts, availability: r.availability, span: r.span, ok: !!r.ok, error: r.error })),
  };
}

// 修改後重新計算：清掉失敗與重試紀錄，若正在新時段內就立即套用
async function updateSchedule(env, oid, id, r) {
  if (!isRule(r)) return fail(400, "排程格式不正確");
  const old = await env.DB.prepare("SELECT * FROM schedules WHERE id = ? AND oid = ?").bind(id, oid).first();
  if (!old) return fail(404, "找不到排程");
  const days = [...new Set(r.days)].sort();
  // 執行中（租約未過期）或剛被改過就不動它：否則舊設定的送出會蓋掉新設定
  const update = await env.DB.prepare(
    `UPDATE schedules SET days = ?, start_time = ?, end_time = ?, availability = ?, tz = ?,
       claimed_at = 0, renew_at = 0, fail_date = NULL, fail_count = 0, retry_at = 0, rev = rev + 1
     WHERE id = ? AND oid = ? AND rev = ? AND claimed_at <= ?`)
    .bind(JSON.stringify(days), r.start, r.end, r.availability, r.tz, id, oid, old.rev, Date.now() - LEASE_MS)
    .run();
  if (!update.meta.changes) return fail(409, "排程正在執行或剛被修改，請稍後重新整理再試");
  await makeAllDue(env, oid);
  await runSchedules(env, oid);

  // 新時段有沒有真的送出，以這條排程自己的紀錄為準
  const now = await env.DB.prepare("SELECT renew_at FROM schedules WHERE id = ?").bind(id).first();
  const applied = now && now.renew_at > 0 ? 1 : 0;
  // 原時段送出的狀態還在生效，而新時段沒有接手：讓使用者決定要不要清除
  const t = localClock(old.tz);
  const sent = old.applied_date === t.today || old.claimed_at > Date.now() - LEASE_MS;
  const active = sent && inWindow(old, t) && !applied;
  return json({ applied, active });
}

async function deleteSchedule(env, oid, id) {
  const r = await env.DB.prepare("DELETE FROM schedules WHERE id = ? AND oid = ? RETURNING *").bind(id, oid).first();
  if (!r) return fail(404, "找不到排程");
  const t = localClock(r.tz);
  const sent = r.applied_date === t.today || r.claimed_at > Date.now() - LEASE_MS; // 含正在送出中
  return json({ active: sent && inWindow(r, t) });
}

// ---------- API ----------
async function api(request, env, url) {
  const method = request.method;
  // CSRF：會改變狀態的請求必須來自本站
  if (method !== "GET" && request.headers.get("Origin") !== url.origin) return fail(403, "來源不符");

  const user = await currentUser(request, env, url);
  if (!user) return fail(401, "尚未登入");
  const { oid } = user;
  const route = `${method} ${url.pathname}`;
  const body = () => request.json().catch(() => null);

  if (route === "GET /api/me") return json({ username: user.username, needsLogin: !!user.needs_login });

  if (route === "POST /api/logout") {
    await env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?")
      .bind(await sha256(getCookie(request, url, "session"))).run();
    return new Response(null, { status: 204, headers: { "Set-Cookie": setCookie(url, "session", "", 0) } });
  }

  if (route === "DELETE /api/account") {
    await env.DB.batch(["schedules", "runs", "sessions", "users"].map((table) =>
      env.DB.prepare(`DELETE FROM ${table} WHERE oid = ?`).bind(oid)));
    return new Response(null, { status: 204, headers: { "Set-Cookie": setCookie(url, "session", "", 0) } });
  }

  if (route === "GET /api/presence") {
    const p = await getPresence(await accessTokenFor(env, oid));
    return json({ availability: p.availability });
  }
  if (route === "POST /api/presence") {
    const b = await body();
    if (!STATUSES.some((s) => s.availability === b?.availability) || !DURATIONS.includes(b?.duration)) {
      return fail(400, "參數不正確");
    }
    await setPresence(await accessTokenFor(env, oid), b.availability, b.duration);
    return json({ ok: true });
  }
  if (route === "POST /api/presence/clear") {
    const token = await accessTokenFor(env, oid);
    await clearPresence(token);
    await clearSessionPresence(token, env).catch(() => {}); // 沒有 session 時不算錯誤
    return json({ ok: true });
  }

  if (route === "GET /api/runs") return json(await listRuns(env, oid));
  if (route === "GET /api/schedules") return json(await listSchedules(env, oid));
  if (route === "POST /api/schedules") return addSchedule(env, oid, await body());
  const match = url.pathname.match(/^\/api\/schedules\/([\w-]+)$/);
  if (method === "PUT" && match) return updateSchedule(env, oid, match[1], await body());
  if (method === "DELETE" && match) return deleteSchedule(env, oid, match[1]);

  return fail(404, "not found");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/auth/login") return await login(env, url);
      if (url.pathname === "/auth/callback") return await callback(request, env, url);
      if (url.pathname.startsWith("/api/")) return await api(request, env, url);
      return env.ASSETS.fetch(request);
    } catch (e) {
      console.error(e.message);
      if (url.pathname.startsWith("/auth/")) return redirect("/?error=server");
      if (e instanceof AuthRequiredError) return fail(401, e.message);
      return fail(502, e.message.startsWith("Graph ") ? e.message : "伺服器錯誤");
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil((async () => {
      const startedAt = Date.now();
      await runSchedules(env); // 失敗就不寫心跳：網頁會顯示排程器異常，而不是假裝正常
      if (new Date(startedAt).getUTCMinutes() === 0) {
        await pruneRuns(env).catch((e) => console.error(`prune runs: ${e.message}`));
      }
      // 心跳：讓網頁看得出排程器有沒有在跑；重疊的執行不會把時間寫回舊值
      await env.DB.prepare(
        "INSERT INTO meta (name, value) VALUES ('last_cron', ?) ON CONFLICT (name) DO UPDATE SET value = MAX(value, excluded.value)")
        .bind(startedAt).run().catch((e) => console.error(`heartbeat: ${e.message}`));
    })());
  },
};
