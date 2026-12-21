import { describe, expect, it } from "vitest";
import { previousRange } from "./dateRange";
describe("previousRange", () => {
  it("day", () => expect(previousRange("day", "2026-12-18", "2026-12-18")).toEqual({ from: "2026-12-17", to: "2026-12-17", label: "last day" }));
  it("week", () => expect(previousRange("week", "2026-12-14", "2026-12-20")).toMatchObject({ from: "2026-12-07", to: "2026-12-13", label: "last week" }));
  it("month", () => expect(previousRange("month", "2026-03-01", "2026-03-31")).toMatchObject({ from: "2026-02-01", to: "2026-02-28", label: "last month" }));
  it("quarter", () => expect(previousRange("quarter", "2026-01-01", "2026-03-31")).toMatchObject({ from: "2025-10-01", to: "2025-12-31" }));
  it("year", () => expect(previousRange("year", "2026-01-01", "2026-12-31")).toMatchObject({ from: "2025-01-01", to: "2025-12-31", label: "last year" }));
  it("custom range", () => expect(previousRange("day", "2026-12-10", "2026-12-12")).toEqual({ from: "2026-12-07", to: "2026-12-09", label: "previous period" }));
});
