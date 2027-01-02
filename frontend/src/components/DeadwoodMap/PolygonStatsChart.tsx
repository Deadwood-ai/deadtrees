import { Line } from "@ant-design/charts";

import { palette } from "../../theme/palette";

interface PolygonStatsChartProps {
  data: { year: string; value: number; category: string }[];
  height: number;
}

// The only user of the chart library (330 KB compressed). Load it through
// polygonStatsChartQuery, never with a static import.
const PolygonStatsChart = ({ data, height }: PolygonStatsChartProps) => (
  <Line
    data={data}
    xField="year"
    yField="value"
    colorField="category"
    height={height}
    autoFit
    shapeField="smooth"
    style={{ lineWidth: 2.5 }}
    point={{ shapeField: "circle", sizeField: 4 }}
    scale={{
      color: {
        range: [palette.forest[600], palette.deadwood[500]],
      },
    }}
    axis={{
      y: { title: "Area (ha)", titleFontSize: 12 },
      x: { title: false },
    }}
    legend={{ color: { position: "top" } }}
    area={{
      style: { fillOpacity: 0.15 },
    }}
  />
);

export default PolygonStatsChart;
