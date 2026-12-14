"""
DTE Maps Statistics Endpoint

Provides time-series statistics (tree cover, standing deadwood) aggregated within
a user-drawn polygon. Uses per-type thresholds: tree cover >10%, deadwood >50%.

Reads data directly from COG files on the local filesystem.
"""

import math
import re
import logging
from pathlib import Path
from typing import Literal, Optional

import numpy as np
import rasterio
from rasterio.mask import mask as rasterio_mask
from pyproj import Geod
from shapely.geometry import shape, mapping
from shapely.ops import transform
from pyproj import Transformer
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from shared.settings import settings


logger = logging.getLogger(__name__)

router = APIRouter(prefix="/dte-stats", tags=["dte-stats"])

# Max polygon area in km²
MAX_AREA_KM2 = 1000.0

# Pixel resolution in EPSG:3857 Mercator units (from actual COG metadata).
# IMPORTANT: This is NOT real ground distance. In Web Mercator, distances are
# inflated by 1/cos(lat), so areas are inflated by 1/cos²(lat).
# Use compute_pixel_area_ha() to get the real ground-level pixel area.
PIXEL_SIZE_MERCATOR = 19.109257
PIXEL_AREA_MERCATOR_M2 = PIXEL_SIZE_MERCATOR * PIXEL_SIZE_MERCATOR  # ~365.16 m² (in projection units)

# Per-type cover thresholds: a pixel is counted as "affected" if its
# fractional cover exceeds this value.
TREE_COVER_THRESHOLD = 0.10  # 10% — captures sparse forests and open canopy
DEADWOOD_THRESHOLD = 0.50    # 50% — high confidence for standing deadwood

# COG filename patterns per model version
COG_PATTERN = re.compile(
	r"run_v1004_v1000_crop_half_fold_None_checkpoint_199_(deadwood|forest)_(\d{4})\.cog\.tif"
)
COG_PATTERN_V2 = re.compile(
	r"run_v2004_seasonal_filter_fold_None_epoch_3_(deadwood|forest)_(\d{4})\.cog\.tif"
)
COG_PATTERN_V5 = re.compile(
	r"run_v5001_v5000_no_early_stop_fold_None_checkpoint_19_(deadwood|forest)_(\d{4})\.cog\.tif"
)
# The day of year each v5 processing block was predicted for (same every year).
INFERENCE_DAY_OF_YEAR_COG_V5 = "run_v5001_v5000_no_early_stop_fold_None_checkpoint_19_inference_day_of_year.cog.tif"


# --- Request / Response Models ---

class PolygonStatsRequest(BaseModel):
	"""Request body with a GeoJSON polygon in EPSG:4326."""
	polygon: dict = Field(
		...,
		description="GeoJSON Polygon geometry in EPSG:4326",
		json_schema_extra={
			"example": {
				"type": "Polygon",
				"coordinates": [[[10.64, 51.77], [10.70, 51.77], [10.70, 51.80], [10.64, 51.80], [10.64, 51.77]]]
			}
		}
	)
	model_version: Literal["v1", "v2", "v5"] = Field(
		default="v1",
		description="Model version to use for statistics ('v1', 'v2' or 'v5')",
	)


class YearStats(BaseModel):
	"""Statistics for a single year."""
	year: int
	# Threshold-based (binary): pixel count and area where cover > threshold
	deadwood_pixel_count: Optional[int] = Field(None, description="Pixels with mortality cover > threshold")
	deadwood_area_ha: Optional[float] = Field(None, description="Area affected by standing deadwood (ha)")
	tree_cover_pixel_count: Optional[int] = Field(None, description="Pixels with tree cover > threshold")
	tree_cover_area_ha: Optional[float] = Field(None, description="Tree-covered area (ha)")
	# Continuous (fractional): weighted sum and mean of fractional cover
	deadwood_continuous_area_ha: Optional[float] = Field(None, description="Deadwood fractional cover weighted area (ha)")
	deadwood_mean_pct: Optional[float] = Field(None, description="Mean deadwood fractional cover (%)")
	tree_cover_continuous_area_ha: Optional[float] = Field(None, description="Tree cover fractional cover weighted area (ha)")
	tree_cover_mean_pct: Optional[float] = Field(None, description="Mean tree fractional cover (%)")


class CoverageBounds(BaseModel):
	"""Geographic bounds of the available COG data in EPSG:4326."""
	min_lon: float
	min_lat: float
	max_lon: float
	max_lat: float


