-- The evaluation gate replaces the dataset evaluation's model calls (DT-1659).
--
-- The dataset evaluation was an audit worker check: runs judged by vision models (Haiku
-- deciding keep, fix or exclude), read through audit.evaluation_calls. It is now a processing
-- stage, like the georeferencing check: evaluation_gate_v1 scores each upload from about 56
-- views of its COG and stores the score in v2_evaluation_gates, one row per dataset, replaced
-- on rerun. audit.evaluation_gate_output_v1 turns the row into keep or review with the
-- threshold in its rules; the gate never excludes, a person decides every exclusion.
--
-- - v2_evaluation_gates and public.store_evaluation_gate (the processor's only write).
-- - The next migration (20261208120300_evaluation_decisions_read_the_gate.sql) makes
--   audit.evaluation_decisions read the gate: a person's review, then the old manual audit's
--   keep or exclude, then the gate's keep. The old audit's exclusions now hold until a person
--   decides (before, a check's keep replaced them: a check could put a dataset people
--   excluded back on the public surface). The verdict column goes: it was the vision models'
--   answer. In audit.dataset_outcomes the evaluation step needs a person when the gate sends
--   the dataset to review and no current review answers it; evaluation_gate is the gate's
--   output (null without a row) and evaluation_score its score. COG and thumbnail issues come
--   from a person's review only.
-- - The evaluation's model runs end: audit.finish_run no longer stores dataset judgements,
--   the benchmark tick no longer queues a prepare run (internal.queue_runs, there for the
--   trigger, goes back into audit.queue_runs), and audit.draw_target draws from the gate's
--   rows. The next migration drops audit.evaluation_calls and switches the check's versions
--   and rules off for good. The earlier runs, their images and judgements stay as history;
--   nothing reads them.
-- - Calls the models made stop counting with the next migration: a model's keep no longer
--   keeps, its exclusion no longer excludes and its unsure no longer asks a person (on
--   2026-12-08 production had 429 keeps, no exclusion and 3 unsure from a model). Until the
--   gate has scored a dataset (the stage for new uploads; scripts/import_evaluation_gates.py
--   and scripts/requeue_evaluation_gate.py for the others) its decision is a person's or the
--   old manual audit's, or none: such a dataset stays public but is not "audited ok" for the
--   export and the factory until it is scored.
-- - The processing stage lists (requeue_dataset_processing, the factory's stage order and
--   failure causes) learn the new stage; audit.review_list follows in the next migration.
--
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- The gate's rows
-- ---------------------------------------------------------------------------

create table public.v2_evaluation_gates (
	dataset_id bigint primary key references public.v2_datasets (id) on delete cascade,
	-- the gate model (models/evaluation_gate_v1 manifest version): a new model is a new version
	model_version text not null,
	-- the ortho the gate scored; a row of another ortho decides nothing
	ortho_sha256 text not null,
	-- mean of the view scores; null when the COG is empty or no view could be read
	score real check (score between 0 and 1),
	-- the model's score threshold per target (share of the benchmark's exclusions sent to
	-- review), {"90": 0.415, ...}; the rules pick the target
	thresholds jsonb not null check (jsonb_typeof(thresholds) = 'object'),
	-- under 0.5 % of the overview is valid data: nothing to score
	empty boolean not null default false,
	-- storage paths below the data directory, for the Audit Review
	overview_path text not null,
	-- one object per view: kind (patch or native), score, depth (0 footprint edge, 1 centre),
	-- window (COG col, row, width, height), footprint (EPSG:4326 GeoJSON), image (storage
	-- path of a native view, else null)
	views jsonb not null default '[]'::jsonb check (jsonb_typeof(views) = 'array'),
	-- device, resolutions, valid share, view counts, seconds
	metadata jsonb not null default '{}'::jsonb,
	created_at timestamptz not null default now(),
	updated_at timestamptz not null default now(),
	check (score is not null or empty or views = '[]'::jsonb)
);

comment on table public.v2_evaluation_gates is
	'Evaluation gate: one score per dataset from the evaluation_gate_v1 stage, read by audit.evaluation_gate_output_v1 (docs/evaluation-gate.md).';

