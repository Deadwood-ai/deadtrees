"""Patch classifier tiles for auditors: rendered on request, frozen into the benchmark (DT-1677).

A tile is a 51.2 m square of the CLIP grid (v2_tile_embeddings), which the patch classifier
gives a verdict per prediction (docs/patch-quality.md). Reviewers see it as the classifier did
(shared.tile_crops): the COG on this server warped to 1024 px at 5 cm in the grid's UTM zone,
darkened outside the AOI, with a prediction drawn over it. Renders are made on request and not
stored; they sit behind the audit image ticket (routers/audit_images.py).

A tile ticked into a benchmark is frozen: its raw crop, and an overlay and a lossless mask of
each prediction the reviewer looked at, are written below audit/benchmark/ and recorded in
audit.images (run_id null), so the benchmark keeps the pictures it was labelled on whatever
happens to the COG or the predictions later.
"""

import hashlib
import io
import os
from pathlib import Path
from typing import Annotated

import rasterio
from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.security import OAuth2PasswordBearer
from PIL import Image
from pydantic import BaseModel, Field
from pyproj import Transformer
from shapely import wkb
from shapely.geometry import shape

from shared.db import use_client, use_service_client
from shared.settings import settings
from shared.tile_crops import CROP_PX, Crop, audit_rpc, box_4326, project, read_boxes, render_crop, square_from_bbox

from ..access.dataset_files import find_dataset_file, stored_file_path
from ..access.privileges import user_is_core_team
from ..access.tickets import read_ticket
from .audit_images import AUDIT_IMAGE_DIR, TICKET_RESOURCE
from .dataset_access import require_user

router = APIRouter()
oauth2_scheme = OAuth2PasswordBearer(tokenUrl='token')

FROZEN_DIR = 'benchmark'  # below audit/
LAYERS = ('deadwood', 'forest_cover')
JPEG_QUALITY = 92


class FreezeRequest(BaseModel):
	dataset_id: int
	tile_id: int
	label_ids: list[int] = Field(min_length=1, max_length=4)


class FrozenImage(BaseModel):
	id: int
	tile_id: int
	prediction_label_id: int | None
	kind: str
	storage_path: str
	width: int
	height: int


class FreezeResponse(BaseModel):
	images: list[FrozenImage]


def _geometry(value):
	"""A geometry column as shapely; PostgREST returns it as GeoJSON or EWKB hex."""
	return shape(value) if isinstance(value, dict) else wkb.loads(bytes.fromhex(value))


def _one(rows: list, what: str) -> dict:
	if not rows:
		raise HTTPException(status_code=404, detail=f'{what} not found')
	return rows[0]


def tile_crop(client, dataset_id: int, pixel_x0: int, pixel_y0: int, label_ids: list[int]) -> tuple[Crop, dict]:
	"""The tile's crop with the masks of the given prediction labels (of the dataset), and each
	label's layer. client is a service-role client."""
	tile = _one(
		client.table(settings.tile_embeddings_table)
		.select('geometry')
		.eq('dataset_id', dataset_id)
		.eq('pixel_x0', pixel_x0)
		.eq('pixel_y0', pixel_y0)
		.limit(1)
		.execute()
		.data,
		'Tile',
	)
	scoring = _one(
		client.table('v2_patch_quality').select('grid_epsg').eq('dataset_id', dataset_id).limit(1).execute().data,
		'Patch quality scoring',
	)
	layers = {}
	if label_ids:
		rows = (
			client.table(settings.labels_table)
			.select('id,label_data')
			.eq('dataset_id', dataset_id)
			.in_('id', label_ids)
			.execute()
			.data
		)
		layers = {r['id']: r['label_data'] for r in rows if r['label_data'] in LAYERS}
		if len(layers) != len(set(label_ids)):
			raise HTTPException(status_code=404, detail='Prediction not found')
	cog = find_dataset_file('cog', stored_file_path(client, 'cog', dataset_id) or '')
	if not cog:
		raise HTTPException(status_code=404, detail='COG not found')
	aoi_rows = (
		client.table(settings.dataset_aoi_view)
		.select('geometry,is_whole_image')
		.eq('dataset_id', dataset_id)
		.execute()
		.data
	)
	aoi = aoi_rows[0] if aoi_rows else None
	aoi_geometry = (
		None
		if not aoi or aoi.get('is_whole_image') or not (aoi.get('geometry') or {}).get('coordinates')
		else aoi['geometry']
	)

	epsg = scoring['grid_epsg']
	to_utm = Transformer.from_crs(4326, epsg, always_xy=True)
	square = square_from_bbox(_geometry(tile['geometry']).bounds, to_utm)
	box = box_4326(square, epsg)
	polygons = {i: [project(shape(g), to_utm) for g in read_boxes(audit_rpc(client), i, [box])[0]] for i in layers}
	aoi_utm = project(shape(aoi_geometry), to_utm).buffer(0) if aoi_geometry else None
	with rasterio.open(cog) as src:
		return render_crop(src, epsg, square, polygons, aoi_utm), layers


