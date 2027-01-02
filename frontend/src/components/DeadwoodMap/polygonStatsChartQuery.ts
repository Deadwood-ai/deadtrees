import { queryOptions } from "@tanstack/react-query";

import { importWithOwnRetry } from "../../utils/staleBuild";

// The chart library is fetched when drawing starts, so it is usually there by
// the time the statistics window opens. The window shows a failed load itself:
// the numbers and the map stay, and only the chart asks for another try.
export const polygonStatsChartQuery = queryOptions({
  queryKey: ["polygon-stats-chart-module"],
  queryFn: async () =>
    (await importWithOwnRetry(() => import("./PolygonStatsChart"))).default,
  staleTime: Infinity,
  networkMode: "always",
  retry: 1,
});