class InferenceDayOfYear(BaseModel):
	"""Days of year (1-366) the maps were predicted for inside the polygon."""
	min: int
	median: int = Field(..., description="Median over the polygon's pixels")
	max: int


class PolygonStatsResponse(BaseModel):
	"""Response with time-series statistics."""
	polygon_area_km2: float = Field(..., description="Geodesic area of the polygon in km²")
	tree_cover_threshold_pct: float = Field(..., description="Tree cover threshold (e.g. 10 means >10%)")
	deadwood_threshold_pct: float = Field(..., description="Deadwood threshold (e.g. 50 means >50%)")
	available_years: list[int] = Field(..., description="Years with data")
	stats: list[YearStats] = Field(..., description="Per-year statistics")
	coverage_bounds: Optional[CoverageBounds] = Field(None, description="Geographic bounds of available data")
	inference_day_of_year: Optional[InferenceDayOfYear] = Field(
		None, description="Prediction dates inside the polygon; only for model versions that have them"
	)


# --- Utility functions ---

def compute_pixel_area_ha(centroid_lat_deg: float) -> float:
	"""
	Compute the real ground-level area of a single pixel in hectares,
	corrected for Web Mercator projection distortion at the given latitude.

	In EPSG:3857, a "meter" at latitude phi corresponds to cos(phi) real meters
	on the ground. So pixel area in real m² = mercator_area * cos²(lat).
	"""
	cos_lat = math.cos(math.radians(centroid_lat_deg))
	real_area_m2 = PIXEL_AREA_MERCATOR_M2 * cos_lat * cos_lat
	return real_area_m2 / 10_000


def compute_geodesic_area_km2(geojson_polygon: dict) -> float:
	"""Compute geodesic area of a GeoJSON polygon (EPSG:4326) in km²."""
	geod = Geod(ellps="WGS84")
	geom = shape(geojson_polygon)
	# geod.geometry_area_perimeter returns (area_m2, perimeter_m)
	area_m2, _ = geod.geometry_area_perimeter(geom)
	return abs(area_m2) / 1_000_000


def discover_available_cogs(maps_dir: Path, pattern: re.Pattern = COG_PATTERN) -> dict[str, dict[int, Path]]:
	"""
	Scan a dte_maps directory and return available COGs grouped by type and year.
	Returns: {"deadwood": {2020: Path(...), ...}, "forest": {2020: Path(...), ...}}
	"""
	result: dict[str, dict[int, Path]] = {"deadwood": {}, "forest": {}}

	if not maps_dir.exists():
		logger.warning(f"DTE maps directory does not exist: {maps_dir}")
		return result

	for f in maps_dir.iterdir():
		m = pattern.match(f.name)
		if m:
			cog_type = m.group(1)
			year = int(m.group(2))
			result[cog_type][year] = f

	return result


class CogStats:
	"""Results from a single COG raster analysis."""
	__slots__ = (
		"threshold_count", "threshold_area_ha",
		"continuous_area_ha", "mean_pct", "valid_count",
	)

	def __init__(
		self,
		threshold_count: int,
		threshold_area_ha: float,
		continuous_area_ha: float,
		mean_pct: float,
		valid_count: int,
	):
		self.threshold_count = threshold_count
		self.threshold_area_ha = threshold_area_ha
		self.continuous_area_ha = continuous_area_ha
		self.mean_pct = mean_pct
		self.valid_count = valid_count


def compute_stats_for_cog(
	cog_path: Path,
	polygon_3857: dict,
	pixel_area_ha: float,
	threshold: float = 0.10,
) -> CogStats:
	"""
	Compute both threshold-based and continuous statistics for a single COG
	within a polygon, in a single raster pass.

	Args:
		cog_path: Path to the COG file
		polygon_3857: GeoJSON polygon in EPSG:3857
		pixel_area_ha: Real ground-level pixel area in hectares (latitude-corrected)
		threshold: Fractional cover threshold (0.0-1.0), default 0.20

	Returns:
		CogStats with threshold and continuous results
	"""
	with rasterio.open(str(cog_path)) as src:
		out_image, out_transform = rasterio_mask(
			src,
			[polygon_3857],
			crop=True,
			nodata=0,
			filled=True,
		)

		band = out_image[0].astype(np.float64)
		fractional = band / 255.0

		# Valid pixels: value > 0 (nodata pixels are 0)
		valid_mask = fractional > 0
		valid_count = int(np.sum(valid_mask))

		if valid_count == 0:
			return CogStats(0, 0.0, 0.0, 0.0, 0)

		valid_values = fractional[valid_mask]

		# Threshold-based: count pixels exceeding the threshold
		affected_count = int(np.sum(valid_values > threshold))
		threshold_area_ha = affected_count * pixel_area_ha

		# Continuous: weighted sum and mean of fractional cover
		continuous_area_ha = float(np.sum(valid_values) * pixel_area_ha)
		mean_pct = float(np.mean(valid_values) * 100)

		return CogStats(
			threshold_count=affected_count,
			threshold_area_ha=threshold_area_ha,
			continuous_area_ha=continuous_area_ha,
			mean_pct=mean_pct,
			valid_count=valid_count,
		)


