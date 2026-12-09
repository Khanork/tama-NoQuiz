import { describe, expect, it } from "vitest";
import { formatLocalDate, parseLocalDateString } from "@/services/local-date";

describe("parseLocalDateString", () => {
  it("parses YYYY-MM-DD in local time without UTC month shift", () => {
    const parsed = parseLocalDateString("2026-03-01");
    expect(parsed).not.toBeNull();
    expect(parsed!.getFullYear()).toBe(2026);
    expect(parsed!.getMonth()).toBe(2); // March (0-indexed)
    expect(parsed!.getDate()).toBe(1);
    expect(formatLocalDate(parsed!)).toBe("2026-03-01");
  });

  it("rejects impossible calendar dates like Feb 31", () => {
    expect(parseLocalDateString("2026-02-31")).toBeNull();
    expect(parseLocalDateString("")).toBeNull();
    expect(parseLocalDateString("not-a-date")).toBeNull();
  });

  it("parses full ISO timestamps as Date instances", () => {
    const parsed = parseLocalDateString("2026-03-15T12:30:00.000Z");
    expect(parsed).not.toBeNull();
    expect(parsed!.toISOString()).toBe("2026-03-15T12:30:00.000Z");
  });
});
