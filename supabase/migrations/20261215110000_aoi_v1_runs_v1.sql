-- aoi_v1 and aoi_v2 are separate task types again (DT-1680): aoi_v1 runs the AOI model's
-- first version, aoi_v2 the second. Since DT-1674 the processor ran aoi_v1 rows as v2.
--
-- The rows still waiting with aoi_v1 were queued before DT-1674 as "the AOI step" (full
-- reruns), so they now name aoi_v2, the version they would have run. Rows a worker holds are
-- left alone. requeue_dataset_processing and the factory functions already accept both names.
set local lock_timeout = '5s';

-- a row naming both versions keeps one aoi_v2
update public.v2_queue
set task_types = array_remove(task_types, 'aoi_v1')
where 'aoi_v1' = any(task_types) and 'aoi_v2' = any(task_types)
	and not is_processing and claimed_by is null;

update public.v2_queue
set task_types = array_replace(task_types, 'aoi_v1', 'aoi_v2')
where 'aoi_v1' = any(task_types)
	and not is_processing and claimed_by is null;
