import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.js";
import { runSchedules, localClock, LEASE_MS, MAX_PER_RUN } from "../worker/scheduler.js";
import { accessTokenFor } from "../worker/microsoft.js";
import { b64url } from "../worker/crypto.js";

// 以 node:sqlite 模擬 D1
function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"));
  const prepare = (sql, args = []) => ({
    bind: (...a) => prepare(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  return { prepare: (sql) => prepare(sql), batch: async (list) => Promise.all(list.map((s) => s.run())), raw: db };
}

const ORIGIN = "https://app.example";
let env, state;

const idToken = (claims) => `x.${b64url(new TextEncoder().encode(JSON.stringify(claims)))}.y`;

globalThis.fetch = async (url, o = {}) => {
  const reply = (status, body) => new Response(body ? JSON.stringify(body) : "", { status });
  if (String(url).includes("/token")) {
    const p = Object.fromEntries(o.body);
    state.tokenCalls.push(p);
    if (state.tokenError) return reply(400, { error: state.tokenError });
    return reply(200, {
      access_token: "at", expires_in: 3600, refresh_token: `rt${state.tokenCalls.length}`,
      id_token: idToken({ tid: state.tid, aud: "cid", oid: state.oid, preferred_username: "u@example" }),
    });
  }
  if (o.method === "POST") state.graph.push({ path: url.split("/").pop(), body: JSON.parse(o.body) });
  if (state.graphStatus >= 400) return reply(state.graphStatus, { error: { code: "Forbidden" } });
  return o.method === "POST" ? reply(200) : reply(200, { availability: "Busy" });
};

const NOW = new Date("2026-12-07T09:00:02Z"); // 週一
afterEach(() => mock.timers.reset());

beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: NOW });
  env = {
    DB: fakeD1(), CLIENT_ID: "cid", TENANT_ID: "tid", CLIENT_SECRET: "shh",
    TOKEN_KEY: b64url(crypto.getRandomValues(new Uint8Array(32))),
    ASSETS: { fetch: async () => new Response("asset") },
  };
  state = { tokenCalls: [], graph: [], tokenError: null, graphStatus: 200, tid: "tid", oid: "o1" };
});

const call = (path, { method = "GET", cookie, body, origin = ORIGIN } = {}) =>
  worker.fetch(new Request(ORIGIN + path, {
    method,
    headers: { ...(cookie && { Cookie: cookie }), ...(method !== "GET" && origin && { Origin: origin }) },
    body: body && JSON.stringify(body),
  }), env);

async function signIn() {
  const start = await call("/auth/login");
  const flow = start.headers.getSetCookie()[0].split(";")[0];
  const stateParam = new URL(start.headers.get("Location")).searchParams.get("state");
  const res = await call(`/auth/callback?code=c&state=${stateParam}`, { cookie: flow });
  const session = res.headers.getSetCookie().find((c) => c.startsWith("__Host-session="));
  return { res, cookie: session?.split(";")[0], session };
}

// 一條涵蓋「現在」的排程（UTC）
function currentRule(overrides = {}) {
  const t = localClock("UTC");
  return { days: [t.day], start: "00:00", end: "23:59", availability: "Busy", tz: "UTC", ...overrides };
}

test("登入：PKCE、HttpOnly cookie、refresh token 加密儲存", async () => {
  const { cookie, session } = await signIn();
  assert.ok(cookie);
  assert.match(session, /HttpOnly; SameSite=Lax; Max-Age=\d+; Secure/);
  assert.equal(state.tokenCalls[0].client_secret, "shh");
  assert.ok(state.tokenCalls[0].code_verifier);
  const row = env.DB.raw.prepare("SELECT * FROM users").get();
  assert.ok(!row.refresh_token.includes("rt1"));
  assert.equal((await (await call("/api/me", { cookie })).json()).username, "u@example");
});

test("拒絕錯誤的 state 與其他租用戶", async () => {
  const bad = await call("/auth/callback?code=c&state=x");
  assert.equal(bad.headers.get("Location"), "/?error=flow");
  state.tid = "other";
  const { res, cookie } = await signIn();
  assert.equal(res.headers.get("Location"), "/?error=tenant");
  assert.equal(cookie, undefined);
});

test("未登入 401、跨來源 403", async () => {
  assert.equal((await call("/api/me")).status, 401);
  const { cookie } = await signIn();
  const res = await call("/api/presence/clear", { method: "POST", cookie, origin: "https://evil.example" });
  assert.equal(res.status, 403);
  assert.equal(state.graph.length, 0);
});

