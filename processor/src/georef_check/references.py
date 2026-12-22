"""Reference imagery for the georeferencing check, on the drone image's grid.

Providers come from the registry in providers.py. XYZ tiles covering the grid's
EPSG:3857 bounds are mosaicked at the coarsest zoom that still resolves the grid
(capped by a tile budget) and resampled onto the grid; WMS and ArcGIS export
services render the grid extent directly. Keyed providers are used only when their
key is set.

A provider either answers (with imagery, or with nothing for this place: a 404, a
placeholder tile or a blank picture, which every run sees the same) or is
unavailable this time: a timeout, a lost connection, a 429 or a gateway error,
after one more try. A check with an unavailable provider would rest on fewer
references than the next run's, so fetch_references raises ReferencesUnavailable
and the stage tries again later.
"""

from __future__ import annotations

import hashlib
import io
import math
import re
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

import numpy as np
import requests
from PIL import Image

from shared.settings import settings

from .evidence import Grid
from .providers import REGISTRY, Provider

WORLD = 40075016.68557849
TILE_BUDGET = 45
# Esri Clarity and others have no tiles above z18 in many rural areas and
# answer 404; the mosaic then retries this many zoom levels lower
MISSING_TILE_FALLBACK = 2
USER_AGENT = 'DeadTrees-georeferencing-check/1.0 (+https://deadtrees.earth)'
# Where Esri World Imagery has no picture at a zoom, it answers 200 with this grey "Map data
# not yet available" JPEG (frontend/src/utils/imageryTileFallback.ts); Bing answers with its
# own empty tile and the header X-VE-Tile-Info: no-tile. Both are missing tiles.
ESRI_PLACEHOLDER_BYTES = 2521
ESRI_PLACEHOLDER_SHA256 = '9eafd300d61393184a4abc1d458564cfd1cd9b6f9c4e9c74687045c0a0e5b858'
# answers that say "not now": the request is tried once more, and a second one leaves the
# provider unavailable for this run. A 500 is not among them: services answer it for the
# same requests again and again, so it counts like any other failed provider.
TRANSIENT_STATUS = frozenset({429, 502, 503, 504})


@dataclass
class Reference:
	provider: str  # registry name
	group: str  # evidence group (providers.py)
	image: np.ndarray  # (H, W, 3) uint8 on the drone grid
	zoom: int | None = None  # XYZ zoom used; None for WMS/ArcGIS exports
	viewer: dict | None = None  # keyless service description the audit viewer can show


def _session() -> requests.Session:
	s = requests.Session()
	s.headers['User-Agent'] = USER_AGENT
	return s


class Unavailable(RuntimeError):
	"""The provider did not answer this time (TRANSIENT_STATUS twice)."""


class ReferencesUnavailable(Exception):
	"""A provider was unavailable, so the references are not complete."""

	def __init__(self, errors: dict[str, str]):
		super().__init__(', '.join(f'{k}: {v}' for k, v in errors.items()))
		self.errors = errors  # {provider: error} of the unavailable providers


def _transient(e: Exception) -> bool:
	return isinstance(e, (requests.Timeout, requests.ConnectionError, Unavailable))


def _get(session: requests.Session, url: str, **kwargs) -> requests.Response:
	"""GET, once more after a timeout, a lost connection or a TRANSIENT_STATUS."""
	try:
		r = session.get(url, **kwargs)
		if r.status_code not in TRANSIENT_STATUS:
			return r
	except (requests.ConnectionError, requests.Timeout):
		pass
	return session.get(url, **kwargs)


def _placeholder(r: requests.Response) -> bool:
	"""A 200 answer that only says the provider has no imagery here."""
	if 'no-tile' in r.headers.get('X-VE-Tile-Info', ''):
		return True
	return len(r.content) == ESRI_PLACEHOLDER_BYTES and hashlib.sha256(r.content).hexdigest() == ESRI_PLACEHOLDER_SHA256


def _service_exception(r: requests.Response) -> str:
	"""The code of an OGC service exception (e.g. LayerNotDefined), which some WMS send with HTTP 200."""
	found = re.search(r'<ServiceException[^>]*\bcode="([^"]+)"', r.text[:4000]) if 'xml' in r.headers.get('content-type', '') else None
	return f' {found.group(1)}' if found else ''


