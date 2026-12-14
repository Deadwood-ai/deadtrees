import { CalendarOutlined } from "@ant-design/icons";

import type { InferenceDayOfYear } from "../../hooks/usePolygonStats";
import { palette } from "../../theme/palette";
import { formatDayOfYear } from "../../utils/inferenceDayOfYear";

/** When in the year the maps inside the analysed area were predicted for. */
export default function PredictionDateSummary({
  days,
}: {
  days: InferenceDayOfYear;
}) {
  const dates =
    days.min === days.max
      ? formatDayOfYear(days.min)
      : `${formatDayOfYear(days.min)} to ${formatDayOfYear(days.max)} (median ${formatDayOfYear(days.median)})`;

  return (
    <div
      className="flex gap-2 text-xs leading-5"
      style={{ color: palette.neutral[700] }}
      data-testid="polygon-prediction-date"
    >
      <CalendarOutlined className="mt-1" />
      <div>
        Values in this area are predicted for {dates}, the same day every year.
      </div>
    </div>
  );
}