test("手動設定與清除", async () => {
  const { cookie } = await signIn();
  const ok = await call("/api/presence", { method: "POST", cookie, body: { availability: "Offline", duration: "PT1H" } });
  assert.equal(ok.status, 200);
  assert.deepEqual(state.graph[0].body, { availability: "Offline", activity: "OffWork", expirationDuration: "PT1H" });
  await call("/api/presence/clear", { method: "POST", cookie });
  assert.deepEqual(state.graph[1], { path: "clearUserPreferredPresence", body: {} });
  const bad = await call("/api/presence", { method: "POST", cookie, body: { availability: "x", duration: "PT1H" } });
  assert.equal(bad.status, 400);
});

test("排程：立即套用一次，cron 重跑與同時執行不重複", async () => {
  const { cookie } = await signIn();
  const res = await call("/api/schedules", { method: "POST", cookie, body: currentRule() });
  assert.deepEqual(await res.json(), { applied: 1 });
  await Promise.all([runSchedules(env), runSchedules(env)]);
  assert.equal(state.graph.length, 1);

  env.DB.raw.exec("UPDATE schedules SET applied_date = NULL");
  await Promise.all([runSchedules(env), runSchedules(env)]);
  assert.equal(state.graph.length, 2);
});

test("排程失敗：間隔重試、每天最多 3 次", async () => {
  const { cookie } = await signIn();
  state.graphStatus = 403;
  await call("/api/schedules", { method: "POST", cookie, body: currentRule() });
  await runSchedules(env); // 尚未到重試時間
  assert.equal(state.graph.length, 1);
  for (let i = 0; i < 5; i++) {
    env.DB.raw.exec("UPDATE schedules SET retry_at = 0");
    await runSchedules(env);
  }
  assert.equal(state.graph.length, 3);
});

test("授權失效：停止排程，重新登入後恢復", async () => {
  const { cookie } = await signIn();
  state.tokenError = "invalid_grant";
  await call("/api/schedules", { method: "POST", cookie, body: currentRule() });
  assert.equal((await (await call("/api/me", { cookie })).json()).needsLogin, true);
  const tokenCalls = state.tokenCalls.length;
  await runSchedules(env);
  assert.equal(state.tokenCalls.length, tokenCalls);

  state.tokenError = null;
  await signIn();
  assert.equal(await runSchedules(env), 1);
});

test("只能看到和刪除自己的排程；撤銷會清空資料", async () => {
  const a = await signIn();
  await call("/api/schedules", { method: "POST", cookie: a.cookie, body: currentRule() });
  const [rule] = await (await call("/api/schedules", { cookie: a.cookie })).json();

  state.oid = "o2";
  const b = await signIn();
  assert.deepEqual(await (await call("/api/schedules", { cookie: b.cookie })).json(), []);
  assert.equal((await call(`/api/schedules/${rule.id}`, { method: "DELETE", cookie: b.cookie })).status, 404);

  const del = await call(`/api/schedules/${rule.id}`, { method: "DELETE", cookie: a.cookie });
  assert.deepEqual(await del.json(), { active: true });

  await call("/api/account", { method: "DELETE", cookie: a.cookie });
  assert.equal((await call("/api/me", { cookie: a.cookie })).status, 401);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM users WHERE oid = 'o1'").get().n, 0);
});

test("拒絕格式錯誤的排程", async () => {
  const { cookie } = await signIn();
  for (const body of [currentRule({ end: "00:01" }), currentRule({ tz: "Nowhere/X" }), currentRule({ days: [] }), null]) {
    assert.equal((await call("/api/schedules", { method: "POST", cookie, body })).status, 400);
  }
});

test("時區換算", () => {
  const t = localClock("Asia/Taipei", new Date("2026-12-06T16:30:15Z"));
  assert.deepEqual(t, { day: 1, min: 30, sec: 15, today: "2026-12-07" });
});

const insertRules = (n) => {
  const r = currentRule();
  for (let i = 0; i < n; i++) {
    env.DB.raw.prepare("INSERT INTO schedules (id, oid, days, start_time, end_time, availability, tz) VALUES (?, 'o1', ?, ?, ?, ?, ?)")
      .run(`r${i}`, JSON.stringify(r.days), r.start, r.end, r.availability, r.tz);
  }
};

test("執行中斷留下的租約到期後會重做", async () => {
  await signIn();
  insertRules(1);
  env.DB.raw.prepare("UPDATE schedules SET claimed_at = ?").run(Date.now());
  assert.equal(await runSchedules(env), 0);
  env.DB.raw.prepare("UPDATE schedules SET claimed_at = ?").run(Date.now() - LEASE_MS - 1);
  assert.equal(await runSchedules(env), 1);
});

