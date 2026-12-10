import { MIN_MINUTES, STATUSES, toMin } from "../shared/statuses.js";

const $ = (id) => document.getElementById(id);
const msg = (text, error = false) => {
  $("msg").textContent = text;
  $("msg").className = error ? "error" : "";
};

const DAY_NAMES = ["日", "一", "二", "三", "四", "五", "六"];
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

// 登入與權杖全部由後端處理，瀏覽器只持有 HttpOnly session cookie
async function api(path, method = "GET", body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401) $("reauth").hidden = false;
    throw Object.assign(new Error(data?.error ?? `HTTP ${res.status}`), { status: res.status });
  }
  return data;
}

// 執行操作並顯示結果
async function attempt(label, action) {
  try {
    await action();
  } catch (e) {
    msg(`${label}失敗：${e.message}`, true);
  }
}

async function refreshCurrent() {
  try {
    const p = await api("/presence");
    const match = STATUSES.find((s) => s.availability === p.availability);
    $("current").textContent = match ? match.label : p.availability;
    document.querySelectorAll(".status").forEach((b) =>
      b.classList.toggle("active", b.dataset.a === p.availability));
  } catch {
    $("current").textContent = "無法讀取";
  }
}
const refreshSoon = () => setTimeout(refreshCurrent, 1500);

async function setStatus(s) {
  const buttons = document.querySelectorAll("button");
  buttons.forEach((b) => (b.disabled = true));
  await attempt("設定", async () => {
    await api("/presence", "POST", { availability: s.availability, duration: $("duration").value });
    msg(`已設定為「${s.label}」`);
    refreshSoon();
  });
  buttons.forEach((b) => (b.disabled = false));
}

function renderButtons() {
  STATUSES.forEach((s) => {
    const b = document.createElement("button");
    b.className = "status";
    b.dataset.a = s.availability;
    const dot = document.createElement("span");
    dot.className = "dot";
    dot.style.background = s.color;
    b.append(dot, s.label);
    b.onclick = () => setStatus(s);
    $("buttons").appendChild(b);
  });
}

const clearStatus = () => attempt("清除", async () => {
  await api("/presence/clear", "POST");
  msg("已清除手動狀態");
  refreshSoon();
});

// ---------- 排程（由 Cloudflare Cron 執行） ----------
let editing = null; // 正在編輯的排程；null 表示新增

function setDays(days) {
  document.querySelectorAll("#days input").forEach((box) => (box.checked = days.includes(Number(box.value))));
}

function resetForm() {
  editing = null;
  setDays([1, 2, 3, 4, 5]);
  $("s-start").value = "09:00";
  $("s-end").value = "12:00";
  $("s-status").selectedIndex = 0;
  $("s-submit").textContent = "新增排程";
  $("s-cancel").hidden = true;
  document.querySelectorAll("#sched-list li").forEach((li) => li.classList.remove("editing"));
}

function startEdit(r) {
  editing = r;
  setDays(r.days);
  $("s-start").value = r.start;
  $("s-end").value = r.end;
  $("s-status").value = r.availability;
  $("s-submit").textContent = "儲存修改";
  $("s-cancel").hidden = false;
  msg("");
  loadSchedules().catch((e) => msg(e.message, true));
  $("sched-form").scrollIntoView({ block: "nearest" });
}

async function loadSchedules() {
  const list = await api("/schedules");
  $("sched-list").replaceChildren(...list.map((r) => {
    const s = STATUSES.find((x) => x.availability === r.availability);
    const days = r.days.length === 7 ? "每天" : "週" + r.days.map((d) => DAY_NAMES[d]).join("、");
    const li = document.createElement("li");
    const text = document.createElement("span");
    const label = document.createElement("strong");
    label.textContent = s?.label ?? r.availability;
    const zone = r.tz === TZ ? "" : `（${r.tz}）`;
    text.append(`${days} ${r.start}–${r.end}${zone} → `, label);
    const edit = document.createElement("button");
    edit.textContent = "編輯";
    edit.onclick = () => startEdit(r);
    const del = document.createElement("button");
    del.textContent = "刪除";
    del.onclick = () => attempt("刪除", async () => {
      const { active } = await api(`/schedules/${r.id}`, "DELETE");
      if (editing?.id === r.id) resetForm();
      await loadSchedules();
      msg("已刪除排程");
      if (active && confirm("這條排程正在生效中，要一併清除目前的手動狀態嗎？")) await clearStatus();
    });
    const actions = document.createElement("span");
    actions.className = "actions";
    actions.append(edit, del);
    li.append(text, actions);
    li.classList.toggle("editing", editing?.id === r.id);
    return li;
  }));
}

// ---------- 執行紀錄（排程套用結果與排程器心跳） ----------
const timeFmt = new Intl.DateTimeFormat("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const ago = (ms) => {
  const m = Math.floor(ms / 60_000);
  return m < 1 ? "不到 1 分鐘前" : m < 60 ? `${m} 分鐘前` : `${Math.floor(m / 60)} 小時前`;
};

let runsSeq = 0; // 較晚送出的請求才能更新畫面，避免舊回應覆蓋新資料
async function loadRuns() {
  const seq = ++runsSeq;
  const { now, cron, runs } = await api("/runs");
  if (seq !== runsSeq) return;
  const age = cron === null ? Infinity : now - cron; // 兩邊都是伺服器時間
  $("cron-status").textContent = cron === null ? "排程器尚未回報執行" : `排程器最近一次執行：${ago(age)}`;
  $("cron-status").classList.toggle("stale", age > 3 * 60_000); // cron 每分鐘一次，超過 3 分鐘視為異常
  $("run-list").replaceChildren(...(runs.length ? runs : [null]).map((r) => {
    const li = document.createElement("li");
    if (!r) {
      li.textContent = "還沒有紀錄";
      return li;
    }
    const s = STATUSES.find((x) => x.availability === r.availability);
    const what = document.createElement("span");
    what.append(`${timeFmt.format(r.at)} ${r.span} → `);
    const label = document.createElement("strong");
    label.textContent = s?.label ?? r.availability;
    what.append(label);
    const result = document.createElement("span");
    result.textContent = r.ok ? "✓ 已套用" : `✗ ${r.error ?? "失敗"}`;
    if (!r.ok) result.className = "run-fail";
    li.append(what, result);
    return li;
  }));
}

