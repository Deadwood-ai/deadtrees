#!/usr/bin/env python3
"""Compact DeadTrees data-factory scorecard.

This script reports the backend side of the DeadTrees data factory from
Postgres. Frontend pain and funnel signals still come from PostHog connector
queries; use --posthog-sql to print the compact query templates.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_STATE_FILE = ROOT / '.local/operator/data-factory-scorecard.json'
DEFAULT_LATEST_FILE = ROOT / '.local/operator/data-factory-scorecard.md'


SCORECARD_SQL = r"""
with input as (
  select jsonb_build_object(
    'datasets_created_24h', count(*) filter (where created_at >= now() - interval '24 hours'),
    'datasets_created_7d', count(*) filter (where created_at >= now() - interval '7 days'),
    'unique_contributors_7d', count(distinct user_id) filter (where created_at >= now() - interval '7 days'),
    'total_datasets', count(*),
    'metadata_missing_acquisition_date', count(*) filter (where aquisition_year is null),
    'with_citation_doi', count(*) filter (where nullif(citation_doi, '') is not null),
    'archived', count(*) filter (where archived)
  ) as data
  from v2_datasets
), processing as (
  select jsonb_build_object(
    'complete_now', count(*) filter (
      where is_upload_done
        and is_cog_done
        and is_thumbnail_done
        -- The combined v2 model sets only its own flag (DT-1354).
        and (is_combined_model_done or (is_deadwood_done and is_forest_cover_done))
    ),
    -- Archived datasets are out of the factory, so their old errors do not count.
    'has_error_now', count(*) filter (
      where has_error and dataset_id not in (select id from v2_datasets where archived)
    ),
    'statuses_error_24h', count(*) filter (where updated_at >= now() - interval '24 hours' and has_error),
    'non_idle_now', count(*) filter (where current_status <> 'idle'),
    'latest_status_update', max(updated_at),
    'current_status_counts', coalesce(
      (
        select jsonb_object_agg(current_status::text, count)
        from (
          select current_status, count(*)::int as count
          from v2_statuses
          group by current_status
        ) s
      ),
      '{}'::jsonb
    )
  ) as data
  from v2_statuses
), queue as (
  select jsonb_build_object(
    'active', count(*) filter (where is_processing),
    'waiting', count(*) filter (where not is_processing),
    'oldest_active', min(created_at) filter (where is_processing),
    'active_items', coalesce(
      (
        select jsonb_agg(x)
        from (
          select id, dataset_id, priority, created_at, task_types
          from v2_queue
          where is_processing
          order by created_at
          limit 5
        ) x
      ),
      '[]'::jsonb
    ),
    'by_priority', coalesce(
      (
        select jsonb_agg(q order by is_processing desc, priority desc)
        from (
          select
            is_processing,
            priority,
            count(*)::int as count,
            min(created_at) as oldest,
            max(created_at) as newest
          from v2_queue
          group by is_processing, priority
        ) q
      ),
      '[]'::jsonb
    )
  ) as data
  from v2_queue
), failures as (
  -- Live failures grouped by stage and error class, one group per cause, for
  -- the platform monitor's failure findings. The two expressions copy
  -- public.factory_failure_stage and public.factory_failure_kind (migration
  -- 20261006090000_factory_attention_by_cause.sql), which the analyst role may
  -- not execute; change them together. A test compares both.
  select coalesce(jsonb_agg(to_jsonb(g) order by g.count desc, g.stage, g.kind), '[]'::jsonb) as data
  from (
    select
      stage,
      kind,
      count(*)::int as count,
      count(*) filter (where not team)::int as external,
      count(distinct user_id)::int as contributors,
      max(updated_at) as last_at,
      (array_agg(dataset_id order by updated_at desc, dataset_id desc))[1:5] as samples
    from (
      select
        s.dataset_id,
        d.user_id,
        s.updated_at,
        exists (
          select 1 from privileged_users p where p.user_id = d.user_id and p.can_audit
        ) as team,
        (select case raw when 'odm' then 'odm_processing'
          when 'geotiff' then 'ortho_processing' when 'geotiff_dependency' then 'ortho_processing' when 'convert' then 'ortho_processing'
          when 'metadata' then 'metadata_processing' when 'cog' then 'cog_processing' when 'thumbnail' then 'thumbnail_processing'
          when 'deadwood' then 'deadwood_segmentation' when 'deadwood_v1' then 'deadwood_segmentation'
          when 'treecover' then 'forest_cover_segmentation' when 'treecover_v1' then 'forest_cover_segmentation'
          when 'treecover_segmentation' then 'forest_cover_segmentation'
          when 'deadwood_treecover_combined_v2' then 'deadwood_treecover_combined_segmentation'
          when 'aoi_v1' then 'aoi_segmentation' when 'aoi_v2' then 'aoi_segmentation' when 'embeddings_v1' then 'embedding_processing'
          when 'doy_estimation_v1' then 'doy_estimation' when 'georef_check_v1' then 'georef_check'
          when 'georef_check_v2' then 'georef_check'
          when 'evaluation_gate_v1' then 'evaluation_gate' when 'patch_quality_v1' then 'patch_quality'
          when 'processing' then 'unknown' else raw end
         from (select lower(coalesce(nullif(s.error_stage,''),
          substring(s.error_message from '^Processing container crashed during (\w+)'),
          substring(s.error_message from '^(\w+) processing failed'),
          case when s.error_message ~* '^(ODM processing failed|No raw_images entry|No supported images|Invalid ZIP|Unsupported ZIP|Bad CRC|Bad magic number)'
           then 'odm_processing' end,
          'unknown')) as raw) r) as stage,
        coalesce(nullif(left(btrim(regexp_replace(split_part(split_part(split_part(
          regexp_replace(coalesce(s.error_message,''),'^((\w+ )?processing failed: )+',''),
          E'\n',1),'. ',1),' stdout',1),'[0-9]{4,}','#','g')),80),''), 'unknown') as kind
      from v2_statuses s
      join v2_datasets d on d.id = s.dataset_id
      where s.has_error and not d.archived
    ) f
    group by stage, kind
  ) g
), trust as (
  select jsonb_build_object(
    -- Audit Review: datasets a reviewer gave an evaluation decision in 7 days, and the excluded ones
    'audits_reviewed_7d', (
      select count(distinct dataset_id)
      from audit.dataset_human_reviews
      where check_key = 'dataset_evaluation' and decision is not null and created_at >= now() - interval '7 days'
    ),
    'datasets_excluded', (select count(*) from audit.excluded_dataset_ids()),
    'open_flags', (select count(*) from dataset_flags where status is distinct from 'resolved'),
    'flags_created_7d', (select count(*) from dataset_flags where created_at >= now() - interval '7 days'),
    'reference_patches_total', (select count(*) from reference_patches),
    'reference_patches_validated_both', (
      select count(*)
      from reference_patches
      where deadwood_validated and forest_cover_validated
    ),
    'reference_patches_created_7d', (
      select count(*)
      from reference_patches
      where created_at >= now() - interval '7 days'
    )
  ) as data
), impact as (
  select jsonb_build_object(
    'published_release_versions', (
      select count(*)
      from prepackaged_dataset_versions
      where published_at is not null
    ),
    'release_versions_created_30d', (
      select count(*)
      from prepackaged_dataset_versions
      where created_at >= now() - interval '30 days'
    ),
    -- Every grant row is one signed download. Read only the lifecycle columns
    -- the analyst role can see, never token_hash or extra.
    'prepackaged_signed_downloads_7d', (
      select count(*)
      from prepackaged_dataset_download_grants
      where created_at >= now() - interval '7 days'
    ),
    'prepackaged_signed_download_bytes_7d', (
      select coalesce(sum(v.size_bytes), 0)
      from prepackaged_dataset_download_grants g
      join prepackaged_dataset_versions v on v.id = g.version_id
      where g.created_at >= now() - interval '7 days'
    ),
    'datasets_with_freidata_doi', (
      select count(distinct ds.id)
      from v2_datasets ds
      join jt_data_publication_datasets jt on jt.dataset_id = ds.id
      join data_publication dp on dp.id = jt.publication_id
      where not ds.archived
        and nullif(dp.doi, '') is not null
    )
  ) as data
)
select jsonb_build_object(
  'checked_at', now(),
  'input', input.data,
  'processing', processing.data,
  'queue', queue.data,
  'trust', trust.data,
  'impact', impact.data,
  'failures', failures.data
) as scorecard
from input, processing, queue, failures, trust, impact;
""".strip()


POSTHOG_TOTALS_SQL = r"""
SELECT event, count() AS count
FROM events
WHERE timestamp >= now() - INTERVAL 24 HOUR
  AND event IN (
    '$pageview', '$exception', '$rageclick', '$dead_click',
    'dataset_opened', 'processing_result_viewed',
    'upload_started', 'upload_completed', 'upload_failed',
    'dataset_download_started', 'dataset_download_completed', 'dataset_download_failed'
  )
