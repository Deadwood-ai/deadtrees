#!/usr/bin/env python3
"""
Queue the evaluation gate (evaluation_gate_v1) for datasets that need it.

The stage reads the stored COG, so it runs on its own (no geotiff) and is queued at
the lowest priority behind real uploads. A rerun replaces the dataset's row in
v2_evaluation_gates; the Audit Review works its keep or review out from the row
(audit.evaluation_gate_output_v1), and a dataset the gate sends to review shows up in
its Pending audit reviews.

Selection (default): every non-archived dataset with a COG whose gate row is missing,
was scored by another model, or scored another ortho than the dataset's present one.
--all picks every dataset with a COG. A dataset whose ortho has no hash is never queued
(also not by --dataset-ids): the stage ties its score to the hash, refuses such a dataset
and would mark it failed.

Example:
	python3 scripts/requeue_evaluation_gate.py --dry-run
	python3 scripts/requeue_evaluation_gate.py --limit 500
	python3 scripts/requeue_evaluation_gate.py --dataset-ids 6924,10442
"""

from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

from requeue_datasets_via_api import (
	REQUIRED_KEYS,
	_http_json,
	_load_env_subset,
	_login,
	_parse_dataset_ids,
	_select_all,
)

TASK_TYPE = 'evaluation_gate_v1'
TOKEN_REFRESH_EVERY = 500  # processor JWTs expire after an hour
# keep in sync with the version in models/evaluation_gate_v1/manifest.json
# (scripts/package_evaluation_gate_model.py)
MODEL_VERSION = 'simple_b16_nocrop_mean@2026-12-08'


def needs_gate(gate: dict | None, ortho_sha256: str | None, model_version: str, everything: bool = False) -> str | None:
	"""Why a dataset should be (re)scored, or None; never without an ortho hash."""
	if not ortho_sha256:
		return None
	if everything:
		return 'all'
	if gate is None:
		return 'missing'
	if gate['model_version'] != model_version:
		return 'model_version'
	if gate['ortho_sha256'] != ortho_sha256:
		return 'other_ortho'
	return None


def main() -> int:
	parser = argparse.ArgumentParser()
	parser.add_argument('--env-file', default='.env')
	parser.add_argument('--api-base', default='https://data2.deadtrees.earth/api/v1')
	group = parser.add_mutually_exclusive_group()
	group.add_argument('--all', action='store_true', help='every dataset with a COG')
	group.add_argument('--dataset-ids', help='comma-separated dataset ids')
	parser.add_argument('--model-version', default=MODEL_VERSION)
	parser.add_argument('--priority', type=int, default=1, help='5=highest, 1=lowest (default: 1)')
	parser.add_argument('--limit', type=int, default=0, help='queue at most this many (0 = no limit)')
	parser.add_argument('--sleep', type=float, default=0.2, help='seconds between API calls')
	parser.add_argument('--dry-run', action='store_true')
	args = parser.parse_args()

	env = _load_env_subset(Path(args.env_file), REQUIRED_KEYS)
	missing = [k for k in REQUIRED_KEYS if not env.get(k)]
	if missing:
		print(f'missing keys in {args.env_file}: {", ".join(missing)}', file=sys.stderr)
		return 2
	supabase_url = env['SUPABASE_URL'].rstrip('/')
	token = _login(env, supabase_url)
	if not token:
		return 3
	headers = {'apikey': env['SUPABASE_KEY'], 'Authorization': f'Bearer {token}', 'Accept': 'application/json'}

	requested = _parse_dataset_ids(args.dataset_ids) if args.dataset_ids else None
	only = {'dataset_id': f'in.({",".join(map(str, requested))})'} if requested else None
	orthos = {
		r['dataset_id']: r['sha256'] for r in _select_all(supabase_url, headers, 'v2_orthos', 'dataset_id,sha256', only)
	}
	if requested is not None:
		todo = [(i, 'requested') for i in requested if needs_gate(None, orthos.get(i), args.model_version, True)]
		no_hash = len(requested) - len(todo)
	else:
		with_cog = {
			r['dataset_id']
			for r in _select_all(supabase_url, headers, 'v2_statuses', 'dataset_id', {'is_cog_done': 'is.true'})
		}
		datasets = [
			d['id']
			for d in _select_all(supabase_url, headers, 'v2_datasets', 'id', {'archived': 'is.false'})
			if d['id'] in with_cog
		]
		gates = {
			r['dataset_id']: r
			for r in _select_all(supabase_url, headers, 'v2_evaluation_gates', 'dataset_id,model_version,ortho_sha256')
		}
		todo = []
		for d in datasets:
			reason = needs_gate(gates.get(d), orthos.get(d), args.model_version, args.all)
			if reason:
				todo.append((d, reason))
		no_hash = sum(1 for d in datasets if not orthos.get(d))
	if no_hash:
		print(f'{no_hash} datasets left out: their ortho has no hash (run the ortho stage first)')
	if args.limit:
		todo = todo[: args.limit]

	counts: dict[str, int] = {}
	for _, reason in todo:
		counts[reason] = counts.get(reason, 0) + 1
	print(f'{len(todo)} datasets to queue: {counts}')
	if args.dry_run:
		return 0

	failed = 0
	for n, (dataset_id, reason) in enumerate(todo):
		if n and n % TOKEN_REFRESH_EVERY == 0:
			token = _login(env, supabase_url) or token
		code, resp = _http_json(
			'PUT',
			f'{args.api_base.rstrip("/")}/datasets/{dataset_id}/process',
			headers={'Authorization': f'Bearer {token}', 'Accept': 'application/json'},
			body={'task_types': [TASK_TYPE], 'priority': args.priority},
		)
		if not 200 <= code < 300:
			failed += 1
			print(f'dataset_id={dataset_id} reason={reason} http={code} resp={resp}')
		time.sleep(args.sleep)
	print(f'queued {len(todo) - failed}, failed {failed}')
	return 4 if failed else 0


if __name__ == '__main__':
	raise SystemExit(main())
