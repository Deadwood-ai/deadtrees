#!/usr/bin/env python3
"""
Import evaluation gate scores made offline (a backfill of the existing datasets) into
v2_evaluation_gates, the way the evaluation_gate_v1 stage stores them.

The backfill scores the processed COGs with the same model outside the processor and writes a
JSON Lines file (one object per line; the processor has no parquet reader) and, per dataset,
the images reviewers see. One row per dataset:
	dataset_id, score (null when empty or unscored), empty, model_version (optional; it must be
	          the manifest's version when given),
	views     list (or JSON text) of {kind, score, depth, window, footprint, image}; image is the
	          file stem of a native view's JPEG (native-<n>) or null, as the stage's views
	metadata  dict or JSON text (device, resolutions, view counts, seconds)
	cog_path  the COG the backfill scored, as v2_cogs.cog_path (<uuid>/<dataset_id>_cog.tif)
	          when the copy was made
and next to it <images>/<dataset_id>/overview.jpg and native-<n>.jpg.

A row is imported only when the dataset's present COG is the one scored: the cog stage writes
every COG to a new UUID folder and points v2_cogs.cog_path at it, so the same cog_path is the
same file. Its ortho_sha256 is the dataset's present ortho. Datasets that already have
a gate row (the stage scored them, or an earlier import) are left alone unless --force. Images
go to the storage server first, then the row (public.store_evaluation_gate, as the processor),
so a stored row always points at uploaded images. Run it on a processor host: it uses the
processor's login and storage SSH key (shared.settings).

The model version and thresholds come from the model asset's manifest, so an import never
mixes in another model: --manifest must be the manifest of the model the backfill ran.

Example:
	python3 scripts/import_evaluation_gates.py gates.jsonl --images gate_images/ \\
		--manifest assets/models/evaluation_gate_v1/manifest.json --dry-run
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

CHUNK = 200


def as_json(value):
	return json.loads(value) if isinstance(value, str) else value


def read_rows(path: Path) -> list[dict]:
	rows = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
	for row in rows:
		row['views'] = as_json(row.get('views')) or []
		row['metadata'] = as_json(row.get('metadata')) or {}
	return rows


def present(client, table: str, columns: str, ids: list[int]) -> dict[int, dict]:
	"""The rows of these datasets in a public table, by dataset id."""
	found = {}
	for i in range(0, len(ids), CHUNK):
		chunk = ids[i : i + CHUNK]
		for row in client.table(table).select(columns).in_('dataset_id', chunk).execute().data:
			found[row['dataset_id']] = row
	return found


def why_not(row: dict, cog: dict | None, ortho: dict | None, gate: dict | None, force: bool) -> str | None:
	"""Why a row is not imported, or None."""
	if cog is None or ortho is None or not ortho.get('sha256'):
		return 'no_cog_or_ortho'
	if cog['cog_path'] != row['cog_path']:
		return 'other_cog'
	if gate is not None and not force:
		return 'already_scored'
	return None


def missing_images(row: dict, images: Path) -> list[str]:
	folder = images / str(row['dataset_id'])
	stems = ['overview'] + [v['image'] for v in row['views'] if v.get('image')]
	return [s for s in stems if not (folder / f'{s}.jpg').is_file()]


def scored(row: dict, images: Path) -> SimpleNamespace:
	"""The row as the stage's run_gate result, with its images read from <images>/<dataset_id>/."""
	folder = images / str(row['dataset_id'])
	stems = [v['image'] for v in row['views'] if v.get('image')]
	return SimpleNamespace(
		score=row['score'],
		empty=bool(row['empty']),
		views=row['views'],
		metadata=row['metadata'],
		overview=(folder / 'overview.jpg').read_bytes(),
		images=[SimpleNamespace(stem=s, data=(folder / f'{s}.jpg').read_bytes()) for s in stems],
	)


def main() -> int:
	parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
	parser.add_argument('rows', type=Path, help='JSON Lines file of the backfill, one dataset per line')
	parser.add_argument(
		'--images', type=Path, required=True, help='folder with <dataset_id>/overview.jpg and native-<n>.jpg'
	)
	parser.add_argument('--manifest', type=Path, required=True, help='manifest.json of the model the backfill ran')
	parser.add_argument('--force', action='store_true', help='replace gate rows that exist')
	parser.add_argument('--limit', type=int, default=0, help='import at most this many (0 = no limit)')
	parser.add_argument('--dry-run', action='store_true')
	args = parser.parse_args()

	# the processor's login, storage connection and row format: imported here, so the helpers
	# above load without the processor's dependencies
	from processor.src.process_evaluation_gate import gate_row, new_image_folder, store
	from processor.src.utils.ssh import StorageConnection
	from shared.db import login, use_client
	from shared.settings import settings

	manifest = json.loads(args.manifest.read_text())
	rows = read_rows(args.rows)
	others = {r['model_version'] for r in rows if r.get('model_version')} - {manifest['version']}
	if others:
		print(f'The rows were scored with {sorted(others)}, not with {manifest["version"]}', file=sys.stderr)
		return 2
	ids = [int(r['dataset_id']) for r in rows]
	token = login(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
	with use_client(token) as client:
		cogs = present(client, settings.cogs_table, 'dataset_id,cog_path', ids)
		orthos = present(client, settings.orthos_table, 'dataset_id,sha256', ids)
		gates = present(client, 'v2_evaluation_gates', 'dataset_id', ids)

	todo, skipped = [], {}
	for row in rows:
		d = int(row['dataset_id'])
		reason = why_not(row, cogs.get(d), orthos.get(d), gates.get(d), args.force)
		if reason is None and missing_images(row, args.images):
			reason = 'missing_images'
		if reason:
			skipped.setdefault(reason, []).append(d)
		else:
			todo.append(row)
	if args.limit:
		todo = todo[: args.limit]
	print(
		f'{len(todo)} rows to import (model {manifest["version"]}); skipped: { {k: len(v) for k, v in skipped.items()} }'
	)
	for reason, datasets in skipped.items():
		print(f'  {reason}: {datasets[:20]}{" ..." if len(datasets) > 20 else ""}')
	if args.dry_run:
		return 0

	connection = StorageConnection()  # one session for every image
	failed = kept = 0
	try:
		for n, row in enumerate(todo):
			if n and n % 200 == 0:
				token = login(settings.PROCESSOR_USERNAME, settings.PROCESSOR_PASSWORD)
			d = int(row['dataset_id'])
			try:
				result = scored(row, args.images)
				gate = gate_row(
					d, orthos[d]['sha256'], manifest['version'], manifest['thresholds'], result, new_image_folder(d)
				)
				# as the stage stores it; without --force a row the stage stored meanwhile stays
				if not store(connection, token, gate, result, replace=args.force):
					kept += 1
			except Exception as e:  # noqa: BLE001  (one dataset's failure does not stop the import)
				failed += 1
				print(f'dataset_id={d} failed: {e}')
	finally:
		connection.close()
	print(f'imported {len(todo) - failed - kept}, kept the existing row {kept}, failed {failed}')
	return 4 if failed else 0


if __name__ == '__main__':
	raise SystemExit(main())
