"""Inputs of the stages and audit checks that run from stored outputs (date estimate,
georeferencing check, dataset evaluation, prediction quality)."""

import logging
from contextlib import contextmanager
from pathlib import Path
from typing import Callable, Iterator, TypeVar

import httpx
import rasterio
from rasterio.errors import RasterioIOError


from shared.logger import logger
from shared.logging import LogContext
from shared.models import Cog
from shared.pagination import iter_pages_by_id
from shared.settings import settings

from .ssh import pull_file_from_storage_server

T = TypeVar('T')
NO_ORTHO_HASH = 'dataset has no ortho with a sha256; run the ortho stage first'


def select_aoi(aoi: dict | None) -> dict | None:
	"""The GeoJSON to work in from the dataset's effective AOI (public.v2_dataset_aoi);
	a whole-image AOI and an empty one (the model found no usable area) mean "no AOI",
	so the stages read the whole ortho."""
	if not aoi or aoi.get('is_whole_image') or not (aoi.get('geometry') or {}).get('coordinates'):
		return None
	return aoi['geometry']


def local_cog(cog: Cog, temp_dir: Path, token: str, dataset_id: int, ctx: LogContext) -> Path:
	"""The COG written by this run's cog stage, else the stored one."""
	local = temp_dir / cog.cog_file_name
	if local.exists():
		return local
	temp_dir.mkdir(parents=True, exist_ok=True)
	remote = f'{settings.STORAGE_SERVER_DATA_PATH}/{settings.COG_DIR}/{cog.cog_path}'
	logger.info(f'Pulling COG from {remote}', ctx)
	pull_file_from_storage_server(remote, str(local), token, dataset_id)
	return local


STREAM_ENV = dict(
	GDAL_DISABLE_READDIR_ON_OPEN='EMPTY_DIR',
	GDAL_HTTP_TIMEOUT='60',
	GDAL_HTTP_MAX_RETRY='2',
	GDAL_HTTP_RETRY_DELAY='2',  # GDAL's 30 s is longer than most copies take
)
STREAMED = '<streamed COG>'  # stands in for the link in errors: a private COG's link carries a ticket


def cog_url(cog: Cog, token: str, dataset_id: int) -> str | None:
	"""The COG as a link that serves range requests, so a check reads only the overview and
	crops it needs instead of the whole file. A private COG gets a signed link from the API (the
	processor may view every private dataset); a public or view-only one keeps its static URL.
	None when the API cannot be asked."""
	api = settings.API_ENDPOINT.rstrip('/')
	try:
		response = httpx.post(
			f'{api}/datasets/files/tickets',
			json={'dataset_ids': [dataset_id]},
			headers={'Authorization': f'Bearer {token}'},
			timeout=30,
		)
		response.raise_for_status()
		signed = (response.json().get('files') or {}).get(str(dataset_id)) or {}
	except (httpx.HTTPError, ValueError):
		return None
	if signed.get('cog_url'):
		return api + signed['cog_url']
	return api.removesuffix('/api/v1') + '/cogs/v1/' + cog.cog_path


@contextmanager
def _gdal_errors() -> Iterator[list[str]]:
	"""The errors GDAL reports meanwhile. When a request for a COG's directory or tile index fails,
	GDAL can read the tiles as no data; rasterio does not raise that, it only logs it (at INFO)."""
	errors: list[str] = []
	handler = logging.Handler()
	handler.addFilter(lambda record: record.levelno == logging.INFO)  # its warnings announce a retry
	handler.emit = lambda record: errors.append(record.getMessage())
	loggers = [logging.getLogger(name) for name in ('rasterio._env', 'rasterio._err')]
	before = [(log.level, log.propagate) for log in loggers]
	for log in loggers:
		log.addHandler(handler)
		log.setLevel(logging.INFO)
		log.propagate = False  # the messages carry the link
	try:
		yield errors
	finally:
		for log, (level, propagate) in zip(loggers, before):
			log.removeHandler(handler)
			log.setLevel(level)
			log.propagate = propagate


def read_stored_cog(
	read: Callable[[str], T], cog: Cog, temp_dir: Path, token: str, dataset_id: int, ctx: LogContext
) -> T:
	"""read(source) of the COG: of the file this run's cog stage wrote, else of its link, streamed
	with range requests, else (no link, no overviews to read instead of every tile, or a request
	failed for good) of a copy of the whole file. A failed stream makes read run twice. Errors
	raised while streaming name the COG without its link."""
	url = None if (temp_dir / cog.cog_file_name).exists() else cog_url(cog, token, dataset_id)
	if url:
		with rasterio.Env(**STREAM_ENV), _gdal_errors() as failed:
			try:
				with rasterio.open(url) as src:
					if not src.overviews(1):
						raise RasterioIOError('it has no overviews')
				result = read(url)
				if not failed:
					return result
			except RasterioIOError as e:
				failed.append(str(e))
			except Exception as e:
				if not failed:
					if url not in str(e):
						raise
					raise RuntimeError(str(e).replace(url, STREAMED)) from None
		reason = failed[0].replace(url, STREAMED)
		logger.warning(f'The COG cannot be streamed; copying the file instead: {reason}', ctx)
	return read(str(local_cog(cog, temp_dir, token, dataset_id, ctx)))


def stored_cog(client, dataset_id: int) -> Cog:
	"""The dataset's COG row; local_cog fetches the file."""
	rows = client.table(settings.cogs_table).select('*').eq('dataset_id', dataset_id).execute().data
	if not rows:
		raise ValueError('dataset has no COG; run the cog stage first')
	return Cog(**rows[0])


def ortho_sha256(client, dataset_id: int) -> str:
	"""The hash of the dataset's ortho: what an audit run judged (its inputs)."""
	rows = client.table(settings.orthos_table).select('sha256').eq('dataset_id', dataset_id).execute().data
	if not rows or not rows[0].get('sha256'):
		raise ValueError(NO_ORTHO_HASH)
	return rows[0]['sha256']


def stored_aoi(client, dataset_id: int) -> dict | None:
	"""The dataset's AOI to work in (select_aoi), as stored GeoJSON."""
	rows = (
		client.table(settings.dataset_aoi_view)
		.select('geometry,is_whole_image')
		.eq('dataset_id', dataset_id)
		.execute()
		.data
	)
	return select_aoi(rows[0] if rows else None)


def tile_rows(client, dataset_id: int) -> list[dict]:
	"""The dataset's CLIP tiles (none before the embedding stage has run): id and pixel window."""
	# Page by id through the (dataset_id, id) index. Ordered by id with only the dataset index,
	# Postgres walked the primary key through other datasets' tiles.
	pages = iter_pages_by_id(
		lambda select: client.table(settings.tile_embeddings_table).select(select).eq('dataset_id', dataset_id),
		'id,pixel_x0,pixel_y0,pixel_x1,pixel_y1',
	)
	return [row for page in pages for row in page]
