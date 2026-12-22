#!/usr/bin/env python3
"""Seed one local dataset with automated audit check results for the Audit Review page
(docs/qa/playbooks/auditor-check-review.md): a georeferencing check that needs review
(one qualified reference, 19.8 m) with match lines, an evaluation gate that sends the dataset to
review (score 0.61) with its overview and eight native views, and the patch classifier's
verdicts on the 16 tiles of its CLIP grid for the preferred deadwood and forest cover
predictions and a combined_v2 deadwood prediction (docs/patch-quality.md), plus one answer of
another reviewer. Rows are written as their processing stages store them.

Local stack only: it refuses a database that is not on 127.0.0.1 or localhost.
Usage, after scripts/qa/env.sh up and reset:
	set -a; source .local/supabase/current.env; set +a
	python3 scripts/qa/seed-audit-checks.py [source-ortho.tif]
The source defaults to assets/test_data/test-data.tif (setup-worktree.sh without
--skip-assets). It (re)creates dataset 91090, which the QA reset removes.
"""

import hashlib
import json
import os
import subprocess
import sys
from urllib.parse import urlparse

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DB = os.environ['SUPABASE_DB_URL']
DATA = os.environ['LOCAL_DATA_ROOT']
SOURCE = sys.argv[1] if len(sys.argv) > 1 else os.path.join(REPO, 'assets/test_data/test-data.tif')
if urlparse(DB).hostname not in ('127.0.0.1', 'localhost'):
	sys.exit(f'Refusing a non-local database: {urlparse(DB).hostname}')

OWNER = '00000000-0000-4000-8000-00000000a001'  # the QA contributor; also the "other reviewer"
COG = os.path.join(DATA, 'cogs/qa-audit-review/review.tif')
PX = 4096
if not os.path.exists(COG):
	os.makedirs(os.path.dirname(COG), exist_ok=True)
	# 204.8 map units at 5 cm, so the CLIP grid of 51.2 m tiles is 4 x 4 (the source is at 1.87 cm)
	subprocess.run(['gdal_translate', '-q', '-of', 'COG', '-srcwin', '4000', '6000', '10976', '10976', '-outsize', str(PX), str(PX), SOURCE, COG], check=True)
SHA = hashlib.sha256(open(COG, 'rb').read()).hexdigest()
# what the page reads its image facts from (the shape rio-cogeo reports)
ORTHO_INFO = json.dumps(
	{
		'COG': True,
		'COG_errors': None,
		'COG_warnings': None,
		'Compression': 'DEFLATE',
		'GEO': {'CRS': 'PROJCS["WGS 84 / UTM zone 32N",GEOGCS["WGS 84"]]', 'Resolution': [0.05, -0.05]},
		'Profile': {'Bands': 3, 'Dtype': 'uint8', 'Tiled': True, 'Width': PX, 'Height': PX, 'ColorInterp': ['red', 'green', 'blue']},
	}
)
INFO = json.loads(subprocess.run(['gdalinfo', '-json', COG], check=True, capture_output=True, text=True).stdout)
X0, PIXEL, _, Y1 = INFO['geoTransform'][:4]
SIZE_M = PX * PIXEL
SRID = int(INFO['stac']['proj:epsg'])
LON0, LAT0 = INFO['wgs84Extent']['coordinates'][0][0]


def psql(sql: str) -> str:
	env = {**os.environ, 'PGGSSENCMODE': 'disable'}
	out = subprocess.run(['psql', DB, '-v', 'ON_ERROR_STOP=1', '-Atq', '-c', sql], env=env, capture_output=True, text=True)
	if out.returncode:
		sys.exit(out.stderr + sql)
	return out.stdout.strip()


def envelope_sql(x0, y0, x1, y1):
	return f"st_transform(st_makeenvelope({x0},{y0},{x1},{y1},{SRID}),4326)"


def jpeg(path, col, row, size, bands=(1, 2, 3)):
	os.makedirs(os.path.dirname(path), exist_ok=True)
	args = ['gdal_translate', '-q', '-of', 'JPEG', '-srcwin', str(col), str(row), str(size), str(size), '-outsize', '512', '512']
	for b in bands:
		args += ['-b', str(b)]
	subprocess.run(args + [COG, path], check=True)


