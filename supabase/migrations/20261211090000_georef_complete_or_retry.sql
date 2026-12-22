-- The georeferencing check is stored only when every reference provider answered (DT-1667).
-- A provider that times out or answers 429 or a gateway error would leave a check resting on
-- fewer references than the next run's, so the processor stores nothing and queues the stage
-- again itself: v2_queue rows get a not_before time, which v2_queue_positions (where workers
-- pick their next task) respects, and an attempt number. When the retries are used up the
-- processor stores the check as unavailable, which never replaces an earlier check, and the
-- audit shows it as its own status (no person is asked). requeue_dataset_processing keeps a
-- waiting retry unless the new request runs the check anyway.
set local lock_timeout = '5s';

alter table public.v2_queue
	add column not_before timestamp with time zone,
	add column attempt smallint not null default 0;

comment on column public.v2_queue.not_before is 'Not claimed before this time (a retry the processor queued).';
comment on column public.v2_queue.attempt is 'How many times the processor queued this stage again (georeferencing check).';

-- From 20261007090000_cog_path_readers.sql, with rows not yet due left out and the attempt added.
create or replace view public.v2_queue_positions with (security_invoker = true) as
with positions as (
	select row_number() over (order by v2_queue.priority desc, v2_queue.created_at) as current_position,
		v2_queue.id,
		v2_queue.dataset_id,
		v2_queue.user_id,
		v2_queue.build_args,
		v2_queue.created_at,
		v2_queue.is_processing,
		v2_queue.claimed_by,
		v2_queue.claimed_at,
		v2_queue.priority,
		v2_queue.task_types,
		v2_queue.attempt
	from public.v2_queue
	where not v2_queue.is_processing
		and (v2_queue.not_before is null or v2_queue.not_before <= now())
	order by v2_queue.priority desc, v2_queue.created_at
), avg_time as (
	select internal.average_cog_processing_runtime() as avg
)
select avg_time.avg * positions.current_position::double precision as estimated_time,
	positions.current_position,
	positions.id,
	positions.dataset_id,
	positions.user_id,
	positions.build_args,
	positions.created_at,
	positions.is_processing,
	positions.priority,
	positions.task_types,
	avg_time.avg,
	positions.claimed_by,
	positions.claimed_at,
	positions.attempt
from positions, avg_time;

