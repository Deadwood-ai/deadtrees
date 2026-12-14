// The v5 satellite maps are predicted for one day of the year per processing
// block (inference_day_of_year.tif): the middle of the growing season there.

// Day-of-year values are read against a non-leap year.
const REFERENCE_YEAR = 2025;

/** 196 -> "15 July" */
export const formatDayOfYear = (dayOfYear: number) =>
  new Date(Date.UTC(REFERENCE_YEAR, 0, Math.round(dayOfYear))).toLocaleDateString(
    "en-GB",
    { day: "numeric", month: "long", timeZone: "UTC" },
  );
