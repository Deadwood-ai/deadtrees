import type { IGeorefCheck, IGeorefReferenceEvidence } from "../types/georefCheck";
import { formatIsoDate } from "./acquisitionDate";

// Readable names for the registry (processor/src/georef_check/providers.json);
// georefCheck.test.ts checks that every registry entry has one.
export const PROVIDER_NAMES: Record<string, string> = {
  mapbox: "Mapbox satellite",
  // dropped from the registry (DT-1667), still named in older checks
  maptiler: "MapTiler satellite",
  "yandex-sat": "Yandex satellite",
  "azure-maps": "Azure Maps imagery",
  "nz-linz-aerial": "LINZ aerial (NZ)",
  "de-bw-dop20": "DOP Baden-Württemberg (DE)",
  "de-by-dop20": "DOP Bavaria (DE)",
  "de-nw-dop10": "DOP North Rhine-Westphalia (DE)",
  "de-th-dop20": "DOP Thuringia (DE)",
  "de-sn-dop20": "DOP Saxony (DE)",
  "de-bebb-dop20": "DOP Brandenburg (DE)",
  "de-be-truedop2024": "TrueDOP Berlin 2024 (DE)",
  "de-ni-dop20": "DOP Lower Saxony (DE)",
  "de-mv-dop20": "DOP Mecklenburg-Vorpommern (DE)",
  "de-st-dop20": "DOP Saxony-Anhalt (DE)",
  "de-he-dop20": "DOP Hesse (DE)",
  "de-sh-dop20": "DOP Schleswig-Holstein (DE)",
  "de-hh-dop": "DOP Hamburg (DE)",
  "de-hb-dop10": "DOP Bremen (DE)",
  "de-rp-dop20": "DOP Rhineland-Palatinate (DE)",
  "de-sl-dop20": "DOP Saarland (DE)",
  "ch-swissimage": "swisstopo SWISSIMAGE",
  "at-basemap-ortho": "basemap.at Orthofoto",
  "fr-ign-bdortho": "IGN BD ORTHO (FR)",
  "es-pnoa-ma": "PNOA (ES)",
  "nl-pdok-ortho-hr": "PDOK luchtfoto (NL)",
  "cz-cuzk-ortofoto": "ČÚZK ortofoto (CZ)",
  "pl-geoportal-orto-std": "Geoportal ortofotomapa (PL)",
  "be-vl-omw": "Flanders orthophoto (BE)",
  "be-wal-ortho-last": "Wallonia orthophoto (BE)",
  "lu-ortho-latest": "Luxembourg orthophoto",
  "ee-maaamet-foto": "Maa- ja Ruumiamet orthophoto (EE)",
  "sk-zbgis-ortofoto": "ZBGIS ortofoto (SK)",
  "si-gurs-dof025": "GURS DOF (SI)",
  "hr-dgu-dof2021_2022": "DGU DOF 2021–22 (HR)",
  "pt-dgt-ortosat2023": "DGT OrtoSat 2023 (PT)",
  "pt-dgt-ortos2021": "DGT orthophoto 2021 (PT)",
  "pt-dgt-ortos2018": "DGT orthophoto 2018 (PT)",
  "it-bz-ortho2023": "South Tyrol orthophoto 2023 (IT)",
  "it-pie-agea2024": "Piedmont AGEA 2024 (IT)",
  "it-tos-ofc2022": "Tuscany orthophoto 2022 (IT)",
  "it-lom-ortofoto2021": "Lombardy orthophoto 2021 (IT)",
  "it-tn-ortho2015": "Trento orthophoto 2015 (IT)",
  "it-pcn-agea2012": "Geoportale Nazionale AGEA 2012 (IT)",
  "us-naip-plus-usgs": "USGS NAIP Plus (US)",
  "us-noaa-west-2023": "NOAA coastal imagery (US)",
  "us-ma-massgis-2025": "MassGIS orthoimagery (US)",
  "us-ny-nysdop-latest": "NYS orthoimagery (US)",
  "ca-on-geoids-2023": "Ontario imagery (CA)",
  "ca-ab-calgary-current": "Calgary orthophoto (CA)",
  "au-qld-latest": "Queensland imagery (AU)",
  "au-nsw-six": "NSW imagery (AU)",
  "au-act-actmapi": "ACTmapi imagery (AU)",
  "au-wa-slip-locate": "Landgate imagery (AU)",
  "jp-gsi-seamlessphoto": "GSI seamless photo (JP)",
  "tw-nlsc-photo2": "NLSC ortho (TW)",
  "br-df-2021": "GeoPortal DF 2021 (BR)",
  "mx-inegi-ortofotos": "INEGI ortofotos (MX)",
  "uy-ide-orto2019": "IDE Uruguay orthophoto 2019",
  "ar-ign-mosaic": "IGN mosaic (AR)",
  "za-ngi-osmza": "NGI aerial (ZA)",
  "za-capetown-2025": "Cape Town aerial 2025 (ZA)",
  "se-lm-minkarta": "Lantmäteriet orthophoto (SE)",
  "gr-ktimatologio": "Ktimatologio orthophoto (GR)",
  "lt-ort10lt": "ORT10LT (LT)",
  "md-ortofoto": "Moldova orthophoto",
  "au-tas-thelist-ortho": "theLIST orthophoto (AU)",
  "au-vic-vicmap-aerial": "Vicmap aerial (AU)",
  "bing-aerial": "Bing aerial",
  "us-wa-king-2025": "King County imagery (US)",
  "us-ca-santaclara-2025": "Santa Clara County imagery (US)",
  "ca-qc-msp-orthos": "Quebec orthophotos (CA)",
  "ge-napr-ortho": "NAPR orthophoto (GE)",
  "esri-clarity": "Esri World Imagery Clarity",
  "ca-bc-openmaps-1m": "British Columbia orthophoto (CA)",
  "me-uzn-dof2025": "UZN orthophoto 2025 (ME)",
  "fi-mml-ortokuva-kapsi": "MML orthophoto (FI)",
  "bg-mzh-ortho2023": "MZH orthophoto 2023 (BG)",
  "bg-mzh-ortho2024": "MZH orthophoto 2024 (BG)",
  "bg-mzh-ortho2025": "MZH orthophoto 2025 (BG)",
  "cy-dls-ortho2019": "DLS orthophoto 2019 (CY)",
  "al-asig-orto2015": "ASIG orthophoto 2015 (AL)",
  "is-natt-grunnkort-loftmynd": "NÁTT aerial photo (IS)",
  "ua-vinnytsia-tg2021": "Vinnytsia orthophoto 2021 (UA)",
  "pt-mad-orto2023": "Madeira orthophoto 2023 (PT)",
  "it-ven-agea2024": "Veneto AGEA 2024 (IT)",
  "it-bas-orto2013": "Basilicata orthophoto 2013 (IT)",
  "it-bas-agea2020": "Basilicata AGEA 2020 (IT)",
  "it-er-agea2020": "Emilia-Romagna AGEA 2020 (IT)",
  "it-er-rer2023_24": "Emilia-Romagna orthophoto 2023–24 (IT)",
  "it-pug-orto2023": "Apulia orthophoto 2023 (IT)",
  "it-sic-orto2022": "Sicily orthophoto 2022 (IT)",
  "it-fvg-trueorto2020": "Friuli Venezia Giulia true orthophoto (IT)",
  "hr-dgu-dof2024": "DGU DOF 2024 (HR)",
  "pa-stri-bci-lidar-ortho2023": "STRI Barro Colorado orthophoto 2023 (PA)",
  "us-ak-ahri-2020": "Alaska high-resolution imagery 2020 (US)",
  "ca-yt-aerial": "Yukon aerial imagery (CA)",
  "ca-sk-sgic-ortho": "SGIC orthophoto (CA)",
  "lc-lidar-ortho2022": "Saint Lucia orthophoto 2022",
  "jm-noaa-melissa-20251031a": "NOAA Hurricane Melissa, 31 Oct 2025 (JM)",
  "jm-noaa-melissa-20251101a": "NOAA Hurricane Melissa, 1 Nov 2025 (JM)",
  "jm-noaa-melissa-20251102b": "NOAA Hurricane Melissa, 2 Nov 2025 (JM)",
  "co-igac-orto-padilla": "IGAC orthophoto (CO)",
  "br-bdgex-ortoimagem-scn25": "BDGEx orthoimage (BR)",
  "ph-namria-orthoimage2011": "NAMRIA orthoimage 2011 (PH)",
  "ph-namria-ortho-yolanda": "NAMRIA post-Yolanda orthoimage (PH)",
  "nc-georep-imagerie": "Géorep imagery (NC)",
  "nz-marlborough-aerials": "Marlborough aerial (NZ)",
  "hk-landsd-imagery": "Lands Department aerial (HK)",
};

