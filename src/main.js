import { PublicClientApplication, InteractionRequiredAuthError } from "@azure/msal-browser";

class AuthRequiredError extends Error {
  constructor() { super("登入已過期，請按「重新登入」"); }
}

const CLIENT_ID = import.meta.env.VITE_CLIENT_ID;
const TENANT_ID = import.meta.env.VITE_TENANT_ID || "common";
const GRAPH = "https://graph.microsoft.com/v1.0";
const SCOPES = ["User.Read", "Presence.Read", "Presence.ReadWrite"];

// Graph setUserPreferredPresence 允許的 availability / activity 組合
const STATUSES = [
  { label: "可用", availability: "Available", activity: "Available", color: "#6bb700" },
  { label: "忙碌", availability: "Busy", activity: "Busy", color: "#c4314b" },
  { label: "請勿打擾", availability: "DoNotDisturb", activity: "DoNotDisturb", color: "#c4314b" },
  { label: "馬上回來", availability: "BeRightBack", activity: "BeRightBack", color: "#fdb913" },
  { label: "離開", availability: "Away", activity: "Away", color: "#fdb913" },
  { label: "顯示為離線", availability: "Offline", activity: "OffWork", color: "#8a8886" },
];

const $ = (id) => document.getElementById(id);
const msg = (text, error = false) => {
  $("msg").textContent = text;
  $("msg").className = error ? "error" : "";
};

if (!CLIENT_ID) {
  msg("缺少 VITE_CLIENT_ID，請見 README 設定。", true);
  throw new Error("VITE_CLIENT_ID missing");
}

const msal = new PublicClientApplication({
  auth: {
    clientId: CLIENT_ID,
    authority: `https://login.microsoftonline.com/${TENANT_ID}`,
    redirectUri: window.location.origin,
  },
  cache: { cacheLocation: "sessionStorage" },
});

let account = null;

// interactive 只在使用者親自操作時為 true；背景工作絕不可把頁面導走
async function getToken(interactive) {
  try {
    const r = await msal.acquireTokenSilent({ scopes: SCOPES, account });
    $("reauth").hidden = true;
    return r.accessToken;
  } catch (e) {
    if (!(e instanceof InteractionRequiredAuthError)) throw e;
    if (interactive) await msal.acquireTokenRedirect({ scopes: SCOPES, account });
    $("reauth").hidden = false;
    throw new AuthRequiredError();
  }
}

