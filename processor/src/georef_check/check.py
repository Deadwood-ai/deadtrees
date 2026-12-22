"""Run the georeferencing check for one orthophoto."""

from __future__ import annotations

import time
from dataclasses import asdict, dataclass, field

import numpy as np

from .evidence import RULES, Assessment, ReferenceEvidence, combine, footprint_samples, measure_reference
from .matcher import match
from .references import fetch_references
from .source import aoi_only, read_source
from .versions import CheckVersion

# a footprint centred this close (~110 m) to the equator or prime meridian has
# lost a coordinate; a real site so close that also matches nothing is rare
NULL_LINE_DEG = 0.001


@dataclass
class GeorefCheck:
	assessment: Assessment
	references: list[ReferenceEvidence]
	reference_errors: dict
	used_aoi: bool
	grid: dict
	seconds: float
	gross: str | None = None  # reason when coordinates look lost, not just shifted
	details: dict = field(default_factory=dict)

	@property
	def decision(self) -> str:
		return self.assessment.decision


def _to_lonlat(pairs: list[list[float]], grid) -> list[list[float]]:
	if not pairs:
		return []
	p = np.asarray(pairs)
	lon_a, lat_a = grid.lonlat(p[:, :2])
	lon_b, lat_b = grid.lonlat(p[:, 2:])
	return np.round(np.column_stack((lon_a, lat_a, lon_b, lat_b, p[:, 4:])), 7).tolist()


def _matches_on(region: np.ndarray, a: np.ndarray, b: np.ndarray, scores: np.ndarray):
	"""The matches whose drone pixel lies in `region`. RoMa also matches the neutral fill
	where the COG has no data; those matches cannot agree with any fit and would dilute
	the inlier fraction of narrow or ragged orthos (DT-1694)."""
	px = np.clip(np.rint(a).astype(int), 0, [region.shape[1] - 1, region.shape[0] - 1])
	keep = region[px[:, 1], px[:, 0]]
	return a[keep], b[keep], scores[keep]


def run_georef_check(version: CheckVersion, cog_path: str, aoi_4326: dict | None) -> GeorefCheck:
	started = time.monotonic()
	source = read_source(cog_path, aoi_4326)
	grid = source.grid
	centre = grid.lonlat(np.array([[grid.width / 2, grid.height / 2]]))
	lon, lat = float(centre[0][0]), float(centre[1][0])
	footprint, edge = footprint_samples(source.mask)
	refs, errors = fetch_references(grid, (lon, lat))
	evidence = [
		measure_reference(
			r.provider, r.group, *_matches_on(source.data, *match(version.name, source.image, r.image, source.data)), footprint, edge, grid
		)
		for r in refs
	]
	assessment = combine(evidence)
	retried = False
	if assessment.decision == 'uncertain' and source.used_aoi and refs:
		# one retry with only the AOI visible to the matcher; it counts only if it
		# decides (tuned on 100 audited datasets: +2 decisions, no new wrong calls)
		masked = aoi_only(source)
		retry = [
			measure_reference(
				r.provider, r.group, *_matches_on(source.mask, *match(version.name, masked, r.image, source.mask)), footprint, edge, grid
			)
			for r in refs
		]
		retried_assessment = combine(retry)
		if retried_assessment.decision != 'uncertain':
			evidence, assessment, retried = retry, retried_assessment, True
	for e in evidence:
		e.sample_pairs = _to_lonlat(e.sample_pairs, grid)
	gross = None
	# references were fetched (no outage), nothing matches at all, and the image
	# sits on the equator or the prime meridian: its coordinates were lost
	on_null_line = abs(lat) < NULL_LINE_DEG or abs(lon) < NULL_LINE_DEG
	if assessment.decision == 'uncertain' and refs and not any(e.matrix for e in evidence) and on_null_line:
		gross = 'on_null_line'
		assessment = Assessment('poor', 'gross', gross, None, 0, 0.0, 0.0)
	details = {
		'rules_version': version.rules_version,
		'rules': asdict(RULES),
		'model_version': version.model_version,
		'native_m_per_px': round(source.native_m_per_px, 4),
		'aoi_masked_retry': retried,
		'grid_m_per_px': round(grid.metres_per_pixel(), 4),
		'centre_lonlat': [round(lon, 6), round(lat, 6)],
		'references': {r.provider: {'group': r.group, 'zoom': r.zoom, 'viewer': r.viewer} for r in refs},
	}
	return GeorefCheck(
		assessment=assessment,
		references=evidence,
		reference_errors=errors,
		used_aoi=source.used_aoi,
		grid={'bounds_3857': list(grid.bounds), 'width': grid.width, 'height': grid.height},
		seconds=round(time.monotonic() - started, 1),
		gross=gross,
		details=details,
	)
