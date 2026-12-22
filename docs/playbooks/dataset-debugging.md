# Dataset Debugging Playbook

Use this when a dataset is stuck, failed, invisible, processing incorrectly, or
reported by a user. Keep the investigation read-only until the user authorizes a
specific mutation.

## First Principles

- Start from the dataset ID and the current user-visible symptom.
- Check existing Linear/Zulip context before creating new issues.
- Query aggregate status first, then inspect the specific dataset.
- Use production database access read-only unless the user explicitly approves a write.
- Requeueing failed or stuck processing is pre-approved within the Requeue Rules
  below; every other production write needs explicit approval.

## Dataset Overview

```sql
select
	d.id,
	d.file_name,
	d.created_at,
	d.user_id,
	s.current_status,
	s.has_error,
	s.error_message,
	s.is_ortho_done,
	s.is_cog_done,
	s.is_thumbnail_done,
	s.is_metadata_done,
	s.is_combined_model_done,
	s.is_aoi_done,
	s.is_doy_estimation_done,
	s.is_georef_check_done,
	s.is_evaluation_gate_done,
	s.is_deadwood_done,
	s.is_forest_cover_done
from v2_datasets d
left join v2_statuses s on s.dataset_id = d.id
where d.id = :dataset_id;
```

`is_deadwood_done` and `is_forest_cover_done` belong to the legacy model stages.
Datasets processed by the combined v2 stage set only `is_combined_model_done`, so
`false` in the legacy flags is not a missing prediction.

## Logs

```sql
select created_at, level, category, message
from v2_logs
where dataset_id = :dataset_id
order by created_at desc
limit 100;
```

Look for repeated fingerprints, not only the latest line. Common useful terms:

- `exit code 137`
- `No such image`
- `Chunk and warp failed`
- `IReadBlock failed`
- missing CRS or malformed GeoTIFF metadata

## Files

Confirm the expected storage records and sizes:

```sql
select dataset_id, ortho_file_name, ortho_file_size, ortho_info
from v2_orthos
where dataset_id = :dataset_id;

select dataset_id, cog_path
from v2_cogs
where dataset_id = :dataset_id;

select dataset_id, thumbnail_path
from v2_thumbnails
where dataset_id = :dataset_id;
```

Remember: ortho file size values are MB, not bytes.

## Reference Export Checks

For reference/training tile count reports under
`/reference/{uuid}/{dataset_id}/...`, compare current DB patches with public
export artifacts before changing data:

```sql
select
	resolution_cm,
	count(*) as total,
	count(*) filter (where parent_tile_id is null) as roots,
	max(updated_at) as max_updated_at
from reference_patches
where dataset_id = :dataset_id
  and (deadwood_validated is true or forest_cover_validated is true)
group by resolution_cm
order by resolution_cm desc;
```

```bash
curl -fsSL "https://data2.deadtrees.earth/reference/${REFERENCE_EXPORT_UUID}/${DATASET_ID}/metadata/" \
  | sed -n 's/.*href="\([^"]*_[0-9][0-9]*cm\.json\)".*/\1/p' \
  | sort
```

If DB counts are correct but public files are higher, suspect stale generated
export artifacts. Do not manually delete production files without explicit user
approval.

## Queue

```sql
select *
from v2_queue
where dataset_id = :dataset_id
order by created_at desc;
```

If the queue is stuck globally, inspect counts before individual rows:

```sql
select processing_status, task_type, count(*)
from v2_queue
group by processing_status, task_type
order by count(*) desc;
```

## Upload-Specific Checks

For failures during upload or upload-triggered processing, check:

- chunk assembly and hash behavior
- dataset row creation in `v2_datasets`
- status row creation in `v2_statuses`
- ortho/raw-image records
- queue insertion and requested task types
- frontend auth/session refresh during long uploads
- API/storage errors in the browser network panel

## Similar Failures

```sql
select dataset_id, created_at, level, message
from v2_logs
where created_at >= now() - interval '7 days'
  and message ilike '%' || :fingerprint || '%'
order by created_at desc
limit 100;
```

## Requeue Rules

Agents may requeue without asking first when a dataset's processing failed or
got stuck from a transient or infrastructure cause (DNS, network, timeouts, a
worker that went offline or restarted), or from a bug that a fix now merged on
`main` addresses, or when the user asked for the rerun. Record the dataset IDs,
task types and cause in the thread or Linear issue. Datasets that finished
successfully, the legacy stages below and direct production SQL still need
explicit approval.

- Always include `geotiff` when rerunning downstream tasks that need the
  standardized local ortho.
- Avoid legacy replacement stages (`deadwood_v1`, `treecover_v1`) on datasets
  that may have audit edits or geometry corrections.
- Prefer API-based requeue with a processor token over direct production SQL:
  `scripts/requeue_datasets_via_api.py --env-file ~/.config/deadtrees/requeue.env`.
  Always pass `--env-file`: the default `.env` is a checkout's own file, which
  agents must not use. Never print or copy `requeue.env`.
- A dataset stuck on a worker that went offline (host down, hard kill) keeps its
  queue claim, and requeueing refuses it. Release it with
  `scripts/release_stale_queue_claim.py --env-file ~/.config/deadtrees/requeue.env --dataset-ids <id>`.
  It frees the claim and sets the status back to idle in one transaction, but
  only after the claiming worker has sent no heartbeat for 15 minutes (workers
  send one every minute, also while processing); otherwise it changes nothing.
  A worker on a release older than DT-1471 beats only between tasks, so its
  claim is always refused; check that host directly instead.
  The task keeps its stages and priority, and the next free worker takes it. It
  follows the same rules as a requeue.
- A requeue adds its stages to the dataset's waiting task (in pipeline order, at
  the higher priority; the task keeps its place and requester), so a batch never
  drops an upload, a model rerun or another batch's work. A running task still
  refuses it (409).
- A failed dataset is refused (409, naming the failed stage) unless the request
  redoes that stage, so a backfill of other stages cannot hide the failure. A
  failure whose stage is unknown is cleared by any request.
- Record exactly which dataset IDs and task types were changed.

## Report Shape

Return:

- current dataset state
- likely failing stage
- primary evidence from DB/logs/files/host checks
- whether similar failures exist
- whether user-visible data is affected
- next safe action, clearly separating read-only checks from mutations