async function graph(path, { interactive = false, ...options } = {}) {
  const token = await getToken(interactive);
  const res = await fetch(GRAPH + path, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`${res.status} ${body}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function refreshCurrent() {
  try {
    const p = await graph("/me/presence");
    const match = STATUSES.find((s) => s.availability === p.availability);
    $("current").textContent = match ? match.label : p.availability;
    document.querySelectorAll(".status").forEach((b) =>
      b.classList.toggle("active", b.dataset.a === p.availability));
  } catch (e) {
    $("current").textContent = "無法讀取";
  }
}

function clearPresence(interactive) {
  return graph("/me/presence/clearUserPreferredPresence", { method: "POST", interactive });
}

function postPresence(s, expirationDuration, interactive = false) {
  return graph(`/me/presence/setUserPreferredPresence`, {
    method: "POST",
    interactive,
    body: JSON.stringify({
      availability: s.availability,
      activity: s.activity,
      expirationDuration,
    }),
  });
}

async function setStatus(s) {
  const buttons = document.querySelectorAll("button");
  buttons.forEach((b) => (b.disabled = true));
  try {
    await postPresence(s, $("duration").value, true);
    msg(`已設定為「${s.label}」`);
    setTimeout(refreshCurrent, 1500);
  } catch (e) {
    msg(`設定失敗：${e.message}`, true);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

function renderButtons() {
  const box = $("buttons");
  STATUSES.forEach((s) => {
    const b = document.createElement("button");
    b.className = "status";
    b.dataset.a = s.availability;
    b.innerHTML = `<span class="dot" style="background:${s.color}"></span>${s.label}`;
    b.onclick = () => setStatus(s);
    box.appendChild(b);
  });
}

// ---------- 排程（瀏覽器端，需保持頁面開啟） ----------
const DAY_NAMES = ["日", "一", "二", "三", "四", "五", "六"];
const toMin = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
const pad = (n) => String(n).padStart(2, "0");
const schedKey = () => `teams-status:schedules:${account?.username}`;
const appliedKey = () => `teams-status:applied:${account?.username}`;
const failuresKey = () => `teams-status:failures:${account?.username}`; // 跨分頁共用重試狀態
const loadJson = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };

const MIN_MINUTES = 5; // Graph 最短持續時間
const MAX_ATTEMPTS = 3; // 同一排程每天最多嘗試次數
const RETRY_MS = 5 * 60 * 1000;
const LOCK = "teams-status:schedules";

const isTime = (t) => typeof t === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
const isRule = (r) =>
  !!r && typeof r.id === "string" && isTime(r.start) && isTime(r.end) &&
  Array.isArray(r.days) && r.days.length > 0 &&
  r.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) &&
  STATUSES.some((s) => s.availability === r.availability);

// localStorage 內容不可盡信：格式不符的項目直接略過
function loadSchedules() {
  const list = loadJson(schedKey(), []);
  return Array.isArray(list) ? list.filter(isRule) : [];
}

const clock = () => {
  const now = new Date();
  return {
    day: now.getDay(),
    min: now.getHours() * 60 + now.getMinutes(),
    sec: now.getSeconds(),
    today: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
  };
};
const inWindow = (r, t) => r.days.includes(t.day) && t.min >= toMin(r.start) && t.min < toMin(r.end);

let schedules = [];

async function deleteSchedule(r) {
  // 先移除，執行中的排程迴圈在送出前會看到
  schedules = loadSchedules().filter((x) => x.id !== r.id);
  localStorage.setItem(schedKey(), JSON.stringify(schedules));
  renderSchedules();
  // 等進行中的套用結束，才能判斷這條是否已生效
  const active = await navigator.locks.request(LOCK, () => {
    const t = clock();
    return inWindow(r, t) && loadJson(appliedKey(), {})[r.id] === t.today;
  });
  if (!active || !confirm("這條排程正在生效中，要一併清除目前的手動狀態嗎？")) return;
  try {
    await clearPresence(true);
    msg("已刪除排程並清除狀態");
    setTimeout(refreshCurrent, 1500);
  } catch (e) {
    msg(`清除失敗：${e.message}`, true);
  }
}

function renderSchedules() {
  const ul = $("sched-list");
  ul.replaceChildren();
  schedules.forEach((r) => {
    const s = STATUSES.find((x) => x.availability === r.availability);
    const days = r.days.length === 7 ? "每天" : "週" + r.days.map((d) => DAY_NAMES[d]).join("、");
    const li = document.createElement("li");
    const text = document.createElement("span");
    const label = document.createElement("strong");
    label.textContent = s.label;
    text.append(`${days} ${r.start}–${r.end} → `, label);
    const del = document.createElement("button");
    del.textContent = "刪除";
    del.onclick = () => deleteSchedule(r);
    li.append(text, del);
    ul.appendChild(li);
  });
}

async function applyDueSchedules() {
  schedules = loadSchedules(); // 其他分頁可能已修改
  const t = clock();

  for (const r of schedules) {
    const applied = loadJson(appliedKey(), {});
    if (applied[r.id] === t.today || !inWindow(r, t)) continue;
    if (!loadSchedules().some((x) => x.id === r.id)) continue; // 期間已被刪除
    const remaining = Math.floor((toMin(r.end) * 60 - (t.min * 60 + t.sec)) / 60);
    if (remaining < MIN_MINUTES) continue; // 否則會超過結束時間
    const last = loadJson(failuresKey(), {})[r.id];
    const failed = last?.day === t.today ? last : null;
    if (failed && (failed.count >= MAX_ATTEMPTS || Date.now() < failed.next)) continue;

    const s = STATUSES.find((x) => x.availability === r.availability);
    try {
      await postPresence(s, `PT${remaining}M`);
      applied[r.id] = t.today;
      localStorage.setItem(appliedKey(), JSON.stringify(applied));
      msg(`排程已套用：${s.label}（至 ${r.end}）`);
      setTimeout(refreshCurrent, 1500);
    } catch (e) {
      msg(`排程設定失敗：${e.message}`, true);
      if (e instanceof AuthRequiredError) return; // 重新登入後再套用
      const count = (failed?.count ?? 0) + 1;
      const failures = loadJson(failuresKey(), {});
      failures[r.id] = { day: t.today, count, next: Date.now() + RETRY_MS };
      localStorage.setItem(failuresKey(), JSON.stringify(failures));
    }
  }
}

// 用 Web Locks 避免計時器、表單送出、多個分頁同時套用
function runSchedules() {
  if (!account) return;
  return navigator.locks.request(LOCK, { ifAvailable: true }, (lock) =>
    lock ? applyDueSchedules() : undefined);
}

function initSchedules() {
  $("days").innerHTML = DAY_NAMES.map(
    (n, i) => `<label><input type="checkbox" value="${i}" ${i >= 1 && i <= 5 ? "checked" : ""}/>${n}</label>`
  ).join("");
  $("s-status").innerHTML = STATUSES.map((s) => `<option value="${s.availability}">${s.label}</option>`).join("");
  schedules = loadSchedules();
  renderSchedules();

  $("sched-form").onsubmit = (e) => {
    e.preventDefault();
    const days = [...document.querySelectorAll("#days input:checked")].map((i) => Number(i.value));
    const start = $("s-start").value, end = $("s-end").value;
    if (!days.length) return msg("請至少選一天", true);
    if (toMin(end) - toMin(start) < MIN_MINUTES)
      return msg(`結束時間必須比開始時間晚至少 ${MIN_MINUTES} 分鐘（不支援跨午夜）`, true);
    schedules = loadSchedules();
    schedules.push({ id: crypto.randomUUID(), days, start, end, availability: $("s-status").value });
    localStorage.setItem(schedKey(), JSON.stringify(schedules));
    renderSchedules();
    msg("已新增排程");
    runSchedules();
  };

  runSchedules();
  setInterval(runSchedules, 30000);
}

async function init() {
  await msal.initialize();
  const result = await msal.handleRedirectPromise();
  account = result?.account || msal.getActiveAccount() || msal.getAllAccounts()[0] || null;
  msal.setActiveAccount(account);

  $("reauth").onclick = () => msal.acquireTokenRedirect({ scopes: SCOPES, account });
  $("login").onclick = () => msal.loginRedirect({ scopes: SCOPES });
  $("logout").onclick = () => msal.logoutRedirect({ account });
  $("clear").onclick = async () => {
    try {
      await clearPresence(true);
      msg("已清除手動狀態");
      setTimeout(refreshCurrent, 1500);
    } catch (e) {
      msg(`清除失敗：${e.message}`, true);
    }
  };

  renderButtons();
  if (account) {
    $("signed-out").hidden = true;
    $("signed-in").hidden = false;
    $("user").textContent = account.username;
    refreshCurrent();
    initSchedules();
  }
}

init().catch((e) => msg(e.message, true));
