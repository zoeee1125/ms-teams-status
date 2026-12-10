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
  for (const f of fs.readdirSync(new URL("../migrations/", import.meta.url)).sort()) {
    db.exec(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8"));
  }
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

  env.DB.raw.exec("UPDATE schedules SET renew_at = 0");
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
  assert.deepEqual(state.graph.map((g) => g.body.availability).filter(Boolean), ["Available", "Busy", "DoNotDisturb"]);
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

test("「可用」：清除偏好狀態並用 session presence，持續續期", async () => {
  await signIn();
  addRule("avail", "o1", "09:00", "17:00", "Available"); // NOW = 09:00:02 UTC 週一
  await runSchedules(env);
  assert.deepEqual(state.graph, [
    { path: "clearUserPreferredPresence", body: {} },
    { path: "setPresence",
      body: { sessionId: "cid", availability: "Available", activity: "Available", expirationDuration: "PT10M" } },
  ]);

  await runSchedules(env); // 未到續期時間
  assert.equal(state.graph.length, 2);

  mock.timers.setTime(NOW.getTime() + 2 * 60_000);
  await Promise.all([runSchedules(env), runSchedules(env)]); // 同時執行也只送一次
  assert.equal(state.graph.length, 4);

  mock.timers.setTime(NOW.getTime() + 4 * 60_000);
  await runSchedules(env);
  assert.equal(state.graph.length, 6);
});

test("時段內使用者手動改的狀態會被排程蓋回來", async () => {
  await signIn();
  addRule("busy", "o1", "09:00", "17:00", "Busy");
  await runSchedules(env);
  assert.deepEqual(state.graph.map((g) => g.body.availability), ["Busy"]);
  assert.equal(state.graph[0].body.expirationDuration, "PT480M");

  mock.timers.setTime(NOW.getTime() + 60_000); // 使用者在手機改狀態；還沒到下次送出
  await runSchedules(env);
  assert.equal(state.graph.length, 1);

  mock.timers.setTime(NOW.getTime() + 2 * 60_000);
  await runSchedules(env);
  assert.deepEqual(state.graph.map((g) => g.body.availability), ["Busy", "Busy"]);
  assert.equal(state.graph[1].body.expirationDuration, "PT478M"); // 不超過結束時間

  mock.timers.setTime(new Date("2026-12-07T17:00:30Z").getTime()); // 時段結束後不再送
  await runSchedules(env);
  assert.equal(state.graph.length, 2);
});

test("重疊的排程每次都一起送出，內層維持最後生效", async () => {
  await signIn();
  addRule("outer", "o1", "08:00", "18:00", "Busy");
  await runSchedules(env);
  mock.timers.setTime(NOW.getTime() + 60_000); // 內層排程在另一個分鐘才建立
  addRule("inner", "o1", "09:00", "10:00", "DoNotDisturb");
  await runSchedules(env);
  state.graph.length = 0;
  for (const min of [2, 3, 4, 5, 6]) {
    mock.timers.setTime(NOW.getTime() + min * 60_000);
    await runSchedules(env);
  }
  const order = state.graph.map((g) => g.body.availability);
  assert.ok(order.length >= 2);
  for (let i = 0; i < order.length; i += 2) assert.deepEqual(order.slice(i, i + 2), ["Busy", "DoNotDisturb"]);
});

test("排程失敗：成功一次後清除失敗計數", async () => {
  await signIn();
  addRule("busy", "o1", "09:00", "17:00", "Busy");
  state.graphStatus = 500;
  await runSchedules(env);
  assert.equal(row().fail_count, 1);
  state.graphStatus = 200;
  env.DB.raw.exec("UPDATE schedules SET retry_at = 0");
  await runSchedules(env);
  assert.equal(row().fail_count, 0);
});

test("清除手動狀態時一併清除 session presence", async () => {
  const { cookie } = await signIn();
  await call("/api/presence/clear", { method: "POST", cookie });
  assert.deepEqual(state.graph.map((g) => g.path), ["clearUserPreferredPresence", "clearPresence"]);
  assert.deepEqual(state.graph[1].body, { sessionId: "cid" });
});

test("編輯排程：改動後立即套用新狀態，只能改自己的", async () => {
  const a = await signIn();
  await call("/api/schedules", { method: "POST", cookie: a.cookie, body: currentRule() });
  const [rule] = await (await call("/api/schedules", { cookie: a.cookie })).json();
  const sent = state.graph.length;

  const res = await call(`/api/schedules/${rule.id}`, {
    method: "PUT", cookie: a.cookie, body: currentRule({ availability: "Away", start: "08:00", end: "10:00" }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { applied: 1, active: false });
  assert.equal(state.graph.length, sent + 1);
  assert.equal(state.graph.at(-1).body.availability, "Away");
  const [edited] = await (await call("/api/schedules", { cookie: a.cookie })).json();
  assert.deepEqual([edited.id, edited.availability, edited.start, edited.end], [rule.id, "Away", "08:00", "10:00"]);

  state.oid = "o2";
  const b = await signIn();
  const other = await call(`/api/schedules/${rule.id}`, { method: "PUT", cookie: b.cookie, body: currentRule() });
  assert.equal(other.status, 404);
  assert.equal((await call(`/api/schedules/${rule.id}`, { method: "PUT", cookie: a.cookie, body: currentRule({ end: "08:01" }), origin: "https://evil.example" })).status, 403);
  assert.equal((await call(`/api/schedules/${rule.id}`, { method: "PUT", cookie: a.cookie, body: currentRule({ end: "00:01" }) })).status, 400);
  assert.equal((await call("/api/schedules/nope", { method: "PUT", cookie: a.cookie, body: currentRule() })).status, 404);
});

test("編輯排程：改到不含現在的時段，原狀態仍在生效時回報 active，且不重送", async () => {
  const { cookie } = await signIn();
  await call("/api/schedules", { method: "POST", cookie, body: currentRule() });
  const [rule] = await (await call("/api/schedules", { cookie })).json();
  const sent = state.graph.length;

  const res = await call(`/api/schedules/${rule.id}`, {
    method: "PUT", cookie, body: currentRule({ start: "20:00", end: "21:00" }),
  });
  assert.deepEqual(await res.json(), { applied: 0, active: true });
  assert.equal(state.graph.length, sent);

  // 已無生效中的狀態時不提示
  const again = await call(`/api/schedules/${rule.id}`, { method: "PUT", cookie, body: currentRule({ start: "21:00", end: "22:00" }) });
  assert.deepEqual(await again.json(), { applied: 0, active: false });
});

const putRule = (cookie, id, body) => call(`/api/schedules/${id}`, { method: "PUT", cookie, body });

test("編輯排程：清掉失敗與重試紀錄，換時區也能立即套用", async () => {
  const { cookie } = await signIn();
  insertRules(1);
  env.DB.raw.exec(`UPDATE schedules SET fail_date = '2026-12-07', fail_count = 2, retry_at = ${Date.now() + 3_600_000},
                   renew_at = ${Date.now() + 3_600_000}`);
  const res = await putRule(cookie, "r0", currentRule({ tz: "Asia/Taipei", start: "17:00", end: "18:00" }));
  assert.deepEqual(await res.json(), { applied: 1, active: false });
  const r = env.DB.raw.prepare("SELECT * FROM schedules").get();
  assert.deepEqual([r.fail_count, r.retry_at, r.tz, r.rev], [0, 0, "Asia/Taipei", 1]);
});

test("編輯排程：執行中（租約未過期）不能改，資料維持原樣", async () => {
  const { cookie } = await signIn();
  insertRules(1);
  env.DB.raw.prepare("UPDATE schedules SET claimed_at = ?").run(Date.now());
  const res = await putRule(cookie, "r0", currentRule({ availability: "Away" }));
  assert.equal(res.status, 409);
  assert.equal(env.DB.raw.prepare("SELECT availability FROM schedules").get().availability, "Busy");
});

test("編輯排程：cron 用編輯前讀到的舊資料，送不出舊狀態", async () => {
  const { cookie } = await signIn();
  insertRules(1);
  const stale = env.DB.raw.prepare("SELECT * FROM schedules").all();
  await putRule(cookie, "r0", currentRule({ start: "20:00", end: "21:00" }));
  assert.equal(state.graph.length, 0);
  const real = env.DB;
  env.DB = { ...real, prepare: (sql) => (sql.startsWith("SELECT s.*")
    ? { all: async () => ({ results: stale }) } : real.prepare(sql)) };
  await runSchedules(env);
  assert.equal(state.graph.length, 0);
});

test("cron 送出期間排程被改過，收尾不會蓋掉新設定", async () => {
  await signIn();
  insertRules(1);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, o = {}) => {
    if (o.method === "POST" && !String(url).includes("/token")) {
      env.DB.raw.exec("UPDATE schedules SET rev = rev + 1, claimed_at = 0, renew_at = 0");
    }
    return realFetch(url, o);
  };
  try {
    await runSchedules(env);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(env.DB.raw.prepare("SELECT renew_at FROM schedules").get().renew_at, 0);
});

test("編輯排程：applied 只看這條排程自己，其他排程一起重送", async () => {
  const { cookie } = await signIn();
  await call("/api/schedules", { method: "POST", cookie, body: currentRule() });
  await call("/api/schedules", { method: "POST", cookie, body: currentRule({ start: "20:00", end: "21:00" }) });
  const future = (await (await call("/api/schedules", { cookie })).json()).find((r) => r.start === "20:00");
  const sent = state.graph.length;
  const res = await putRule(cookie, future.id, currentRule({ start: "21:00", end: "22:00" }));
  assert.deepEqual(await res.json(), { applied: 0, active: false });
  assert.equal(state.graph.length, sent + 1); // 另一條仍在時段內的排程被重送
});

const getRuns = async (cookie) => (await call("/api/runs", { cookie })).json();

test("執行紀錄：第一次套用記一筆，每 2 分鐘的續送不記", async () => {
  const { cookie } = await signIn();
  await call("/api/schedules", { method: "POST", cookie, body: currentRule() });
  mock.timers.tick(3 * 60_000);
  await runSchedules(env);
  assert.equal(state.graph.length, 2); // 續送有送出
  const { runs } = await getRuns(cookie);
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0].ok, runs[0].availability, runs[0].span, runs[0].error], [true, "Busy", "00:00–23:59", null]);
});

