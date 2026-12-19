import { describe, expect, it } from "vitest";
import { ago, change, day, duration, usd } from "@/lib/format";

describe("format", () => {
  it("shows days in UTC", () => expect([day("2026-12-19"), day("2026-12-19T23:59:00Z")]).toEqual(["19 Dec", "19 Dec"]));
  it("shows dollars with the cents that matter", () =>
    expect([0, 0.004, 0.5, 99.99, 99.999, 1234.5].map(usd)).toEqual(["$0", "<$0.01", "$0.50", "$99.99", "$100", "$1,235"]));
  it("compares with the period before", () =>
    expect([change(112, 100), change(50, 100), change(100, 100), change(5, 0), change(0, 0)]).toEqual([
      "12% more than the period before",
      "50% less than the period before",
      "the same as the period before",
      "up from nothing in the period before",
      "the same as the period before",
    ]));
  it("shows lengths", () => expect([45, 75, 3_700].map(duration)).toEqual(["45s", "1m 15s", "1h 1m"]));
  it("shows how long ago", () => {
    const now = +new Date("2026-12-19T12:00:00Z");
    const at = (h: number) => ago(new Date(now - h * 3_600_000).toISOString(), now);
    expect([at(0.5), at(1), at(47), at(72)]).toEqual(["just now", "1 hour ago", "47 hours ago", "3 days ago"]);
  });
});
