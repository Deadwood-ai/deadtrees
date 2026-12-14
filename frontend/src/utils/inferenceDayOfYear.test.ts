import { describe, expect, it } from "vitest";

import { formatDayOfYear } from "./inferenceDayOfYear";

describe("inference day of year", () => {
  it("formats a day of year as a date", () => {
    expect(formatDayOfYear(1)).toBe("1 January");
    expect(formatDayOfYear(196)).toBe("15 July");
    expect(formatDayOfYear(365)).toBe("31 December");
  });
});
