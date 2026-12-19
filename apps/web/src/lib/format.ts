/** Days are UTC, as on GitHub's bill. "2026-12-19" or a full time becomes "19 Dec". */
export const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });

/** Cents below $100, whole dollars above, and "<$0.01" instead of a zero that is not one. */
export function usd(n: number): string {
  if (n > 0 && n < 0.01) return "<$0.01";
  const digits = n !== 0 && n < 99.995 ? 2 : 0;
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** "12% more than the period before". */
export function change(now: number, before: number): string {
  if (before === 0) return now === 0 ? "the same as the period before" : "up from nothing in the period before";
  const pct = Math.round((now / before - 1) * 100);
  return pct === 0 ? "the same as the period before" : `${Math.abs(pct)}% ${pct > 0 ? "more" : "less"} than the period before`;
}

/** 75 becomes "1m 15s". */
export function duration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${seconds % 60}s` : `${seconds}s`;
}

/** "just now", "5 hours ago", "3 days ago". */
export function ago(iso: string, now: number): string {
  const hours = Math.floor((now - +new Date(iso)) / 3_600_000);
  if (hours < 1) return "just now";
  const [n, unit] = hours < 48 ? [hours, "hour"] : [Math.floor(hours / 24), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}
