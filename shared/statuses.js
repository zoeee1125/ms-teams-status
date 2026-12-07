// 前後端共用：Graph setUserPreferredPresence 允許的組合
export const STATUSES = [
  { label: "可用", availability: "Available", activity: "Available", color: "#6bb700" },
  { label: "忙碌", availability: "Busy", activity: "Busy", color: "#c4314b" },
  { label: "請勿打擾", availability: "DoNotDisturb", activity: "DoNotDisturb", color: "#c4314b" },
  { label: "馬上回來", availability: "BeRightBack", activity: "BeRightBack", color: "#fdb913" },
  { label: "離開", availability: "Away", activity: "Away", color: "#fdb913" },
  { label: "顯示為離線", availability: "Offline", activity: "OffWork", color: "#8a8886" },
];

export const DURATIONS = ["PT30M", "PT1H", "PT4H", "PT8H", "PT24H"];
export const MIN_MINUTES = 5; // Graph 最短持續時間

export const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
export const isTime = (t) => typeof t === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
