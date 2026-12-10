import { accessTokenFor, applyPresence, AuthRequiredError } from "./microsoft.js";
import { MIN_MINUTES, toMin } from "../shared/statuses.js";

const MAX_ATTEMPTS = 3; // 同一排程每天最多嘗試次數
const RETRY_MS = 5 * 60 * 1000;
export const LEASE_MS = 2 * 60 * 1000; // 執行中斷時，租約到期後由下一次 cron 接手
// 免費方案每次執行的 D1 查詢與對外請求各約 50 次上限。
// 每條排程最多 5 次查詢（領租約、讀使用者、換權杖、寫結果、寫紀錄）、3 次對外請求（換權杖、清除偏好、送出）；
// 另有讀排程清單與心跳各 1 次：8 × 5 + 2 = 42。其餘下一分鐘處理
export const MAX_PER_RUN = 8;
export const RUN_KEEP_MS = 7 * 86_400_000; // 執行紀錄保留天數
// 時段內每 RENEW_MS 重新送出一次：使用者在手機或電腦手動改狀態時，由排程蓋回來；
// 「可用」的 session presence 也靠它續期。
// 下次送出時間對齊到全域的 RENEW_MS 格線（提早 RENEW_SLACK_MS 以免 cron 抖動錯過），
// 這樣重疊的排程會在同一次 cron 一起送出，開始較晚的才能維持最後生效。
const RENEW_MS = 2 * 60 * 1000;
const RENEW_SLACK_MS = 15 * 1000;
const nextRenew = (now) => (Math.floor(now / RENEW_MS) + 1) * RENEW_MS - RENEW_SLACK_MS;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function localClock(tz, date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", weekday: "short",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(date).map((p) => [p.type, p.value]));
  return {
    day: WEEKDAYS.indexOf(parts.weekday),
    min: Number(parts.hour) * 60 + Number(parts.minute),
    sec: Number(parts.second),
    today: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

const due = (r) => r.renew_at <= Date.now();

export const inWindow = (r, t) =>
  JSON.parse(r.days).includes(t.day) && t.min >= toMin(r.start_time) && t.min < toMin(r.end_time);

// 記錄失敗不可影響排程本身
async function logRun(env, r, ok, error) {
  try {
    await env.DB.prepare("INSERT INTO runs (oid, ts, availability, span, ok, error) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(r.oid, Date.now(), r.availability, `${r.start_time}–${r.end_time}`, ok ? 1 : 0, error?.slice(0, 200) ?? null).run();
  } catch (e) {
    console.error(`log run ${r.id}: ${e.message}`);
  }
}

// 每小時由 cron 清一次：沒有新紀錄的使用者也不會留著過期資料
export const pruneRuns = (env) =>
  env.DB.prepare("DELETE FROM runs WHERE ts < ?").bind(Date.now() - RUN_KEEP_MS).run();

// 回傳 "skipped"（未查詢資料庫）、"lost"（被別的執行者處理）或 "applied"
async function applyRule(env, r, getToken, authLogged) {
  const t = localClock(r.tz);
  if (!due(r) || !inWindow(r, t)) return "skipped";
  // 無條件進位：cron 不會剛好在整分執行，5 分鐘的排程才套得到（最多超過結束時間 1 分鐘內）
  const remaining = Math.ceil((toMin(r.end_time) * 60 - (t.min * 60 + t.sec)) / 60);
  if (remaining < MIN_MINUTES) return "skipped"; // 否則會超過結束時間
  const failures = r.fail_date === t.today ? r.fail_count : 0;
  if (failures && (failures >= MAX_ATTEMPTS || Date.now() < r.retry_at)) return "skipped";
  if (r.claimed_at > Date.now() - LEASE_MS) return "skipped";

  // 取得租約：同一時間只有一個執行者能送出；已刪除的排程也取不到
  // 重試條件要在這裡再檢查一次：上面讀到的資料可能已被別的執行者改過
  const claim = await env.DB.prepare(
    `UPDATE schedules SET claimed_at = ?1 WHERE id = ?2 AND claimed_at <= ?3 AND renew_at <= ?1
     AND retry_at <= ?1 AND (fail_date IS NOT ?4 OR fail_count < ?5) AND rev = ?6`)
    .bind(Date.now(), r.id, Date.now() - LEASE_MS, t.today, MAX_ATTEMPTS, r.rev).run();
  if (!claim.meta.changes) return "lost";

  try {
    await applyPresence(await getToken(r.oid), env, r.availability, remaining);
    // 成功後清除失敗計數，之後的暫時性錯誤不會累積到每日上限
    await env.DB.prepare(
      "UPDATE schedules SET applied_date = ?, claimed_at = 0, renew_at = ?, fail_count = 0, fail_date = NULL WHERE id = ? AND rev = ?")
      .bind(t.today, nextRenew(Date.now()), r.id, r.rev).run();
    // 續送不記；當天第一次、編輯後第一次、以及失敗後的恢復要記
    if (r.applied_date !== t.today || r.renew_at === 0 || r.fail_date === t.today) await logRun(env, r, true);
    return "applied";
  } catch (e) {
    const counted = e instanceof AuthRequiredError ? 0 : 1; // 重新授權後應立即套用
    await env.DB.prepare(
      `UPDATE schedules SET claimed_at = 0, retry_at = ?3,
       fail_count = CASE WHEN fail_date IS ?1 THEN fail_count + ?2 ELSE ?2 END, fail_date = ?1
       WHERE id = ?4 AND rev = ?5`)
      .bind(t.today, counted, counted ? Date.now() + RETRY_MS : 0, r.id, r.rev).run();
    // 授權失效時同一位使用者每次執行只記一筆；只顯示 Graph／token 的錯誤代碼，其餘一律不外露
    const auth = e instanceof AuthRequiredError;
    if (!(auth && authLogged.has(r.oid))) {
      await logRun(env, r, false, auth || /^(Graph|token) /.test(e.message) ? e.message : "內部錯誤");
    }
    if (auth) authLogged.add(r.oid);
    throw e;
  }
}

// 這次要處理的排程與送出順序：
// 使用者之間，有排程快結束（依各自時區）的先處理，上限不夠時才不會錯過；
// 同一使用者，開始較晚、結束較早的最後送出，重疊時由它生效。
function sendOrder(rows) {
  const users = new Map();
  for (const r of rows) {
    const t = localClock(r.tz);
    if (!due(r) || !inWindow(r, t)) continue;
    const user = users.get(r.oid) ?? { left: Infinity, rows: [] };
    user.left = Math.min(user.left, toMin(r.end_time) - t.min);
    user.rows.push(r);
    users.set(r.oid, user);
  }
  return [...users.values()]
    .sort((a, b) => a.left - b.left)
    .flatMap((u) => u.rows.sort((a, b) =>
      toMin(a.start_time) - toMin(b.start_time) || toMin(b.end_time) - toMin(a.end_time)));
}

export async function runSchedules(env, oid) {
  const base = `SELECT s.* FROM schedules s JOIN users u ON u.oid = s.oid WHERE u.needs_login = 0`;
  const query = oid ? env.DB.prepare(`${base} AND s.oid = ?`).bind(oid) : env.DB.prepare(base);
  const { results } = await query.all();

  const tokens = new Map(); // 每位使用者每次執行只換一次權杖
  const getToken = (id) => {
    if (!tokens.has(id)) tokens.set(id, accessTokenFor(env, id));
    return tokens.get(id);
  };

  const authLogged = new Set();
  let applied = 0;
  let attempts = 0;
  for (const r of sendOrder(results)) {
    if (attempts >= MAX_PER_RUN) break;
    try {
      const result = await applyRule(env, r, getToken, authLogged);
      if (result !== "skipped") attempts++;
      if (result === "applied") applied++;
    } catch (e) {
      attempts++;
      console.error(`schedule ${r.id}: ${e.message}`);
    }
  }
  return applied;
}