# A fixed id in the QA fixture range, so scripts/qa/env.sh reset removes it with the rest.
ds = 91090
psql(f"delete from public.v2_datasets where id = {ds}")  # cascades to its checks
psql(f"""
insert into public.v2_datasets (id, file_name, user_id, license, platform, authors, data_access, aquisition_year, aquisition_month, aquisition_day)
values ({ds}, 'qa-audit-review.tif', '{OWNER}', 'CC BY', 'drone', array['QA audit review'], 'public', 2020, 7, 31)""")
psql(f"""
insert into public.v2_statuses (dataset_id, current_status, is_upload_done, is_ortho_done, is_cog_done, is_thumbnail_done,
	is_deadwood_done, is_forest_cover_done, is_metadata_done, is_combined_model_done, is_evaluation_gate_done, has_error)
values ({ds}, 'idle', true, true, true, true, true, true, true, true, true, false);
insert into public.v2_cogs (dataset_id, cog_file_name, version, cog_file_size, cog_info, cog_processing_runtime, cog_path)
values ({ds}, 'review.tif', 1, {os.path.getsize(COG)}, '{{}}', 0.1, 'qa-audit-review/review.tif');
insert into public.v2_orthos (dataset_id, ortho_file_name, version, ortho_file_size, sha256, bbox, ortho_info)
values ({ds}, 'review.tif', 1, {os.path.getsize(COG)}, '{SHA}', box2d({envelope_sql(X0, Y1 - SIZE_M, X0 + SIZE_M, Y1)}), '{ORTHO_INFO}');
""")