test("每次 cron 有上限，剩下的下次處理；access token 只換一次", async () => {
  await signIn();
  insertRules(MAX_PER_RUN + 3);
  assert.equal(await runSchedules(env), MAX_PER_RUN);
  assert.equal(await runSchedules(env), 3);
  assert.equal(state.tokenCalls.length, 2); // 登入一次、更新一次
});

test("TOKEN_KEY 更換後要求重新登入", async () => {
  const { cookie } = await signIn();
  env.TOKEN_KEY = b64url(crypto.getRandomValues(new Uint8Array(32)));
  assert.equal((await call("/api/presence", { cookie })).status, 401);
  assert.equal((await (await call("/api/me", { cookie })).json()).needsLogin, true);
});

test("舊權杖的 invalid_grant 不會蓋掉剛完成的登入", async () => {
  await signIn();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    env.DB.raw.exec("UPDATE users SET refresh_token = 'new-login'");
    return new Response('{"error":"invalid_grant"}', { status: 400 });
  };
  try {
    await assert.rejects(accessTokenFor(env, "o1"));
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(env.DB.raw.prepare("SELECT needs_login FROM users").get().needs_login, 0);
});

const row = () => env.DB.raw.prepare("SELECT * FROM schedules").get();

test("用舊資料的另一個執行者不能繞過重試間隔與次數上限", async () => {
  await signIn();
  insertRules(1);
  const stale = env.DB.raw.prepare("SELECT * FROM schedules").all();
  state.graphStatus = 429;
  await runSchedules(env);
  const real = env.DB;
  env.DB = {
    ...real,
    prepare: (sql) => (sql.startsWith("SELECT s.*")
      ? { all: async () => ({ results: stale }) }
      : real.prepare(sql)),
  };
  await runSchedules(env);
  assert.equal(state.graph.length, 1);
  assert.equal(row().fail_count, 1);
});

test("5 分鐘的排程在整分之後幾秒仍會套用", async () => {
  await signIn();
  insertRules(1);
  env.DB.raw.exec("UPDATE schedules SET start_time = '09:00', end_time = '09:05'");
  assert.equal(await runSchedules(env), 1);
  assert.equal(state.graph[0].body.expirationDuration, "PT5M");
});

test("失敗也計入每次上限，其他排程下次輪得到", async () => {
  await signIn();
  insertRules(MAX_PER_RUN + 3);
  state.graphStatus = 403;
  await runSchedules(env);
  assert.equal(state.graph.length, MAX_PER_RUN);
  await runSchedules(env);
  assert.equal(state.graph.length, MAX_PER_RUN + 3);
});

test("TOKEN_KEY 設定錯誤不會把使用者標成需要重新登入", async () => {
  await signIn();
  env.TOKEN_KEY = "short";
  await assert.rejects(accessTokenFor(env, "o1"), /TOKEN_KEY/);
  assert.equal(env.DB.raw.prepare("SELECT needs_login FROM users").get().needs_login, 0);
});

test("換權杖期間重新登入，舊結果不會覆蓋", async () => {
  await signIn();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    env.DB.raw.exec("UPDATE users SET refresh_token = 'new-login'");
    return realFetch(...args);
  };
  try {
    await accessTokenFor(env, "o1");
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(env.DB.raw.prepare("SELECT refresh_token FROM users").get().refresh_token, "new-login");
});

test("登入流程中的例外導回首頁", async () => {
  state.tokenError = "invalid_client";
  const { res } = await signIn();
  assert.equal(res.headers.get("Location"), "/?error=server");
});

const addRule = (id, oid, start, end, availability, tz = "UTC") =>
  env.DB.raw.prepare("INSERT INTO schedules (id, oid, days, start_time, end_time, availability, tz) VALUES (?, ?, '[1]', ?, ?, ?, ?)")
    .run(id, oid, start, end, availability, tz);

test("重疊的排程：開始較晚、結束較早的最後送出", async () => {
  await signIn();
  addRule("short", "o1", "09:00", "10:00", "DoNotDisturb");
  addRule("long", "o1", "09:00", "17:00", "Busy");
  addRule("day", "o1", "08:00", "18:00", "Available");
  await runSchedules(env);
  assert.deepEqual(state.graph.map((g) => g.body.availability), ["Available", "Busy", "DoNotDisturb"]);
});

test("跨時區：快結束的使用者不會被上限擠掉", async () => {
  await signIn();
  insertRules(MAX_PER_RUN + 1);
  state.oid = "o2";
  await signIn();
  addRule("tpe", "o2", "17:00", "17:05", "Away", "Asia/Taipei");
  await runSchedules(env);
  assert.equal(state.graph[0].body.availability, "Away");
});