def _jpeg(image: Image.Image) -> bytes:
	out = io.BytesIO()
	image.save(out, 'JPEG', quality=JPEG_QUALITY)
	return out.getvalue()


@router.get('/audit/images/render/{ticket}/{dataset_id}/{pixel_x0}/{pixel_y0}/{name}')
def render_tile(ticket: str, dataset_id: int, pixel_x0: int, pixel_y0: int, name: str):
	"""One tile rendered on request: raw.jpg, or overlay-{label_id}.jpg with that prediction
	drawn over it. Every failure of the ticket is the same 404."""
	signed = read_ticket(ticket, TICKET_RESOURCE)
	if not signed or not user_is_core_team(signed.user_id):
		raise HTTPException(status_code=404, detail='Not found')
	if name == 'raw.jpg':
		label_ids = []
	elif name.startswith('overlay-') and name.endswith('.jpg') and name[8:-4].isdigit():
		label_ids = [int(name[8:-4])]
	else:
		raise HTTPException(status_code=404, detail='Not found')
	with use_service_client() as client:
		crop, layers = tile_crop(client, dataset_id, pixel_x0, pixel_y0, label_ids)
	image = crop.overlay(label_ids[0], layers[label_ids[0]]) if label_ids else Image.fromarray(crop.darkened())
	return Response(_jpeg(image), media_type='image/jpeg', headers={'Cache-Control': 'private, max-age=3600'})


def _write(root: Path, relative: str, data: bytes) -> None:
	"""Write a file below root atomically."""
	path = root / relative
	path.parent.mkdir(parents=True, exist_ok=True)
	tmp = path.with_name(f'.{path.name}.tmp')
	tmp.write_bytes(data)
	os.replace(tmp, path)


def _png(mask) -> bytes:
	out = io.BytesIO()
	Image.fromarray(mask).convert('1').save(out, 'PNG', optimize=True)
	return out.getvalue()


@router.post('/audit/tiles/freeze', response_model=FreezeResponse)
def freeze_tile(payload: FreezeRequest, token: Annotated[str, Depends(oauth2_scheme)]):
	"""Freeze a tile for the benchmark: store its raw crop and, per prediction label, an overlay
	(JPEG) and a lossless mask (PNG) as audit.images rows. Operators only (they tick tiles into
	a benchmark). Images already frozen for the tile are kept; returns all of them."""
	require_user(token)
	with use_client(token) as client:
		if not client.rpc('can_operate').execute().data:
			raise HTTPException(status_code=403, detail='Only operators freeze benchmark tiles')
	with use_service_client() as client:
		audit = client.schema('audit')
		tile = _one(
			audit.table('tiles')
			.select('id,dataset_id,pixel_x0,pixel_y0')
			.eq('id', payload.tile_id)
			.eq('dataset_id', payload.dataset_id)
			.execute()
			.data,
			'Tile',
		)
		if tile['pixel_x0'] is None:
			raise HTTPException(status_code=422, detail='Only grid tiles can be frozen')
		frozen = audit.table('images').select('*').eq('tile_id', tile['id']).is_('run_id', 'null').execute().data
		have = {(r['kind'], r['prediction_label_id']) for r in frozen}
		wanted = [('raw', None)] + [(k, i) for i in dict.fromkeys(payload.label_ids) for k in ('overlay', 'mask')]
		crop, layers = tile_crop(client, payload.dataset_id, tile['pixel_x0'], tile['pixel_y0'], payload.label_ids)
		folder = f'{FROZEN_DIR}/{payload.dataset_id}/tile-{tile["id"]}'
		root = settings.base_path / AUDIT_IMAGE_DIR
		rows = []
		for kind, label_id in wanted:
			if kind == 'raw':
				name, data, content_type, db_kind = (
					'raw.jpg',
					_jpeg(Image.fromarray(crop.darkened())),
					'image/jpeg',
					'raw',
				)
			elif kind == 'overlay':
				layer = layers[label_id]
				name, content_type, db_kind = f'{layer}_overlay-{label_id}.jpg', 'image/jpeg', f'{layer}_overlay'
				data = _jpeg(crop.overlay(label_id, layer))
			else:
				layer = layers[label_id]
				name, content_type, db_kind = f'{layer}_mask-{label_id}.png', 'image/png', f'{layer}_mask'
				data = _png(crop.masks[label_id])
			if (db_kind, label_id) in have:
				continue
			relative = f'{folder}/{name}'
			_write(root, relative, data)
			rows.append({
				'dataset_id': payload.dataset_id,
				'tile_id': tile['id'],
				'prediction_label_id': label_id,
				'kind': db_kind,
				'storage_path': f'{AUDIT_IMAGE_DIR}/{relative}',
				'content_type': content_type,
				'width': CROP_PX,
				'height': CROP_PX,
				'mpp': crop.mpp,
				'bytes': len(data),
				'sha256': hashlib.sha256(data).hexdigest(),
			})  # fmt: skip
		if rows:
			audit.table('images').insert(rows).execute()
		images = audit.table('images').select('*').eq('tile_id', tile['id']).is_('run_id', 'null').execute().data
	return FreezeResponse(images=[FrozenImage(**r) for r in images])