-- Queue the georeferencing check of a dataset again, at the lowest priority and not before
-- p_not_before. A dataset has at most one waiting retry, so a repeat changes nothing.
create function public.queue_georef_retry(
	p_dataset_id bigint,
	p_task_type text,
	p_attempt integer,
	p_not_before timestamp with time zone
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
	if not internal.is_audit_worker() then
		raise exception 'Only the processor queues georeferencing retries' using errcode = '42501';
	end if;
	if p_task_type not in ('georef_check_v1', 'georef_check_v2') then
		raise exception 'Not a georeferencing check: %', p_task_type using errcode = '22023';
	end if;
	insert into public.v2_queue (dataset_id, user_id, task_types, priority, is_processing, not_before, attempt)
	select p_dataset_id, auth.uid(), array[p_task_type], 1, false, p_not_before, p_attempt
	where not exists (
		select 1 from public.v2_queue q
		where q.dataset_id = p_dataset_id and not q.is_processing and q.not_before is not null
			and q.task_types && array['georef_check_v1', 'georef_check_v2']
	);
end;
$$;

revoke all on function public.queue_georef_retry(bigint, text, integer, timestamp with time zone) from public, anon;
grant execute on function public.queue_georef_retry(bigint, text, integer, timestamp with time zone)
	to authenticated, service_role;

alter table public.v2_georef_checks
	drop constraint v2_georef_checks_decision_check,
	add constraint v2_georef_checks_decision_check
		check (decision in ('good', 'poor', 'uncertain', 'unavailable')),
	drop constraint v2_georef_checks_evidence_level_check,
	add constraint v2_georef_checks_evidence_level_check
		check (evidence_level in ('strong', 'qualified', 'gross', 'insufficient', 'conflict', 'unavailable')),
	add constraint v2_georef_checks_unavailable_check
		check ((decision = 'unavailable') = (evidence_level = 'unavailable'));

-- From 20261126120000_audit_answers.sql; an unavailable check never replaces an earlier check.
create or replace function public.store_georef_check(p_check jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
	if not internal.is_audit_worker() then
		raise exception 'Only the processor stores georeferencing checks' using errcode = '42501';
	end if;
	insert into public.v2_georef_checks
	-- the column defaults for keys the caller leaves out (populate_record would null them)
	select * from jsonb_populate_record(
		null::public.v2_georef_checks,
		'{"evidence_groups": 0, "support": 0, "edge_support": 0, "used_aoi": false, "reference_evidence": [], "reference_errors": {}, "metadata": {}}'::jsonb
			|| p_check || jsonb_build_object('created_at', now(), 'updated_at', now()))
	on conflict (dataset_id) do update set
		model_version = excluded.model_version,
		rules_version = excluded.rules_version,
		decision = excluded.decision,
		evidence_level = excluded.evidence_level,
		reason = excluded.reason,
		p90_m = excluded.p90_m,
		evidence_groups = excluded.evidence_groups,
		support = excluded.support,
		edge_support = excluded.edge_support,
		used_aoi = excluded.used_aoi,
		reference_evidence = excluded.reference_evidence,
		reference_errors = excluded.reference_errors,
		metadata = excluded.metadata,
		updated_at = excluded.updated_at
	where excluded.decision <> 'unavailable' or public.v2_georef_checks.decision = 'unavailable';
end;
$$;

-- From 20261126235000_georef_estimate_only.sql, with the unavailable status added:
--   unavailable   reference providers stayed unavailable through every retry; the check
--                 did not run
create or replace function audit.georef_output_v1(p_check public.v2_georef_checks)
returns jsonb
language sql immutable set search_path = ''
as $$
	with rules as (
		select 100 as min_inliers,           -- matches consistent with the fitted shift
			0.5::real as min_inlier_fraction, -- share of the confident matches that are inliers
			4 as min_cells                    -- of the 16 image grid cells holding an inlier
	), refs as (
		select (e ->> 'p90_m')::real as p90_m,
			coalesce((e ->> 'inliers')::integer, 0) >= r.min_inliers as plenty,
			coalesce((e ->> 'inliers')::integer, 0) >= r.min_inliers
				and coalesce((e ->> 'inlier_fraction')::real, 0) >= r.min_inlier_fraction
				and coalesce((e ->> 'cells')::integer, 0) >= r.min_cells
				and e ->> 'p90_m' is not null as counts
		from jsonb_array_elements(p_check.reference_evidence) e
		cross join rules r
	)
	select case
		when p_check.decision = 'unavailable' then jsonb_build_object('status', 'unavailable', 'offset_m', null)
		when bool_or(counts) then jsonb_build_object('status', 'estimated', 'offset_m',
			round((percentile_cont(0.5) within group (order by p90_m) filter (where counts))::numeric, 2))
		when bool_or(plenty) then jsonb_build_object('status', 'needs_review', 'offset_m', null)
		else jsonb_build_object('status', 'no_reference', 'offset_m', null)
	end
	from refs;
$$;

-- From 20261210140000_georef_check_v2.sql; a waiting georeferencing retry survives a requeue
-- that does not run the check.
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
		'georef_check_v2', 'evaluation_gate_v1'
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
				is_georef_check_done = is_georef_check_done and not (p_task_types && array['georef_check_v1', 'georef_check_v2']),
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

	-- a waiting georeferencing retry stays unless this request runs the check anyway
	delete from public.v2_queue
	where dataset_id = p_dataset_id
		and (not_before is null or p_task_types && array['georef_check_v1', 'georef_check_v2']);

	insert into public.v2_queue (dataset_id, user_id, task_types, priority, is_processing)
	values (p_dataset_id, v_uid, p_task_types, p_priority, false)
	returning * into v_task;
	return v_task;
end;
$$;