def compute_inference_day_of_year(cog_path: Path, polygon_3857: dict) -> Optional[InferenceDayOfYear]:
	"""Summarise the prediction dates inside a polygon; None when it has none."""
	with rasterio.open(str(cog_path)) as src:
		# all_touched: the date pixels are coarse, so a small polygon may hold no pixel centre.
		out_image, _ = rasterio_mask(src, [polygon_3857], crop=True, nodata=0, filled=True, all_touched=True)
	days = out_image[0][out_image[0] > 0]
	if days.size == 0:
		return None
	return InferenceDayOfYear(min=int(days.min()), median=int(round(float(np.median(days)))), max=int(days.max()))


def transform_polygon_4326_to_3857(geojson_polygon: dict) -> dict:
	"""Transform a GeoJSON polygon from EPSG:4326 to EPSG:3857."""
	transformer = Transformer.from_crs("EPSG:4326", "EPSG:3857", always_xy=True)
	geom = shape(geojson_polygon)
	geom_3857 = transform(transformer.transform, geom)
	return mapping(geom_3857)


def compute_coverage_bounds(cog_map: dict[str, dict[int, Path]]) -> Optional[CoverageBounds]:
	"""Compute the union of all COG extents in EPSG:4326."""
	transformer = Transformer.from_crs("EPSG:3857", "EPSG:4326", always_xy=True)
	min_x, min_y, max_x, max_y = float("inf"), float("inf"), float("-inf"), float("-inf")
	found = False

	for type_cogs in cog_map.values():
		for path in type_cogs.values():
			try:
				with rasterio.open(str(path)) as src:
					b = src.bounds
					min_x = min(min_x, b.left)
					min_y = min(min_y, b.bottom)
					max_x = max(max_x, b.right)
					max_y = max(max_y, b.top)
					found = True
			except Exception:
				continue

	if not found:
		return None

	lon_min, lat_min = transformer.transform(min_x, min_y)
	lon_max, lat_max = transformer.transform(max_x, max_y)
	return CoverageBounds(
		min_lon=round(lon_min, 6),
		min_lat=round(lat_min, 6),
		max_lon=round(lon_max, 6),
		max_lat=round(lat_max, 6),
	)


# --- Endpoint ---

