import type { MapModelVersion } from "../utils/getDeadwoodCOGUrl";

export const SATELLITE_MAP_RELEASE_SLUG = "sentinel-2-satellite-map";

export interface SatelliteMapVersion {
  version: MapModelVersion;
  released: string;
  // What changed compared with the previous public version
  changes: string[];
  knownIssues: string[];
}

// Text above the version cards on the release page; the contact email follows it.
export const SATELLITE_MAP_VERSIONS_INTRO =
  "Questions and feedback are welcome:";

// Newest first. The first entry is the default on the map and the one offered for download.
export const SATELLITE_MAP_VERSIONS: SatelliteMapVersion[] = [
  {
    version: "v5",
    released: "November 2026",
    changes: [
      "2017 and 2018 are fixed: they were consistently underestimated before and are now stable and consistent with the other years.",
      "Cloud artifacts almost completely removed. A new anomaly filter removes the remaining clouds that the cloud detection model failed to catch, which caused artifacts in v1.",
      "Tree cover and deadwood cover are more consistent year over year than in v1 due to a change in the loss function.",
      "The training data approximately doubled in number of sites compared to v1, which should make the model more robust in underrepresented regions.",
      "Deadwood cover now stays below tree cover, as the model definition states. In v1, deadwood cover could exceed tree cover by around 20% in heavy mortality spots. A new constraint in the loss function largely removes the issue, and where it still occurs the difference is a few percentage points.",
      "Prediction dates changed due to a change in the computation of the maximum greenness period (see preprint). For some regions in southern Europe, the phenology preprocessing contained a code error. Dates differ from v1 by a median of 20 days.",
      "Small cover values are no longer clipped to zero (v1 set values below 4% to 0).",
      "Includes a model uncertainty of each pixel, expressed as a standard deviation. This is very experimental and should be interpreted with care (see the preprint). It is only available in the download, not on the map on the website.",
      "Methodology of v5 is consistent with current Version 3 of preprint: https://eartharxiv.org/repository/view/11912/",
    ],
    knownIssues: [
      "Some areas without forest may show an overestimate of tree cover but limited to low fractional cover values (<20%).",
      "Around the Mediterranean, 116 processing blocks are predicted for a date in winter (December to February), following the winter-green herbaceous vegetation. Leafless deciduous trees, orchards and vineyards can show up as standing deadwood there. Use inference_day_of_year.tif to find these area as reference.",
      "36 processing blocks have no 2025 value, because their prediction date lies after the last available Sentinel-2 composite of 2025 in our archive. Most are in northern Scotland, Orkney and Shetland.",
    ],
  },
  {
    version: "v1",
    released: "February 2026",
    changes: [
      "First public release of the annual Europe maps for 2017 to 2025.",
    ],
    knownIssues: [
      "2017 and 2018 consistently underestimate tree cover and deadwood cover.",
      "Cloud-like artifacts at many sites, where tree cover and deadwood cover are about 20% off.",
      "Deadwood cover can exceed tree cover by around 20% in heavy mortality spots.",
      "Prediction dates were sampled from the phenology look-up at the wrong longitude.",
    ],
  },
];

export const SATELLITE_MAP_CONTACT_EMAIL = "clemens.mosig@uni-leipzig.de";

export const LATEST_SATELLITE_MAP_VERSION = SATELLITE_MAP_VERSIONS[0];

// Only the latest version is offered for download.
const DOWNLOAD_FOLDER_URL =
  "https://data.rsc4earth.de/download/deadtrees.earth_maps/v5_europe_composite_epsg_3035/";

// 2025 back to 2017
const DOWNLOAD_YEARS = Array.from({ length: 2025 - 2017 + 1 }, (_, i) => 2025 - i);

export interface SatelliteMapDownloadFile {
  label: string;
  url: string;
  size: string;
}

const downloadFile = (fileName: string, label: string, size: string) => ({
  label,
  url: `${DOWNLOAD_FOLDER_URL}${fileName}`,
  size,
});

export const SATELLITE_MAP_DOWNLOAD = {
  version: LATEST_SATELLITE_MAP_VERSION.version,
  readmeUrl: `${DOWNLOAD_FOLDER_URL}README.md`,
  licenseUrl: `${DOWNLOAD_FOLDER_URL}LICENSE.md`,
  years: DOWNLOAD_YEARS.map((year) => ({
    year,
    treeCover: downloadFile(`tree_cover_${year}.tif`, "Tree cover", "~71 GB"),
    deadwood: downloadFile(
      `standing_deadwood_cover_${year}.tif`,
      "Deadwood cover",
      "~48 GB",
    ),
  })),
  // Applies to all years
  inferenceDayOfYear: downloadFile(
    "inference_day_of_year.tif",
    "Inference day of year",
    "15 MB",
  ),
};