def _zoom_and_tiles(grid: Grid, max_zoom: int):
	left, bottom, right, top = grid.bounds
	half = WORLD / 2
	z = max(0, min(max_zoom, math.floor(math.log2(WORLD / (256 * grid.res)))))
	while True:
		step = WORLD / 2**z
		x0, x1 = math.floor((left + half) / step), math.floor((right + half) / step)
		y0, y1 = math.floor((half - top) / step), math.floor((half - bottom) / step)
		if (x1 - x0 + 1) * (y1 - y0 + 1) <= TILE_BUDGET or z == 0:
			return z, step, x0, x1, y0, y1
		z -= 1


class MissingTile(RuntimeError):
	"""The provider has no tile here at this zoom (HTTP 404)."""


def mosaic(grid: Grid, url_for, max_zoom: int = 19, session: requests.Session | None = None):
	"""Fetch the tiles covering `grid` (url_for(z, x, y) -> (url, params)) and
	resample them onto it. Returns (image, zoom); raises on any failed tile.
	Missing tiles retry the whole mosaic up to MISSING_TILE_FALLBACK zooms lower."""
	session = session or _session()
	zoom = _zoom_and_tiles(grid, max_zoom)[0]
	lowest = max(zoom - MISSING_TILE_FALLBACK, 0)
	while True:
		try:
			return _mosaic_at(grid, url_for, zoom, session)
		except MissingTile:
			if zoom == lowest:
				raise
			zoom -= 1


def _mosaic_at(grid: Grid, url_for, max_zoom: int, session: requests.Session):
	z, step, x0, x1, y0, y1 = _zoom_and_tiles(grid, max_zoom)

	def fetch(xy):
		x, y = xy
		url, params = url_for(z, x, y)
		r = _get(session, url, params=params, timeout=40)
		# never include the URL: it can carry an API key
		if r.status_code == 404:
			raise MissingTile('tile HTTP 404')
		if r.status_code == 200 and _placeholder(r):
			raise MissingTile('placeholder tile')
		if r.status_code in TRANSIENT_STATUS:
			raise Unavailable(f'tile HTTP {r.status_code}')
		if r.status_code != 200:
			raise RuntimeError(f'tile HTTP {r.status_code}')
		return x, y, Image.open(io.BytesIO(r.content)).convert('RGB').resize((256, 256))

	canvas = Image.new('RGB', ((x1 - x0 + 1) * 256, (y1 - y0 + 1) * 256))
	with ThreadPoolExecutor(max_workers=4) as pool:
		for x, y, tile in pool.map(fetch, [(x, y) for y in range(y0, y1 + 1) for x in range(x0, x1 + 1)]):
			canvas.paste(tile, ((x - x0) * 256, (y - y0) * 256))
	left, bottom, right, top = grid.bounds
	half = WORLD / 2
	box = (
		(left + half) / step * 256 - x0 * 256,
		(half - top) / step * 256 - y0 * 256,
		(right + half) / step * 256 - x0 * 256,
		(half - bottom) / step * 256 - y0 * 256,
	)
	image = canvas.transform((grid.width, grid.height), Image.Transform.EXTENT, box, Image.Resampling.BICUBIC)
	return np.asarray(image), z


def quadkey(x: int, y: int, z: int) -> str:
	"""Bing-style tile key."""
	return ''.join(str(((x >> i) & 1) | (((y >> i) & 1) << 1)) for i in range(z - 1, -1, -1))


def _blank(image: np.ndarray) -> bool:
	return float(np.max(image.reshape(-1, 3).std(axis=0))) < 2