GROUP BY event
ORDER BY count DESC
LIMIT 50
""".strip()


POSTHOG_FRICTION_SQL = r"""
SELECT
  event,
  coalesce(properties['$pathname'], properties['$current_url'], 'unknown') AS route,
  count() AS count
FROM events
WHERE timestamp >= now() - INTERVAL 24 HOUR
  AND event IN ('$exception', '$rageclick', '$dead_click')
GROUP BY event, route
ORDER BY count DESC
LIMIT 12
""".strip()


def utc_now() -> str:
	return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z')


# Analyst reads run in one read-only transaction that first proves the target role.
ANALYST_TRANSACTION_SQL = f"""
begin read only;
set local statement_timeout = '30s';
set local lock_timeout = '3s';
do $$
begin
  if not pg_has_role(current_user, 'analyst', 'MEMBER')
    or current_setting('transaction_read_only') <> 'on' then
    raise exception 'scorecard needs a read-only analyst connection';
  end if;
end
$$;
{SCORECARD_SQL};
commit;
"""


def run_psql(database_url: str, timeout: int) -> dict[str, Any]:
	try:
		completed = subprocess.run(
			['psql', database_url, '-XAtq', '-v', 'ON_ERROR_STOP=1', '-f', '-'],
			input=ANALYST_TRANSACTION_SQL,
			cwd=ROOT,
			# The Supabase pooler drops a GSS encryption request instead of
			# declining it, which psql sends first whenever a Kerberos ticket exists.
			env={**os.environ, 'PGGSSENCMODE': 'disable'},
			text=True,
			stdout=subprocess.PIPE,
			stderr=subprocess.PIPE,
			timeout=timeout,
			check=False,
		)
	except FileNotFoundError:
		return {'ok': False, 'error': 'psql not found'}
	except subprocess.TimeoutExpired:
		return {'ok': False, 'error': f'psql timed out after {timeout}s'}

	if completed.returncode != 0:
		return {'ok': False, 'error': (completed.stderr or completed.stdout).strip().splitlines()[0][:240]}
	try:
		scorecard = json.loads(completed.stdout.strip())
	except json.JSONDecodeError:
		return {'ok': False, 'error': 'psql did not return JSON'}
	return {'ok': True, 'scorecard': scorecard}


def render_markdown(payload: dict[str, Any]) -> str:
	if not payload.get('ok'):
		return render_manual(payload)

	scorecard = payload['scorecard']
	input_data = scorecard['input']
	processing = scorecard['processing']
	queue = scorecard['queue']
	trust = scorecard['trust']
	impact = scorecard['impact']
	verdict, constraint, risks = classify(scorecard)

	lines = [
		f"# DeadTrees Data Factory Scorecard ({scorecard.get('checked_at') or utc_now()})",
		'',
		f"- verdict: `{verdict}`",
		f"- current constraint: `{constraint}`",
		'',
		'## Input',
		f"- datasets created: 24h `{input_data['datasets_created_24h']}`, 7d `{input_data['datasets_created_7d']}`",
		f"- unique contributors 7d: `{input_data['unique_contributors_7d']}`",
		f"- total datasets: `{input_data['total_datasets']}`; archived `{input_data['archived']}`",
		f"- citation DOI coverage: `{input_data['with_citation_doi']}` datasets",
		f"- missing acquisition date: `{input_data['metadata_missing_acquisition_date']}`",
		'',
		'## Processing',
		f"- complete now: `{processing['complete_now']}`",
		f"- non-idle now: `{processing['non_idle_now']}`; has_error now `{processing['has_error_now']}`",
		f"- status errors 24h: `{processing['statuses_error_24h']}`",
		f"- active queue: `{queue['active']}`; waiting `{queue['waiting']}`",
	]
	for item in queue.get('active_items', [])[:3]:
		lines.append(
			f"- active item: queue `{item['id']}`, dataset `{item['dataset_id']}`, "
			f"priority `{item['priority']}`, since `{item['created_at']}`"
		)
	lines.extend(
		[
			'',
			'## Trust',
			f"- audits reviewed 7d: `{trust['audits_reviewed_7d']}`",
			f"- datasets excluded by the audit: `{trust['datasets_excluded']}`",
			f"- open flags: `{trust['open_flags']}`; flags created 7d `{trust['flags_created_7d']}`",
			f"- reference patches: `{trust['reference_patches_validated_both']}` validated both / `{trust['reference_patches_total']}` total",
			f"- reference patches created 7d: `{trust['reference_patches_created_7d']}`",
			'',
			'## Impact',
			f"- published release versions: `{impact['published_release_versions']}`",
			f"- release versions created 30d: `{impact['release_versions_created_30d']}`",
			f"- prepackaged signed downloads 7d: `{impact['prepackaged_signed_downloads_7d']}`; bytes `{impact['prepackaged_signed_download_bytes_7d']}`",
			f"- datasets with FreiDATA DOI: `{impact['datasets_with_freidata_doi']}`",
			'',
			'## Risks',
			*bullet_lines(risks or ['none']),
			'',
			'## PostHog Add-On',
			'- Run `python3 scripts/data_factory_scorecard.py --posthog-sql` and execute the two SQL snippets through the PostHog MCP after schema discovery.',
			'- Use recordings only from a concrete `$dead_click`, `$rageclick`, or `$exception` route cluster.',
		]
	)
	return '\n'.join(lines) + '\n'


def classify(scorecard: dict[str, Any]) -> tuple[str, str, list[str]]:
	risks: list[str] = []
	processing = scorecard['processing']
	queue = scorecard['queue']
	trust = scorecard['trust']
	impact = scorecard['impact']

	if int(processing['statuses_error_24h']) > 0:
		risks.append(f"{processing['statuses_error_24h']} status error(s) in 24h")
	if int(queue['active']) > 0:
		risks.append(f"{queue['active']} active processing queue item(s)")
	if int(processing['has_error_now']) > 0:
		risks.append(f"{processing['has_error_now']} datasets currently have errors")
	if int(trust['open_flags']) > 0:
		risks.append(f"{trust['open_flags']} open dataset flags")
	if int(impact['prepackaged_signed_downloads_7d']) == 0:
		risks.append('no prepackaged signed downloads in 7d')

	constraint = 'processing reliability'
	if int(processing['statuses_error_24h']) == 0 and int(queue['active']) <= 1:
		constraint = 'trust/reference throughput'
	if int(trust['audits_reviewed_7d']) > 0 and int(trust['reference_patches_created_7d']) == 0:
		constraint = 'reference-patch creation'
	if int(impact['prepackaged_signed_downloads_7d']) == 0:
		constraint = 'reuse/impact capture'

	verdict = 'green'
	if risks:
		verdict = 'yellow'
	if int(processing['statuses_error_24h']) > 0:
		verdict = 'red'
	return verdict, constraint, risks[:5]


def render_manual(payload: dict[str, Any]) -> str:
	lines = [
		f"# DeadTrees Data Factory Scorecard ({utc_now()})",
		'',
		'- verdict: `manual`',
		f"- DB scorecard skipped: {payload.get('error') or payload.get('skipped')}",
		'',
		'For routine production reads, follow docs/playbooks/analyst-database-access.md.',
		'Use the supported aggregates in docs/playbooks/platform-status-check.md and docs/playbooks/operator-data-coverage.md.',
		'The full scorecard needs download-grant extra and v2_full_dataset_view, which the documented analyst and monitor grants do not provide.',
		'Keep that coverage gap explicit; do not broaden grants or substitute a privileged connection.',
		'Print the current SQL for inspection only:',
		'',
		'```bash',
		'python3 scripts/data_factory_scorecard.py --print-sql',
		'```',
	]
	return '\n'.join(lines) + '\n'


def bullet_lines(values: list[str]) -> list[str]:
	return [f'- {value}' for value in values]


def write_state(payload: dict[str, Any], state_file: Path, latest_file: Path) -> None:
	state_file.parent.mkdir(parents=True, exist_ok=True)
	state_file.write_text(json.dumps(payload, indent=2, sort_keys=True) + '\n')
	latest_file.write_text(render_markdown(payload))


def parse_args(argv: list[str]) -> argparse.Namespace:
	parser = argparse.ArgumentParser(description=__doc__)
	parser.add_argument('--format', choices=['markdown', 'json'], default='markdown')
	parser.add_argument('--timeout', type=int, default=20)
	parser.add_argument('--write-state', action='store_true')
	parser.add_argument('--state-file', type=Path, default=DEFAULT_STATE_FILE)
	parser.add_argument('--latest-file', type=Path, default=DEFAULT_LATEST_FILE)
	parser.add_argument('--print-sql', action='store_true')
	parser.add_argument('--posthog-sql', action='store_true')
	return parser.parse_args(argv)


def main(argv: list[str]) -> int:
	args = parse_args(argv)
	if args.print_sql:
		print(SCORECARD_SQL)
		return 0
	if args.posthog_sql:
		print('-- PostHog event totals')
		print(POSTHOG_TOTALS_SQL)
		print('\n-- PostHog friction routes')
		print(POSTHOG_FRICTION_SQL)
		return 0

	database_url = os.environ.get('DEADTREES_ANALYST_DATABASE_URL')
	payload = {'ok': None, 'skipped': 'set DEADTREES_ANALYST_DATABASE_URL for backend scorecard'}
	if database_url:
		payload = run_psql(database_url, args.timeout)

	if args.write_state:
		write_state(payload, args.state_file, args.latest_file)
	if args.format == 'json':
		print(json.dumps(payload, indent=2, sort_keys=True))
	else:
		print(render_markdown(payload), end='')
	return 0 if payload.get('ok') is not False else 2


if __name__ == '__main__':
	raise SystemExit(main(sys.argv[1:]))