// The matcher weights of each check version (processor/src/georef_check/versions.py)
const CHECK_VERSIONS: Record<string, string> = { "romav2.0.1": "v1", "romav2.0.1-ft1": "v2" };

/** Which check version ran and when, e.g. "Check v2 (14 Dec 2026)". */
export function describeCheckVersion(check: Pick<IGeorefCheck, "model_version" | "updated_at">): string {
  const version = CHECK_VERSIONS[check.model_version] ?? check.model_version;
  return `Check ${version} (${formatIsoDate(check.updated_at.slice(0, 10))})`;
}

/** Human name of a reference provider, with its capture date where known. */
export function describeReference(check: IGeorefCheck, provider: string): string {
  const captured = check.metadata.references?.[provider]?.capture_date;
  if (provider === "esri") return "Esri World Imagery (current)";
  // Wayback captures appear only in checks before rules v4 (DT-1675)
  if (provider.startsWith("wayback-")) return `Esri Wayback${captured ? `, captured ${captured}` : ""}`;
  return PROVIDER_NAMES[provider] ?? provider;
}

/** Tile URL of a viewer template for one XYZ tile: {z}/{x}/{y}, {-y} (TMS row
 * order), {zz} (two-digit zoom) and {q} (Bing quadkey). */
export function fillTileTemplate(template: string, z: number, x: number, y: number): string {
  let quadkey = "";
  for (let i = z; i > 0; i--) quadkey += String(((x >> (i - 1)) & 1) | (((y >> (i - 1)) & 1) << 1));
  return template
    .replace("{-y}", String(2 ** z - 1 - y))
    .replace("{zz}", String(z).padStart(2, "0"))
    .replace("{q}", quadkey)
    .replace("{z}", String(z))
    .replace("{x}", String(x))
    .replace("{y}", String(y));
}

/** References worth showing first: the ones that measured an offset, then by inliers. */
export function orderedReferences(check: IGeorefCheck): IGeorefReferenceEvidence[] {
  return [...check.reference_evidence].sort((a, b) => Number(b.p90_m !== null) - Number(a.p90_m !== null) || b.inliers - a.inliers);
}

/** Colour of a match by its offset: green well under 15 m, red over. */
export function offsetColor(metres: number): string {
  if (metres < 7.5) return "#2f9e44";
  if (metres < 15) return "#e8a10c";
  return "#d6336c";
}
