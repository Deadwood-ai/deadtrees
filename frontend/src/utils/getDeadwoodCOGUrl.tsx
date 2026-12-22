const ASSETS_BASE_URL = "https://data2.deadtrees.earth/assets/v1/";

// Directory and filename prefix (up to the layer name) of each model version's
// COGs, and whether the version has an inference day-of-year layer.
const MODEL_VERSION_COGS = {
  v1: {
    prefix: "dte_maps/run_v1004_v1000_crop_half_fold_None_checkpoint_199_",
    hasInferenceDayOfYear: false,
  },
  v5: {
    prefix: "dte_maps_v5/run_v5001_v5000_no_early_stop_fold_None_checkpoint_19_",
    hasInferenceDayOfYear: true,
  },
} as const;

export type MapModelVersion = keyof typeof MODEL_VERSION_COGS;

export const MAP_MODEL_VERSIONS = Object.keys(MODEL_VERSION_COGS) as MapModelVersion[];

// The version everyone sees first on the satellite maps
export const DEFAULT_MAP_MODEL_VERSION: MapModelVersion = "v5";

const getCOGUrl = (layer: "deadwood" | "forest", year: string, version: MapModelVersion) =>
  `${ASSETS_BASE_URL}${MODEL_VERSION_COGS[version].prefix}${layer}_${year}.cog.tif`;

export const getDeadwoodCOGUrl = (year: string | null, version: MapModelVersion = DEFAULT_MAP_MODEL_VERSION) => {
  if (!year || year.trim() === "") throw new Error("Invalid year for Deadwood COG URL");
  return getCOGUrl("deadwood", year, version);
};

export const getForestCOGUrl = (year: string | null, version: MapModelVersion = DEFAULT_MAP_MODEL_VERSION) => {
  if (!year || year.trim() === "") throw new Error("Invalid year for Forest COG URL");
  return getCOGUrl("forest", year, version);
};

/** The day of year each block was predicted for; null for versions without one. */
export const getInferenceDayOfYearCOGUrl = (version: MapModelVersion) => {
  const { prefix, hasInferenceDayOfYear } = MODEL_VERSION_COGS[version];
  return hasInferenceDayOfYear
    ? `${ASSETS_BASE_URL}${prefix}inference_day_of_year.cog.tif`
    : null;
};

// Default export for backwards compatibility
export default getDeadwoodCOGUrl;