// 展開時才更新；排程有變動或每 30 秒自動更新
let runsTimer;
const refreshRuns = () => {
  if (!$("monitor").open) return;
  return loadRuns().catch((e) => {
    if (e.status === 401) clearInterval(runsTimer); // 已登出或授權失效，不必再輪詢
    $("cron-status").textContent = `讀取執行紀錄失敗：${e.message}`;
    $("cron-status").classList.add("stale");
  });
};
function initMonitor() {
  $("monitor").ontoggle = refreshRuns;
  $("runs-refresh").onclick = () => attempt("重新整理", loadRuns);
  runsTimer = setInterval(() => { if (!document.hidden) refreshRuns(); }, 30_000);
}

// 舊版把排程存在瀏覽器，登入後搬到後端一次
async function importLocalSchedules(username) {
  const key = `teams-status:schedules:${username}`;
  let list;
  try { list = JSON.parse(localStorage.getItem(key)); } catch { return; }
  if (!Array.isArray(list)) return;
  let count = 0;
  for (const r of list) {
    try {
      await api("/schedules", "POST", { ...r, tz: TZ });
      count++;
    } catch (e) {
      if (e.status !== 400) return; // 暫時性錯誤：保留，下次再搬
    }
  }
  localStorage.removeItem(key);
  if (count) msg(`已匯入 ${count} 條原本存在瀏覽器的排程`);
}

function initScheduleForm() {
  $("days").replaceChildren(...DAY_NAMES.map((name, i) => {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = i;
    box.checked = i >= 1 && i <= 5;
    label.append(box, name);
    return label;
  }));
  $("s-status").replaceChildren(...STATUSES.map((s) => new Option(s.label, s.availability)));

  $("sched-form").onsubmit = (e) => {
    e.preventDefault();
    const days = [...document.querySelectorAll("#days input:checked")].map((i) => Number(i.value));
    const start = $("s-start").value, end = $("s-end").value;
    if (!days.length) return msg("請至少選一天", true);
    if (toMin(end) - toMin(start) < MIN_MINUTES)
      return msg(`結束時間必須比開始時間晚至少 ${MIN_MINUTES} 分鐘（不支援跨午夜）`, true);
    const availability = $("s-status").value;
    if (editing) {
      const id = editing.id;
      const submit = $("s-submit"), cancel = $("s-cancel");
      submit.disabled = cancel.disabled = true; // 送出期間不能切換編輯對象
      attempt("修改", async () => {
        let result;
        try {
          // 沿用原排程的時區，避免換了瀏覽器時區後時間被重新解讀
          result = await api(`/schedules/${id}`, "PUT", { days, start, end, availability, tz: editing.tz });
        } catch (e) {
          // 排程已被刪除：回到新增模式並重新載入，不要卡在編輯狀態；409（執行中）則保留輸入讓使用者重試
          if (e.status === 404) {
            resetForm();
            await loadSchedules().catch(() => {});
          }
          throw e;
        }
        if (editing?.id === id) resetForm();
        msg(result.applied ? "已儲存修改並立即套用" : "已儲存修改");
        if (result.applied) refreshSoon();
        await loadSchedules().catch((e) => msg(`已儲存修改，但重新載入清單失敗：${e.message}`, true));
        refreshRuns();
        if (result.active && confirm("原本時段的狀態還在生效中，要清除目前的手動狀態嗎？")) await clearStatus();
      }).finally(() => { submit.disabled = cancel.disabled = false; });
      return;
    }
    attempt("新增", async () => {
      const { applied } = await api("/schedules", "POST", { days, start, end, availability, tz: TZ });
      await loadSchedules();
      refreshRuns();
      msg(applied ? "已新增排程並立即套用" : "已新增排程");
      if (applied) refreshSoon();
    });
  };
  $("s-cancel").onclick = resetForm;
}

async function init() {
  const error = new URLSearchParams(location.search).get("error");
  if (error) {
    history.replaceState(null, "", "/");
    msg(`登入失敗（${error}）`, true);
  }

  let me;
  try {
    me = await api("/me");
  } catch (e) {
    $("reauth").hidden = true;
    if (e.status !== 401) msg(e.message, true);
    return;
  }

  $("signed-out").hidden = true;
  $("signed-in").hidden = false;
  $("user").textContent = me.username;
  $("reauth").hidden = !me.needsLogin;
  if (me.needsLogin) msg("授權已失效，排程暫停中，請重新登入", true);

  $("logout").onclick = () => attempt("登出", async () => {
    await api("/logout", "POST");
    location.reload();
  });
  $("revoke").onclick = () => attempt("撤銷", async () => {
    if (!confirm("將刪除你的授權與所有排程，確定嗎？")) return;
    await api("/account", "DELETE");
    location.reload();
  });
  $("clear").onclick = clearStatus;

  renderButtons();
  initScheduleForm();
  initMonitor();
  if (!me.needsLogin) {
    await importLocalSchedules(me.username);
    refreshCurrent();
  }
  await loadSchedules();
}

$("login").onclick = $("reauth").onclick = () => (location.href = "/auth/login");
init().catch((e) => msg(e.message, true));