@router.post("/polygon", response_model=PolygonStatsResponse)
def get_polygon_stats(request: PolygonStatsRequest):
	"""
	Compute time-series forest cover and deadwood statistics within a polygon.

	The polygon must be GeoJSON in EPSG:4326. Maximum area is 1000 km².
	Returns per-year statistics including mean percentage, pixel count,
	and area-weighted coverage in hectares.
	"""
	polygon = request.polygon

	# Validate polygon type
	if polygon.get("type") != "Polygon":
		raise HTTPException(status_code=400, detail="Geometry must be a Polygon")

	coords = polygon.get("coordinates")
	if not coords or len(coords) == 0 or len(coords[0]) < 4:
		raise HTTPException(status_code=400, detail="Polygon must have at least 3 vertices")

	# Compute geodesic area and validate
	area_km2 = compute_geodesic_area_km2(polygon)
	if area_km2 > MAX_AREA_KM2:
		raise HTTPException(
			status_code=400,
			detail=f"Polygon area ({area_km2:.2f} km²) exceeds maximum ({MAX_AREA_KM2} km²)"
		)

	if area_km2 < 0.0001:
		raise HTTPException(status_code=400, detail="Polygon is too small")

	# Discover available COGs for the requested model version
	if request.model_version == "v2":
		maps_dir = settings.dte_maps_v2_path
		cog_map = discover_available_cogs(maps_dir, COG_PATTERN_V2)
	elif request.model_version == "v5":
		maps_dir = settings.dte_maps_v5_path
		cog_map = discover_available_cogs(maps_dir, COG_PATTERN_V5)
	else:
		maps_dir = settings.dte_maps_path
		cog_map = discover_available_cogs(maps_dir, COG_PATTERN)

	all_years = sorted(set(list(cog_map["deadwood"].keys()) + list(cog_map["forest"].keys())))

	if not all_years:
		raise HTTPException(
			status_code=404,
			detail=f"No DTE map COGs found in {maps_dir}"
		)

	# Compute latitude-corrected pixel area from polygon centroid
	poly_geom_4326 = shape(polygon)
	centroid = poly_geom_4326.centroid
	pixel_area_ha = compute_pixel_area_ha(centroid.y)
	logger.info(
		f"Polygon centroid: lat={centroid.y:.4f}, lon={centroid.x:.4f} — "
		f"pixel area: {pixel_area_ha:.6f} ha (cos²-corrected from {PIXEL_AREA_MERCATOR_M2/10000:.6f} ha Mercator)"
	)

	# Transform polygon to EPSG:3857 for raster operations
	polygon_3857 = transform_polygon_4326_to_3857(polygon)

	# Log polygon bounds for debugging
	poly_geom = shape(polygon_3857)
	pb = poly_geom.bounds
	logger.info(f"Polygon bounds (3857): minx={pb[0]:.1f}, miny={pb[1]:.1f}, maxx={pb[2]:.1f}, maxy={pb[3]:.1f}")

	# Compute stats for each year
	stats: list[YearStats] = []

	for year in all_years:
		year_stats = YearStats(year=year)

		# Deadwood (standing deadwood / mortality) — threshold 50%
		if year in cog_map["deadwood"]:
			try:
				cog_path = cog_map["deadwood"][year]
				s = compute_stats_for_cog(cog_path, polygon_3857, pixel_area_ha, threshold=DEADWOOD_THRESHOLD)
				year_stats.deadwood_pixel_count = s.threshold_count
				year_stats.deadwood_area_ha = round(s.threshold_area_ha, 4)
				year_stats.deadwood_continuous_area_ha = round(s.continuous_area_ha, 4)
				year_stats.deadwood_mean_pct = round(s.mean_pct, 2)
				logger.info(
					f"Deadwood {year}: threshold={s.threshold_count}px/{s.threshold_area_ha:.4f}ha, "
					f"continuous={s.continuous_area_ha:.4f}ha, mean={s.mean_pct:.2f}%"
				)
			except Exception as e:
				logger.error(f"Error computing deadwood stats for {year}: {e}", exc_info=True)

		# Tree cover — threshold 10%
		if year in cog_map["forest"]:
			try:
				cog_path = cog_map["forest"][year]
				s = compute_stats_for_cog(cog_path, polygon_3857, pixel_area_ha, threshold=TREE_COVER_THRESHOLD)
				year_stats.tree_cover_pixel_count = s.threshold_count
				year_stats.tree_cover_area_ha = round(s.threshold_area_ha, 4)
				year_stats.tree_cover_continuous_area_ha = round(s.continuous_area_ha, 4)
				year_stats.tree_cover_mean_pct = round(s.mean_pct, 2)
				logger.info(
					f"Tree cover {year}: threshold={s.threshold_count}px/{s.threshold_area_ha:.4f}ha, "
					f"continuous={s.continuous_area_ha:.4f}ha, mean={s.mean_pct:.2f}%"
				)
			except Exception as e:
				logger.error(f"Error computing tree cover stats for {year}: {e}", exc_info=True)

		stats.append(year_stats)

	inference_day_of_year = None
	day_of_year_cog = maps_dir / INFERENCE_DAY_OF_YEAR_COG_V5
	if request.model_version == "v5" and day_of_year_cog.exists():
		try:
			inference_day_of_year = compute_inference_day_of_year(day_of_year_cog, polygon_3857)
		except Exception as e:
			logger.error(f"Error computing inference day of year: {e}", exc_info=True)

	return PolygonStatsResponse(
		polygon_area_km2=round(area_km2, 4),
		tree_cover_threshold_pct=TREE_COVER_THRESHOLD * 100,
		deadwood_threshold_pct=DEADWOOD_THRESHOLD * 100,
		available_years=all_years,
		stats=stats,
		inference_day_of_year=inference_day_of_year,
	)