test("執行紀錄：失敗要記，含錯誤原因", async () => {
  const { cookie } = await signIn();
  state.graphStatus = 403;
  await call("/api/schedules", { method: "POST", cookie, body: currentRule() });
  const { runs } = await getRuns(cookie);
  assert.deepEqual([runs.length, runs[0].ok, runs[0].error], [1, false, "Graph 403 Forbidden"]);
});

test("排程器心跳：cron 每次執行都更新，沒有排程也一樣", async () => {
  const { cookie } = await signIn();
  assert.equal((await getRuns(cookie)).cron, null);
  const pending = [];
  await worker.scheduled({}, env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  assert.equal((await getRuns(cookie)).cron, NOW.getTime());
});

test("執行紀錄：只看得到自己的，過期的不顯示，每小時清除，撤銷時一併刪除", async () => {
  const a = await signIn();
  env.DB.raw.prepare("INSERT INTO runs (oid, ts, availability, span, ok) VALUES ('o1', ?, 'Away', '08:00–09:00', 1)")
    .run(Date.now() - 8 * 86_400_000);
  assert.deepEqual((await getRuns(a.cookie)).runs, []); // 查詢就排除過期的
  const pending = [];
  await worker.scheduled({}, env, { waitUntil: (p) => pending.push(p) }); // NOW 剛好整點
  await Promise.all(pending);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM runs").get().n, 0);

  await call("/api/schedules", { method: "POST", cookie: a.cookie, body: currentRule() });
  state.oid = "o2";
  const b = await signIn();
  assert.deepEqual((await getRuns(b.cookie)).runs, []);

  await call("/api/account", { method: "DELETE", cookie: a.cookie });
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM runs").get().n, 0);
  assert.equal((await call("/api/runs")).status, 401);
});

const allDays = [0, 1, 2, 3, 4, 5, 6];

test("執行紀錄：隔天、編輯後、失敗後恢復，都會再記一筆", async () => {
  const { cookie } = await signIn();
  await call("/api/schedules", { method: "POST", cookie, body: currentRule({ days: allDays }) });
  const [rule] = await (await call("/api/schedules", { cookie })).json();
  const count = async () => (await getRuns(cookie)).runs.length;
  assert.equal(await count(), 1);

  mock.timers.tick(3 * 60_000);
  await runSchedules(env); // 續送
  assert.equal(await count(), 1);

  state.graphStatus = 503; // 續送失敗
  mock.timers.tick(3 * 60_000);
  await runSchedules(env);
  assert.equal(await count(), 2);
  state.graphStatus = 200; // 重試成功：要記，畫面才不會一直停在失敗
  mock.timers.tick(6 * 60_000);
  await runSchedules(env);
  const { runs } = await getRuns(cookie);
  assert.deepEqual([runs.length, runs[0].ok], [3, true]);

  await call(`/api/schedules/${rule.id}`, { method: "PUT", cookie, body: currentRule({ days: allDays }) });
  assert.equal(await count(), 4); // 編輯後第一次

  mock.timers.tick(86_400_000);
  await runSchedules(env);
  assert.equal(await count(), 5); // 隔天第一次
});

test("執行紀錄：授權失效每位使用者每次只記一筆；內部錯誤不外露", async () => {
  const { cookie } = await signIn();
  insertRules(3);
  state.tokenError = "invalid_grant";
  await runSchedules(env);
  let runs = (await getRuns(cookie)).runs;
  assert.deepEqual(runs.map((r) => r.error), ["授權已失效，請重新登入"]);

  state.tokenError = null;
  await signIn(); // 重新登入恢復
  env.DB.raw.exec("DELETE FROM runs; UPDATE schedules SET retry_at = 0, fail_count = 0, fail_date = NULL");
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, o = {}) => {
    if (o.method === "POST" && !String(url).includes("/token")) throw new TypeError("secret internal detail");
    return realFetch(url, o);
  };
  try {
    await runSchedules(env);
  } finally {
    globalThis.fetch = realFetch;
  }
  runs = (await getRuns(cookie)).runs;
  assert.ok(runs.length > 0 && runs.every((r) => r.error === "內部錯誤"));
});

