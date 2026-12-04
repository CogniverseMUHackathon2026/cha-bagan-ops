export const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;

/** Percent with precision that adapts to the magnitude (0.048% vs 14.2%). */
export function pctSmart(x: number) {
  const v = x * 100;
  if (v === 0) return "0%";
  if (v < 0.1) return `${v.toFixed(3)}%`;
  if (v < 1) return `${v.toFixed(2)}%`;
  return `${v.toFixed(1)}%`;
}

export const int = (n: number) => n.toLocaleString("en-US");

export const burn = (b: number) => (b >= 100 ? `${b.toFixed(0)}×` : b >= 10 ? `${b.toFixed(1)}×` : `${b.toFixed(2)}×`);

/** Times are shown in the platform's zone (+06:00, Asia/Dhaka), never the viewer's. */
export function hhmmss(ms: number) {
  return new Date(ms + 6 * 3600_000).toISOString().slice(11, 19);
}
export function hhmm(ms: number) {
  return new Date(ms + 6 * 3600_000).toISOString().slice(11, 16);
}
export function dateLong(ms: number) {
  const d = new Date(ms + 6 * 3600_000);
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

export function minutes(m: number) {
  if (m < 1) return `${Math.round(m * 60)} s`;
  if (m < 60) return `${m % 1 === 0 ? m : m.toFixed(1)} min`;
  const h = m / 60;
  if (h < 48) return `${h % 1 === 0 ? h : h.toFixed(1)} h`;
  return `${(h / 24).toFixed(h % 24 === 0 ? 0 : 1)} d`;
}

export const who = (email?: string | null) => (email ? email.split("@")[0] : "unknown");

export function initials(email?: string | null) {
  const n = who(email);
  const parts = n.split(/[._-]/).filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts[1]?.[0] ?? "")).toUpperCase();
}