def _render(grid: Grid, provider: Provider, session: requests.Session) -> tuple[np.ndarray, int | None]:
	"""The provider's imagery on `grid`, and the XYZ zoom used (None for renders)."""
	key = getattr(settings, provider.key_setting) if provider.key_setting else None
	params = {provider.key_param: key} if key else None
	if provider.kind == 'xyz':

		def url_for(z, x, y):
			url = provider.url.replace('{-y}', str(2**z - 1 - y)).replace('{zz}', f'{z:02d}')
			return url.replace('{q}', quadkey(x, y, z)).format(z=z, x=x, y=y), params

		return mosaic(grid, url_for, provider.max_zoom, session)
	left, bottom, right, top = grid.bounds
	if provider.kind == 'wms':
		crs = 'CRS' if provider.wms_version == '1.3.0' else 'SRS'
		bbox = f'{left},{bottom},{right},{top}'
		if provider.wms_crs == 'EPSG:4326':
			# the grid's lon/lat box; at a few hundred metres the Mercator/lat-lon
			# difference inside it is far below a pixel, so a resize suffices.
			# WMS 1.3.0 orders EPSG:4326 as lat,lon
			lon, lat = grid.lonlat(np.array([[0.0, grid.height - 1.0], [grid.width - 1.0, 0.0]]))
			w, s, e, n = lon[0], lat[0], lon[1], lat[1]
			bbox = f'{s},{w},{n},{e}' if provider.wms_version == '1.3.0' else f'{w},{s},{e},{n}'
		query = {
			'SERVICE': 'WMS',
			'REQUEST': 'GetMap',
			'VERSION': provider.wms_version,
			'LAYERS': provider.wms_layers,
			'STYLES': '',
			crs: provider.wms_crs,
			'BBOX': bbox,
			'WIDTH': grid.width,
			'HEIGHT': grid.height,
			'FORMAT': provider.image_format,
		}
	elif provider.kind == 'arcgis_export':
		query = {
			'bbox': f'{left},{bottom},{right},{top}',
			'bboxSR': 3857,
			'imageSR': 3857,
			'size': f'{grid.width},{grid.height}',
			'format': 'jpg',
			'f': 'image',
		}
	else:
		raise ValueError(f'unknown provider kind {provider.kind}')
	r = _get(session, provider.url, params={**query, **(params or {})}, timeout=60)
	if r.status_code in TRANSIENT_STATUS:
		raise Unavailable(f'render HTTP {r.status_code}')
	if r.status_code != 200 or not r.headers.get('content-type', '').startswith('image/'):
		# never include the URL: it can carry an API key
		kind = f'{r.headers.get("content-type", "")}{_service_exception(r)}'
		raise RuntimeError(f'render HTTP {r.status_code} {kind}'.strip())
	image = Image.open(io.BytesIO(r.content)).convert('RGB')
	if image.size != (grid.width, grid.height):
		image = image.resize((grid.width, grid.height), Image.Resampling.BICUBIC)
	return np.asarray(image), None


def _viewer(provider: Provider) -> dict | None:
	"""How the audit viewer can show a keyless provider (keys never reach the browser)."""
	if provider.key_setting or provider.kind == 'arcgis_export' or provider.wms_crs != 'EPSG:3857':
		return None
	if provider.kind == 'xyz':
		# the viewer fills {-y} (TMS rows), {zz} (two-digit zoom) and {q} (Bing quadkey) too
		return {'kind': 'xyz', 'url': provider.url, 'max_zoom': provider.max_zoom, 'attribution': provider.attribution}
	return {
		'kind': 'wms',
		'url': provider.url,
		'layers': provider.wms_layers,
		'version': provider.wms_version,
		'format': provider.image_format,
		'attribution': provider.attribution,
	}


def applicable(lon: float, lat: float) -> list[Provider]:
	"""Registry providers for a site: covering it, with their key set, and not
	switched off as restricted (GEOREF_SKIP_RESTRICTED_PROVIDERS)."""
	return [
		p
		for p in REGISTRY
		if p.covers(lon, lat)
		and (not p.key_setting or getattr(settings, p.key_setting))
		and not (p.restricted and settings.GEOREF_SKIP_RESTRICTED_PROVIDERS)
	]


def fetch_references(grid: Grid, centre_lonlat: tuple[float, float]) -> tuple[list[Reference], dict]:
	"""All references, plus {provider: error} for the ones that have none here or failed.
	Raises ReferencesUnavailable when a provider was unavailable."""
	session = _session()
	refs, errors, unavailable = [], {}, {}

	def add(provider: Provider):
		try:
			image, z = _render(grid, provider, session)
		except Exception as e:  # one provider failing must not fail the check
			error = type(e).__name__ + (f': {e}' if isinstance(e, RuntimeError) else '')
			(unavailable if _transient(e) else errors)[provider.name] = error
			return
		if _blank(image):
			errors[provider.name] = 'blank imagery'
			return
		refs.append(Reference(provider.name, provider.group, image, z, _viewer(provider)))

	providers = applicable(*centre_lonlat)
	with ThreadPoolExecutor(max_workers=4) as pool:
		list(pool.map(add, providers))
	if unavailable:
		raise ReferencesUnavailable(unavailable)
	order = {p.name: i for i, p in enumerate(providers)}
	refs.sort(key=lambda r: order[r.provider])
	return refs, errors