test("排程器心跳：排程執行失敗時不更新；重疊的執行不會寫回舊時間", async () => {
  const { cookie } = await signIn();
  const real = env.DB;
  env.DB = { ...real, prepare: (sql) => {
    if (sql.startsWith("SELECT s.*")) throw new Error("D1 down");
    return real.prepare(sql);
  } };
  const pending = [];
  await worker.scheduled({}, env, { waitUntil: (p) => pending.push(p) });
  await assert.rejects(Promise.all(pending), /D1 down/);
  env.DB = real;
  assert.equal((await getRuns(cookie)).cron, null);

  const beat = async () => {
    const p = [];
    await worker.scheduled({}, env, { waitUntil: (x) => p.push(x) });
    await Promise.all(p);
  };
  await beat();
  mock.timers.tick(60_000);
  await beat();
  assert.equal((await getRuns(cookie)).cron, NOW.getTime() + 60_000);
  mock.timers.setTime(NOW.getTime()); // 較早開始的執行較晚寫入
  await beat();
  assert.equal((await getRuns(cookie)).cron, NOW.getTime() + 60_000);
});

test("D1 查詢數：一條排程不超過 5 次，整次執行在免費額度內", async () => {
  await signIn();
  insertRules(1);
  env.DB.raw.exec("UPDATE users SET access_token = NULL, access_expires = 0"); // 逼它換權杖
  let queries = 0;
  const real = env.DB;
  env.DB = { ...real, prepare: (sql) => { queries++; return real.prepare(sql); } };
  await runSchedules(env);
  assert.ok(queries <= 6, `queries: ${queries}`); // 清單 1 + 每條最多 5
  assert.ok(MAX_PER_RUN * 5 + 2 <= 50);
});

test("執行紀錄：授權失效後重新登入恢復，也要記一筆成功", async () => {
  const { cookie } = await signIn();
  await call("/api/schedules", { method: "POST", cookie, body: currentRule() });
  mock.timers.tick(3 * 60_000);
  state.tokenError = "invalid_grant";
  env.DB.raw.exec("UPDATE users SET access_token = NULL, access_expires = 0"); // 逼它換權杖
  await runSchedules(env);
  state.tokenError = null;
  await signIn();
  mock.timers.tick(3 * 60_000);
  await runSchedules(env);
  const { runs } = await getRuns(cookie);
  assert.deepEqual(runs.map((r) => r.ok), [true, false, true]);
  // 恢復後的續送不再記
  mock.timers.tick(3 * 60_000);
  await runSchedules(env);
  assert.equal((await getRuns(cookie)).runs.length, 3);
});
