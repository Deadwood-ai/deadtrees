import { useRef, useState } from "react";
import axios from "axios";
import { Settings } from "../config";
import { DEFAULT_MAP_MODEL_VERSION } from "../utils/getDeadwoodCOGUrl";

export interface YearStats {
  year: number;
  // Threshold-based (binary)
  deadwood_pixel_count: number | null;
  deadwood_area_ha: number | null;
  tree_cover_pixel_count: number | null;
  tree_cover_area_ha: number | null;
  // Continuous (fractional)
  deadwood_continuous_area_ha: number | null;
  deadwood_mean_pct: number | null;
  tree_cover_continuous_area_ha: number | null;
  tree_cover_mean_pct: number | null;
}

/** Days of year (1-366) the maps were predicted for inside the polygon. */
export interface InferenceDayOfYear {
  min: number;
  median: number;
  max: number;
}

export interface PolygonStatsResponse {
  polygon_area_km2: number;
  tree_cover_threshold_pct: number;
  deadwood_threshold_pct: number;
  available_years: number[];
  stats: YearStats[];
  // Only for model versions with an inference day-of-year layer (v5)
  inference_day_of_year: InferenceDayOfYear | null;
}

export function usePolygonStats() {
  const [data, setData] = useState<PolygonStatsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastRequest = useRef<{ polygon: GeoJSON.Polygon; modelVersion?: string } | null>(null);

  const fetchStats = async (polygon: GeoJSON.Polygon, modelVersion?: string) => {
    lastRequest.current = { polygon, modelVersion };
    setLoading(true);
    setError(null);
    setData(null);

    try {
      console.debug("[PolygonStats] POST", `${Settings.API_URL}/dte-stats/polygon`);
      console.debug("[PolygonStats] Polygon:", JSON.stringify(polygon));
      const response = await axios.post<PolygonStatsResponse>(
        `${Settings.API_URL}/dte-stats/polygon`,
        { polygon, model_version: modelVersion ?? DEFAULT_MAP_MODEL_VERSION },
      );
      console.debug("[PolygonStats] Response:", JSON.stringify(response.data));
      setData(response.data);
    } catch (err: unknown) {
      if (axios.isAxiosError(err)) {
        const detail = err.response?.data?.detail;
        setError(typeof detail === "string" ? detail : err.message);
      } else if (err instanceof Error) {
        setError(err.message);
      } else {
        setError("Failed to fetch polygon statistics");
      }
    } finally {
      setLoading(false);
    }
  };

  const retry = () => {
    if (lastRequest.current) void fetchStats(lastRequest.current.polygon, lastRequest.current.modelVersion);
  };

  const reset = () => {
    lastRequest.current = null;
    setData(null);
    setError(null);
    setLoading(false);
  };

  return { data, loading, error, fetchStats, retry, reset };
}