alter table public.v2_evaluation_gates enable row level security;
revoke all on table public.v2_evaluation_gates from public, anon, authenticated;
grant select on table public.v2_evaluation_gates to authenticated, analyst;
grant all on table public.v2_evaluation_gates to service_role;
create policy "Auditors and the processor read" on public.v2_evaluation_gates for select to authenticated
	using ((select internal.can_read_audit_checks()));
create policy analyst_select on public.v2_evaluation_gates for select to analyst using (true);

-- The processor stores a dataset's row. With p_replace (the stage) it replaces the dataset's row;
-- without (an import of scores made offline) it stores only where the dataset has none. Returns
-- whether it stored the row and the replaced row's overview_path, read under the row's lock, so
-- the caller removes exactly the images the replaced row pointed at.
create function public.store_evaluation_gate(p_gate jsonb, p_replace boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_row public.v2_evaluation_gates;
	v_replaced text;
	v_stored integer;
begin
	if not internal.is_audit_worker() then
		raise exception 'Only the processor stores evaluation gates' using errcode = '42501';
	end if;
	-- the column defaults for keys the caller leaves out (populate_record would null them)
	v_row := jsonb_populate_record(
		null::public.v2_evaluation_gates,
		'{"empty": false, "views": [], "metadata": {}}'::jsonb
			|| p_gate || jsonb_build_object('created_at', now(), 'updated_at', now()));
	if not p_replace then
		insert into public.v2_evaluation_gates select v_row.* on conflict (dataset_id) do nothing;
		get diagnostics v_stored = row_count;
		return jsonb_build_object('stored', v_stored = 1, 'replaced_overview_path', null);
	end if;
	select g.overview_path into v_replaced from public.v2_evaluation_gates g where g.dataset_id = v_row.dataset_id for update;
	insert into public.v2_evaluation_gates select v_row.*
	on conflict (dataset_id) do update set
		model_version = excluded.model_version,
		ortho_sha256 = excluded.ortho_sha256,
		score = excluded.score,
		thresholds = excluded.thresholds,
		empty = excluded.empty,
		overview_path = excluded.overview_path,
		views = excluded.views,
		metadata = excluded.metadata,
		updated_at = excluded.updated_at;
	return jsonb_build_object('stored', true, 'replaced_overview_path', v_replaced);
end;
$$;
revoke all on function public.store_evaluation_gate(jsonb, boolean) from public, anon;
grant execute on function public.store_evaluation_gate(jsonb, boolean) to authenticated, service_role;

-- The gate's call, rules evaluation-gate-rules-v1 (docs/evaluation-gate.md): keep when the gate
-- scored the dataset's present ortho and the score is under the threshold of the target,
-- otherwise review. why says which: below_threshold, at_or_above_threshold, empty (no valid
-- data), unscored (no view could be read), other_ortho (the gate scored an earlier ortho), or
-- no_threshold (the model has none for the target). A new target is a change of this function.
create function audit.evaluation_gate_output_v1(p_gate public.v2_evaluation_gates, p_ortho_sha256 text)
returns jsonb
language sql immutable set search_path = ''
as $$
	with rules as (select '90'::text as target),
	call as (
		select r.target, (p_gate.thresholds ->> r.target)::real as threshold,
			case
				when p_gate.ortho_sha256 is distinct from p_ortho_sha256 then 'other_ortho'
				when p_gate.empty then 'empty'
				when p_gate.score is null then 'unscored'
				when p_gate.thresholds ->> r.target is null then 'no_threshold'
				when p_gate.score >= (p_gate.thresholds ->> r.target)::real then 'at_or_above_threshold'
				else 'below_threshold'
			end as why
		from rules r
	)
	select jsonb_build_object(
		'status', case when c.why = 'below_threshold' then 'keep' else 'review' end,
		'why', c.why,
		'score', p_gate.score,
		'threshold', c.threshold,
		'target', c.target::integer,
		'model_version', p_gate.model_version,
		'scored_at', p_gate.updated_at
	)
	from call c;
$$;
revoke all on function audit.evaluation_gate_output_v1(public.v2_evaluation_gates, text) from public, anon;
grant execute on function audit.evaluation_gate_output_v1(public.v2_evaluation_gates, text)
	to authenticated, analyst, service_role;

-- ---------------------------------------------------------------------------
-- The evaluation's model runs end
-- ---------------------------------------------------------------------------

-- A benchmark tick queued a prepare run for the dataset's images; the gate stores them.
drop trigger queue_benchmark_evaluation on audit.dataset_human_reviews;
drop function internal.queue_benchmark_evaluation();

-- Operators queue runs of a check's active version (prediction quality): one per dataset that
-- has no open run of it, and no finished one unless p_again. Any open or finished run makes a
-- prepare run needless; a prepare run does not stop a full run. Returns how many were queued.
create or replace function audit.queue_runs(
	p_check_key text, p_dataset_ids bigint[], p_queue text default 'manual', p_again boolean default false
)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
	v_version_id bigint;
	v_queued integer;
begin
	perform internal.require_audit_operator('queue audit runs');
	select v.id into v_version_id from audit.check_versions v where v.check_key = p_check_key and v.is_active;
	if v_version_id is null then
		raise exception 'Check % has no active version; switch one on first', p_check_key using errcode = '55000';
	end if;
	insert into audit.runs (check_key, version_id, dataset_id, queue)
	select p_check_key, v_version_id, d.id, p_queue
	from public.v2_datasets d
	where d.id = any (p_dataset_ids)
		and not exists (
			select 1 from audit.runs r
			where r.dataset_id = d.id and r.version_id = v_version_id
				and (p_queue = 'prepare' or r.queue <> 'prepare')
				and (r.status in ('queued', 'running') or (r.status = 'done' and not p_again))
		);
	get diagnostics v_queued = row_count;
	return v_queued;
end;
$$;
drop function internal.queue_runs(text, bigint[], text, boolean);

-- A run stores its tiles, images and tile judgements (prediction quality); a result with
-- dataset_judgements is refused. As 20261126120200_audit_functions.sql wrote it otherwise.
create or replace function audit.finish_run(p_run_id bigint, p_result jsonb)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
	v_run audit.runs;
	v_tile jsonb;
	v_window jsonb;
	v_id bigint;
	v_tile_ids bigint[] := '{}';
begin
	if not internal.is_audit_worker() and current_setting('role', true) is distinct from 'service_role'
		and (select auth.jwt() ->> 'role') is distinct from 'service_role' then
		raise exception 'Only the audit worker finishes runs' using errcode = '42501';
	end if;
	select * into v_run from audit.runs where id = p_run_id for update;
	if not found then
		raise exception 'Run % does not exist', p_run_id using errcode = 'P0002';
	end if;
	if v_run.status not in ('queued', 'running') then
		raise exception 'Run % is already %', p_run_id, v_run.status using errcode = '55000';
	end if;
	if p_result ? 'dataset_judgements' then
		raise exception 'Run %: runs store no dataset judgements (the dataset evaluation is the evaluation gate)', p_run_id
			using errcode = '22023';
	end if;

	-- a tile is its window and footprint (off the grid, its footprint alone): a rerun on an
	-- ortho that did not move finds its tiles again, a moved ortho gives new tiles
	for v_tile in select value from jsonb_array_elements(coalesce(p_result -> 'tiles', '[]'::jsonb)) loop
		v_window := case when jsonb_typeof(v_tile -> 'pixel_window') = 'array' then v_tile -> 'pixel_window' end;
		insert into audit.tiles (dataset_id, pixel_x0, pixel_y0, pixel_x1, pixel_y1, geometry, mpp, size_px)
		values (
			v_run.dataset_id,
			(v_window ->> 0)::integer, (v_window ->> 1)::integer, (v_window ->> 2)::integer, (v_window ->> 3)::integer,
			public.st_setsrid(public.st_geomfromgeojson(v_tile ->> 'geometry'), 4326),
			(v_tile ->> 'mpp')::real, (v_tile ->> 'size_px')::integer
		)
		on conflict (dataset_id, pixel_x0, pixel_y0, pixel_x1, pixel_y1, md5(geometry::text))
		do update set dataset_id = excluded.dataset_id
		returning id into v_id;
		v_tile_ids := v_tile_ids || v_id;
	end loop;

	if exists (
		select 1 from jsonb_array_elements(coalesce(p_result -> 'images', '[]'::jsonb)) i
		where i ? 'tile_index' and jsonb_typeof(i -> 'tile_index') <> 'null'
			and (i ->> 'tile_index')::integer not between 1 and cardinality(v_tile_ids)
		union all
		select 1 from jsonb_array_elements(coalesce(p_result -> 'tile_judgements', '[]'::jsonb)) j
		where coalesce((j ->> 'tile_index')::integer, 0) not between 1 and cardinality(v_tile_ids)
	) then
		raise exception 'Run %: a tile_index is not in tiles', p_run_id using errcode = '22023';
	end if;

	insert into audit.images (run_id, dataset_id, tile_id, prediction_label_id, kind, storage_path, content_type,
		width, height, mpp, bytes, sha256)
	select p_run_id, v_run.dataset_id, v_tile_ids[(i ->> 'tile_index')::integer], (i ->> 'prediction_label_id')::bigint,
		i ->> 'kind', i ->> 'storage_path', i ->> 'content_type', (i ->> 'width')::integer, (i ->> 'height')::integer,
		(i ->> 'mpp')::real, (i ->> 'bytes')::integer, i ->> 'sha256'
	from jsonb_array_elements(coalesce(p_result -> 'images', '[]'::jsonb)) i;

	insert into audit.tile_vlm_judgements (run_id, dataset_id, tile_id, layer, judge, verdict, likelihood, problems,
		summary, raw)
	select p_run_id, v_run.dataset_id, v_tile_ids[(j ->> 'tile_index')::integer], j ->> 'layer', j ->> 'judge',
		(j ->> 'verdict')::audit.verdict, (j ->> 'likelihood')::real,
		coalesce(nullif(j -> 'problems', 'null'::jsonb), '{}'::jsonb), j ->> 'summary',
		coalesce(nullif(j -> 'raw', 'null'::jsonb), '{}'::jsonb)
	from jsonb_array_elements(coalesce(p_result -> 'tile_judgements', '[]'::jsonb)) j;

	update audit.runs
	set status = 'done',
		started_at = coalesce(started_at, now()),
		finished_at = now(),
		error = null,
		inputs = coalesce(nullif(p_result -> 'inputs', 'null'::jsonb), inputs),
		evidence = coalesce(nullif(p_result -> 'evidence', 'null'::jsonb), '{}'::jsonb)
	where id = p_run_id;
end;
$$;

-- Benchmark targets of the dataset evaluation: datasets the gate scored.
create or replace function audit.draw_target(p_benchmark text, p_skipped bigint[] default '{}')
returns table (dataset_id bigint, tile_id bigint)
language plpgsql security definer set search_path = ''
as $$
#variable_conflict use_column
declare
	v_dataset bigint;
	v_skipped bigint[] := coalesce(p_skipped, '{}');
begin
	if not public.can_operate() then
		raise exception 'Only operators draw benchmark targets' using errcode = '42501';
	end if;
	if p_benchmark = 'dataset_evaluation' then
		return query
		select g.dataset_id, null::bigint
		from public.v2_evaluation_gates g
		where g.dataset_id <> all (v_skipped)
			and not exists (
				select 1 from audit.dataset_human_reviews h
				where h.dataset_id = g.dataset_id and h.check_key = 'dataset_evaluation' and h.in_benchmark
			)
		order by random()
		limit 1;
		return;
	end if;
	if p_benchmark is distinct from 'deadwood' and p_benchmark is distinct from 'forest_cover' then
		raise exception 'Unknown benchmark %', p_benchmark using errcode = '22023';
	end if;
	for v_dataset in
		select c.dataset_id
		from audit.current_runs c
		where c.check_key = 'prediction_quality'
			and c.dataset_id not in (select audit.excluded_dataset_ids())
		order by random()
	loop
		return query
		select t.dataset_id, t.tile_id
		from audit.tile_calls t
		where t.dataset_id = v_dataset and t.layer = p_benchmark and t.verdict is not null
			and t.tile_id <> all (v_skipped)
			and not exists (
				select 1 from audit.tile_human_reviews h
				where h.tile_id = t.tile_id and h.layer = t.layer and h.in_benchmark
			)
		order by random()
		limit 1;
		if found then
			return;
		end if;
	end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- The stage in the processing lists
-- ---------------------------------------------------------------------------

create or replace function public.requeue_dataset_processing(
	p_dataset_id bigint,
	p_task_types text[],
	p_priority integer default 2
)
returns public.v2_queue
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
	v_uid uuid := auth.uid();
	-- Keep in sync with shared.models.TaskTypeEnum (canonical names only; the API
	-- maps legacy aliases before calling). api/tests/db/test_requeue_dataset_processing.py pins it.
	v_known_task_types constant text[] := array[
		'odm_processing', 'geotiff', 'metadata', 'cog', 'thumbnail', 'deadwood_v1', 'treecover_v1',
		'deadwood_treecover_combined_v2', 'aoi_v1', 'embeddings_v1', 'doy_estimation_v1', 'georef_check_v1',
		'evaluation_gate_v1'
	];
	v_dataset public.v2_datasets;
	v_can_view_all boolean := public.can_view_all_private_data();
	v_status_count integer;
	v_status public.v2_statuses;
	v_requires_aoi boolean := 'aoi_v1' = any(p_task_types);
	v_task public.v2_queue;
begin
	if v_uid is null then
		raise exception 'Sign-in required to process a dataset.' using errcode = '42501';
	end if;
	if coalesce(cardinality(p_task_types), 0) = 0 then
		raise exception 'At least one task type must be specified' using errcode = '22023';
	end if;
	if exists (select 1 from unnest(p_task_types) t where t is null or t <> all(v_known_task_types)) then
		raise exception 'Invalid task type in %', p_task_types using errcode = '22023';
	end if;
	if p_priority is null or p_priority not between 1 and 5 then
		raise exception 'Priority must be between 1 and 5, got %', p_priority using errcode = '22023';
	end if;

	-- The dataset row always exists (status rows may not), so it serializes
	-- concurrent requeues of one dataset.
	select * into v_dataset from public.v2_datasets where id = p_dataset_id for no key update;
	-- Same visibility as the v2_datasets read policy: hidden datasets are "not found".
	if not found or not (v_dataset.data_access <> 'private'::access or v_dataset.user_id = v_uid or v_can_view_all) then
		raise exception 'Dataset <ID=%> not found.', p_dataset_id using errcode = 'P0002';
	end if;
	if v_dataset.user_id <> v_uid and not v_can_view_all then
		raise exception 'Only the dataset owner or a privileged user can process it.' using errcode = '42501';
	end if;

	-- A worker claims a waiting row with a conditional update; holding the row
	-- locks makes that claim either commit before this check or find the row gone.
	perform 1 from public.v2_queue where dataset_id = p_dataset_id for update;
	if exists (
		select 1 from public.v2_queue
		where dataset_id = p_dataset_id and (is_processing or claimed_by is not null)
	) then
		raise exception 'Dataset % is currently being processed. Please stop the active processing container (or wait for completion), then retry.', p_dataset_id
			using errcode = '55006';
	end if;

	select count(*) into v_status_count
	from (select 1 from public.v2_statuses where dataset_id = p_dataset_id for update) locked;
	if v_status_count > 1 then
		raise exception 'Dataset % has % status rows; expected at most one.', p_dataset_id, v_status_count;
	end if;
	select * into v_status from public.v2_statuses where dataset_id = p_dataset_id;

	if v_status_count = 1 then
		if v_status.current_status <> 'idle' and not v_status.has_error then
			raise exception 'Dataset % is currently being processed. Please wait for processing to complete, then retry.', p_dataset_id
				using errcode = '55006';
		end if;

		-- A failed dataset restarts from idle, and every requested stage is redone.
		if v_status.has_error then
			update public.v2_statuses set
				has_error = false,
				error_message = null,
				error_stage = null,
				current_status = 'idle',
				is_odm_done = is_odm_done and not ('odm_processing' = any(p_task_types)),
				is_ortho_done = is_ortho_done and not ('geotiff' = any(p_task_types)),
				is_metadata_done = is_metadata_done and not ('metadata' = any(p_task_types)),
				is_cog_done = is_cog_done and not ('cog' = any(p_task_types)),
				is_thumbnail_done = is_thumbnail_done and not ('thumbnail' = any(p_task_types)),
				is_deadwood_done = is_deadwood_done and not ('deadwood_v1' = any(p_task_types)),
				is_forest_cover_done = is_forest_cover_done and not ('treecover_v1' = any(p_task_types)),
				is_combined_model_done = is_combined_model_done and not ('deadwood_treecover_combined_v2' = any(p_task_types)),
				is_aoi_done = is_aoi_done and not ('aoi_v1' = any(p_task_types)),
				is_embeddings_done = is_embeddings_done and not ('embeddings_v1' = any(p_task_types)),
				is_doy_estimation_done = is_doy_estimation_done and not ('doy_estimation_v1' = any(p_task_types)),
				is_georef_check_done = is_georef_check_done and not ('georef_check_v1' = any(p_task_types)),
				is_evaluation_gate_done = is_evaluation_gate_done and not ('evaluation_gate_v1' = any(p_task_types))
			where dataset_id = p_dataset_id;
		end if;

		-- A partial rerun must not drop an outstanding AOI requirement.
		update public.v2_statuses
		set is_aoi_required = is_aoi_required or v_requires_aoi
		where dataset_id = p_dataset_id;
	elsif v_requires_aoi then
		insert into public.v2_statuses (dataset_id, is_aoi_required) values (p_dataset_id, true);
	end if;

	delete from public.v2_queue where dataset_id = p_dataset_id;

	insert into public.v2_queue (dataset_id, user_id, task_types, priority, is_processing)
	values (p_dataset_id, v_uid, p_task_types, p_priority, false)
	returning * into v_task;
	return v_task;
end;
$$;

create or replace function public.factory_stage_position(p_stage text) returns integer
language sql immutable as $$
 select case p_stage
  when 'odm_processing' then 1
  when 'geotiff' then 2 when 'ortho_processing' then 2 when 'geotiff_dependency' then 2
  when 'metadata' then 3 when 'metadata_processing' then 3
  when 'cog' then 4 when 'cog_processing' then 4
  when 'thumbnail' then 5 when 'thumbnail_processing' then 5
  when 'deadwood' then 6 when 'deadwood_v1' then 6 when 'deadwood_segmentation' then 6
  when 'treecover' then 7 when 'treecover_v1' then 7 when 'treecover_segmentation' then 7 when 'forest_cover_segmentation' then 7
  when 'deadwood_treecover_combined_v2' then 8 when 'deadwood_treecover_combined_segmentation' then 8
  when 'aoi_v1' then 9 when 'aoi_segmentation' then 9
  when 'embeddings_v1' then 10 when 'embedding_processing' then 10
  when 'doy_estimation_v1' then 11 when 'doy_estimation' then 11
  when 'georef_check_v1' then 12 when 'georef_check' then 12
  when 'evaluation_gate_v1' then 13 when 'evaluation_gate' then 13 end;
$$;

create or replace function public.factory_failure_stage(p_error_stage text,p_error_message text)
returns text language sql immutable set search_path='' as $$
 select case raw when 'odm' then 'odm_processing'
  when 'geotiff' then 'ortho_processing' when 'geotiff_dependency' then 'ortho_processing' when 'convert' then 'ortho_processing'
  when 'metadata' then 'metadata_processing' when 'cog' then 'cog_processing' when 'thumbnail' then 'thumbnail_processing'
  when 'deadwood' then 'deadwood_segmentation' when 'deadwood_v1' then 'deadwood_segmentation'
  when 'treecover' then 'forest_cover_segmentation' when 'treecover_v1' then 'forest_cover_segmentation'
  when 'treecover_segmentation' then 'forest_cover_segmentation'
  when 'deadwood_treecover_combined_v2' then 'deadwood_treecover_combined_segmentation'
  when 'aoi_v1' then 'aoi_segmentation' when 'embeddings_v1' then 'embedding_processing'
  when 'doy_estimation_v1' then 'doy_estimation' when 'georef_check_v1' then 'georef_check'
  when 'evaluation_gate_v1' then 'evaluation_gate'
  when 'processing' then 'unknown' else raw end
 from (select lower(coalesce(nullif(p_error_stage,''),
  substring(p_error_message from '^Processing container crashed during (\w+)'),
  substring(p_error_message from '^(\w+) processing failed'),
  case when p_error_message ~* '^(ODM processing failed|No raw_images entry|No supported images|Invalid ZIP|Unsupported ZIP|Bad CRC|Bad magic number)'
   then 'odm_processing' end,
  'unknown')) as raw) s;
$$;