# --- georeferencing: Bing has plenty of matches, bunched in three cells (needs review), with match lines
lon0, lat0 = LON0 + 0.0002, LAT0 - 0.0002
pairs = [[lon0 + i * 0.00012, lat0 - j * 0.0001, lon0 + i * 0.00012 + 0.0002, lat0 - j * 0.0001 - 0.00008, 1] for i in range(5) for j in range(4)]
pairs += [[lon0 + 0.0003, lat0 - 0.0004, lon0 + 0.0004, lat0 - 0.00035, 0]]
evidence = [
	{'provider': 'bing', 'group': 'bing', 'matches': 600, 'inliers': 520, 'inlier_fraction': 0.87, 'cells': 3, 'support': 0.0,
	 'edge_support': 0.0, 'p50_m': None, 'p90_m': None, 'holdout_p90_m': [], 'vote': None, 'qualified': False,
	 'decides': False, 'reason': 'clustered_matches', 'sample_pairs': pairs},
	{'provider': 'esri', 'group': 'esri', 'matches': 4, 'inliers': 2, 'inlier_fraction': 0.5, 'cells': 1, 'support': 0.1,
	 'edge_support': 0.1, 'p50_m': None, 'p90_m': None, 'holdout_p90_m': [], 'vote': None, 'qualified': False,
	 'decides': False, 'reason': 'too_few_matches', 'sample_pairs': []},
]
metadata = {'references': {
	'bing': {'group': 'bing', 'zoom': 19, 'capture_date': None,
	         'viewer': {'kind': 'xyz', 'url': 'https://ecn.t0.tiles.virtualearth.net/tiles/a{q}.jpeg?g=1', 'max_zoom': 19, 'attribution': 'Microsoft Bing'}},
	'esri': {'group': 'esri', 'zoom': 19, 'capture_date': None,
	         'viewer': {'kind': 'xyz', 'url': 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', 'max_zoom': 19, 'attribution': 'Esri'}},
}}
psql(f"""
insert into public.v2_georef_checks (dataset_id, model_version, rules_version, decision, evidence_level, reason, p90_m,
	evidence_groups, support, edge_support, used_aoi, reference_evidence, reference_errors, metadata)
values ({ds}, 'romav2.0.1', 'georef-rules-v2', 'uncertain', 'insufficient', 'no_qualified_reference', null, 0, 0, 0, false,
	'{json.dumps(evidence)}', '{{"dop_bw": "too_few_matches"}}', '{json.dumps(metadata)}')""")

def tile(col, row, size):
	x0 = X0 + col * SIZE_M / PX
	y1 = Y1 - row * SIZE_M / PX
	x1, y0 = x0 + size * SIZE_M / PX, y1 - size * SIZE_M / PX
	geometry = json.loads(psql(f"select st_asgeojson({envelope_sql(x0, y0, x1, y1)})"))
	return {'pixel_window': [col, row, col + size, row + size], 'geometry': geometry, 'mpp': 0.05, 'size_px': 1024}


# --- evaluation gate: the score is over the threshold (review); eight native views with images, patches without
GATE = f"audit/evaluation_gate/{ds}/qa"  # a scoring's folder; the stage names it with a random key
jpeg(os.path.join(DATA, GATE, 'overview.jpg'), 0, 0, PX)
views = []
for n, (c, r) in enumerate([(600, 700), (2600, 500), (900, 2700), (2900, 2900), (1700, 1700), (300, 1900), (3300, 1500), (1900, 3300)], 1):
	jpeg(os.path.join(DATA, GATE, f'native-{n}.jpg'), c, r, 512)
	views.append({'kind': 'native', 'score': 0.9 if n == 2 else 0.55, 'depth': 0.6, 'window': [c, r, 512, 512],
	              'footprint': tile(c, r, 512)['geometry'], 'image': f'{GATE}/native-{n}.jpg'})
for n in range(48):
	c, r = 80 + (n % 8) * 480, 80 + (n // 8) * 640
	views.append({'kind': 'patch', 'score': 0.75 if n in (9, 10, 17) else 0.6, 'depth': 0.5, 'window': [c, r, 480, 480],
	              'footprint': tile(c, r, 480)['geometry'], 'image': None})
score = sum(v['score'] for v in views) / len(views)
psql(f"""
insert into public.v2_evaluation_gates (dataset_id, model_version, ortho_sha256, score, thresholds, empty, overview_path, views, metadata)
values ({ds}, 'simple_b16_nocrop_mean@2026-12-08', '{SHA}', {score}, '{{"85": 0.4479, "90": 0.4151, "95": 0.3885}}', false,
	'{GATE}/overview.jpg', '{json.dumps(views)}', '{{"device": "cpu", "views": {{"native": 8, "patch": 48}}}}')""")

# --- prediction quality: the patch classifier on the 4 x 4 CLIP grid (51.2 m tiles), for the preferred
# deadwood and forest cover predictions and a combined_v2 deadwood prediction (the layer drop-down) ---
PREFERRED = {
	'deadwood': {'module': 'deadwood_segmentation_v1_moehring', 'checkpoint_name': 'segformer_b5_full_epoch_100.safetensors'},
	'forest_cover': {'module': 'treecover_segmentation_oam_tcd', 'checkpoint_name': 'restor/tcd-segformer-mit-b5'},
}
LABELS = [(9001, 'deadwood', PREFERRED['deadwood']), (9002, 'forest_cover', PREFERRED['forest_cover']),
          (9003, 'deadwood', {'module': 'deadwood_treecover_combined_v2'})]
for label_id, layer, config in LABELS:
	psql(f"""insert into public.v2_labels (id, dataset_id, user_id, label_source, label_type, label_data, model_config)
		values ({label_id}, {ds}, '{OWNER}', 'model_prediction', 'semantic_segmentation', '{layer}', '{json.dumps(config)}')""")
GRID = 4  # 204.8 m of COG = 4 x 4 tiles of 512 px at 10 cm
cells = [(c, r) for r in range(GRID) for c in range(GRID)]
zero = '[' + ','.join(['0'] * 1024) + ']'
for c, r in cells:
	g = tile(c * 1024, r * 1024, 1024)['geometry']  # 1024 px of the 5 cm COG = 512 px of the 10 cm grid
	psql(f"""insert into public.v2_tile_embeddings (dataset_id, geometry, embedding, pixel_x0, pixel_y0, pixel_x1, pixel_y1)
		values ({ds}, st_setsrid(st_geomfromgeojson('{json.dumps(g)}'), 4326), '{zero}', {c * 512}, {r * 512}, {c * 512 + 512}, {r * 512 + 512})""")
# deadwood: majors on three tiles, one ambiguous; the right column lies outside the AOI; tree cover: one minor
VERDICTS = ('ok', 'minor', 'major', 'ambiguous')
PROBS = {'ok': [0.7, 0.2, 0.05, 0.05], 'minor': [0.2, 0.6, 0.15, 0.05], 'major': [0.05, 0.15, 0.75, 0.05], 'ambiguous': [0.2, 0.1, 0.1, 0.6]}
for label_id, layer, config in LABELS:
	if layer == 'deadwood':
		verdicts = {(1, 0): 'major', (2, 1): 'major', (0, 3): 'major', (2, 2): 'ambiguous', (1, 2): 'minor'}
		if label_id == 9003:
			verdicts = {(1, 0): 'major', (0, 0): 'minor'}
	else:
		verdicts = {(2, 3): 'minor'}
	rows = [(c, r, 0.0 if c == GRID - 1 else 1.0, verdicts.get((c, r), 'ok')) for c, r in cells]
	inside = [v for c, r, share, v in rows if share >= 0.9]
	counts = {v: inside.count(v) for v in VERDICTS}
	scoring = int(psql(f"""insert into public.v2_patch_quality (dataset_id, label_id, layer, model_config, context_label_id,
		model_version, ortho_sha256, grid_epsg, tiles, complete, inside, ok, minor, major, ambiguous, completed_at)
		values ({ds}, {label_id}, '{layer}', '{json.dumps(config)}', {9002 if layer == 'deadwood' else 9001}, 'patch_quality_v1',
		'{SHA}', {SRID}, {len(rows)}, true, {len(inside)}, {counts['ok']}, {counts['minor']}, {counts['major']},
		{counts['ambiguous']}, now()) returning id"""))
	values = ','.join(
		f"({scoring}, {c * 512}, {r * 512}, {share}, '{v}', {', '.join(map(str, PROBS[v]))})" for c, r, share, v in rows
	)
	psql(f"""insert into public.v2_patch_quality_tiles (scoring_id, pixel_x0, pixel_y0, aoi_share, verdict, p_ok, p_minor,
		p_major, p_ambiguous) values {values}""")

# another reviewer already answered georef: not passed
psql(f"""insert into audit.dataset_human_reviews (dataset_id, check_key, georef_status, reviewed_by)
	values ({ds}, 'georef', 'not_passed', '{OWNER}')""")
print(ds)
