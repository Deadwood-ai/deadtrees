-- Patch classifier verdicts per CLIP tile and prediction label (DT-1677, docs/patch-quality.md).
--
-- The patch_quality_v1 stage gives every tile of the embedding grid (v2_tile_embeddings) the
-- audit verdict of a prediction label: ok, minor (under 20 % of the 51.2 m tile marked wrongly
-- or missed), major (over 20 %) or ambiguous. A scoring (v2_patch_quality) is one label scored
-- by one classifier version; its tiles are v2_patch_quality_tiles. The stage opens a scoring,
-- stores its tiles in parts, then completes it, which removes the label's earlier scoring of
-- the same version. Readers take complete scorings only, so they never see a half-stored one.
-- A label's scorings go with the label (a rerun of a segmentation model publishes a new label
-- and deletes the old one).

set local lock_timeout = '5s';

create type public.patch_quality_verdict as enum ('ok', 'minor', 'major', 'ambiguous');

create table public.v2_patch_quality (
	id bigint generated always as identity primary key,
	dataset_id bigint not null references public.v2_datasets (id) on delete cascade,
	-- the prediction label scored, its layer and model (copied from the label at the start)
	label_id bigint not null references public.v2_labels (id) on delete cascade,
	layer text not null check (layer in ('deadwood', 'forest_cover')),
	model_config jsonb not null,
	-- the other layer's label the classifier saw with it (the preferred model's, as in
	-- training); a record only, it may since have been replaced
	context_label_id bigint,
	-- the classifier (models/patch_quality_v1 manifest version): a new model is a new version
	model_version text not null,
	ortho_sha256 text,
	-- the UTM zone (EPSG) of the embedding grid the tiles were rendered in
	grid_epsg integer not null,
	tiles integer not null check (tiles >= 0),
	-- false while the stage stores the tiles; at most one complete scoring per label and version
	complete boolean not null default false,
	-- set on completion: the tiles at least 90 % inside the AOI (INSIDE_AOI), the ones the audit
	-- counts, and their verdicts
	inside integer check (inside >= 0),
	ok integer check (ok >= 0),
	minor integer check (minor >= 0),
	major integer check (major >= 0),
	ambiguous integer check (ambiguous >= 0),
	-- device, timings, block counts
	metadata jsonb not null default '{}'::jsonb,
	created_at timestamptz not null default now(),
	completed_at timestamptz
);

create unique index v2_patch_quality_current on public.v2_patch_quality (label_id, model_version) where complete;
create index v2_patch_quality_dataset_id_idx on public.v2_patch_quality (dataset_id);

comment on table public.v2_patch_quality is
	'Patch classifier: a prediction label scored by one classifier version; its verdicts per CLIP tile are v2_patch_quality_tiles (docs/patch-quality.md).';

create table public.v2_patch_quality_tiles (
	scoring_id bigint not null references public.v2_patch_quality (id) on delete cascade,
	-- the tile: its window in the embedding grid (512 px at 10 cm), as in v2_tile_embeddings
	-- and audit.tiles of the scoring's dataset
	pixel_x0 integer not null,
	pixel_y0 integer not null,
	-- the share of the 51.2 m tile inside the AOI the stage scored with (1 without one)
	aoi_share real not null check (aoi_share between 0 and 1),
	verdict public.patch_quality_verdict not null,
	-- the verdict probabilities; verdict is their argmax after the model's offsets, and p_major
	-- ranks tiles for review (it is not calibrated)
	p_ok real not null check (p_ok between 0 and 1),
	p_minor real not null check (p_minor between 0 and 1),
	p_major real not null check (p_major between 0 and 1),
	p_ambiguous real not null check (p_ambiguous between 0 and 1),
	primary key (scoring_id, pixel_x0, pixel_y0)
);

comment on table public.v2_patch_quality_tiles is
	'Patch classifier verdict per CLIP tile in a scoring (v2_patch_quality); count only complete scorings (docs/patch-quality.md).';

alter table public.v2_patch_quality enable row level security;
alter table public.v2_patch_quality_tiles enable row level security;
revoke all on table public.v2_patch_quality, public.v2_patch_quality_tiles from public, anon, authenticated;
grant select on table public.v2_patch_quality, public.v2_patch_quality_tiles to authenticated, analyst;
grant all on table public.v2_patch_quality, public.v2_patch_quality_tiles to service_role;
create policy "Auditors and the processor read" on public.v2_patch_quality for select to authenticated
	using ((select internal.can_read_audit_checks()));
create policy "Auditors and the processor read" on public.v2_patch_quality_tiles for select to authenticated
	using ((select internal.can_read_audit_checks()));
create policy analyst_select on public.v2_patch_quality for select to analyst using (true);
create policy analyst_select on public.v2_patch_quality_tiles for select to analyst using (true);

-- The processor opens a scoring: p_scoring {dataset_id, label_id, context_label_id,
-- model_version, ortho_sha256, grid_epsg, tiles, metadata}; the layer and model come from the label. Removes
-- the label's unfinished scorings of the version (a run that failed while storing). Returns the
-- scoring id.
create function public.start_patch_quality(p_scoring jsonb)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_row public.v2_patch_quality;
	v_id bigint;
begin
	if not internal.is_audit_worker() then
		raise exception 'Only the processor stores patch quality' using errcode = '42501';
	end if;
	v_row := jsonb_populate_record(null::public.v2_patch_quality, '{"metadata": {}}'::jsonb || p_scoring);
	select l.label_data::text, l.model_config into v_row.layer, v_row.model_config
	from public.v2_labels l
	where l.id = v_row.label_id and l.dataset_id = v_row.dataset_id
		and l.label_source = 'model_prediction' and l.label_data::text in ('deadwood', 'forest_cover');
	if v_row.layer is null then
		raise exception 'label % is not a prediction of dataset %', v_row.label_id, v_row.dataset_id;
	end if;
	delete from public.v2_patch_quality q
	where q.label_id = v_row.label_id and q.model_version = v_row.model_version and not q.complete;
	insert into public.v2_patch_quality (
		dataset_id, label_id, layer, model_config, context_label_id, model_version, ortho_sha256, grid_epsg, tiles,
		metadata
	)
	values (
		v_row.dataset_id, v_row.label_id, v_row.layer, coalesce(v_row.model_config, '{}'::jsonb),
		v_row.context_label_id, v_row.model_version, v_row.ortho_sha256, v_row.grid_epsg, v_row.tiles, v_row.metadata
	)
	returning id into v_id;
	return v_id;
end;
$$;
revoke all on function public.start_patch_quality(jsonb) from public, anon;
grant execute on function public.start_patch_quality(jsonb) to authenticated, service_role;

-- The processor stores a part of an open scoring's tiles: p_tiles [{pixel_x0, pixel_y0,
-- aoi_share, verdict, probs [ok, minor, major, ambiguous]}]. A repeated part replaces its tiles.
create function public.store_patch_quality_tiles(p_scoring_id bigint, p_tiles jsonb)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_stored integer;
begin
	if not internal.is_audit_worker() then
		raise exception 'Only the processor stores patch quality' using errcode = '42501';
	end if;
	if not exists (select 1 from public.v2_patch_quality q where q.id = p_scoring_id and not q.complete) then
		raise exception 'scoring % is not open', p_scoring_id;
	end if;
	insert into public.v2_patch_quality_tiles as t (
		scoring_id, pixel_x0, pixel_y0, aoi_share, verdict, p_ok, p_minor, p_major, p_ambiguous
	)
	select p_scoring_id, (e.t ->> 'pixel_x0')::integer, (e.t ->> 'pixel_y0')::integer,
		(e.t ->> 'aoi_share')::real, (e.t ->> 'verdict')::public.patch_quality_verdict,
		(e.t -> 'probs' ->> 0)::real, (e.t -> 'probs' ->> 1)::real,
		(e.t -> 'probs' ->> 2)::real, (e.t -> 'probs' ->> 3)::real
	from jsonb_array_elements(coalesce(p_tiles, '[]'::jsonb)) as e (t)
	on conflict (scoring_id, pixel_x0, pixel_y0) do update set
		aoi_share = excluded.aoi_share,
		verdict = excluded.verdict,
		p_ok = excluded.p_ok,
		p_minor = excluded.p_minor,
		p_major = excluded.p_major,
		p_ambiguous = excluded.p_ambiguous;
	get diagnostics v_stored = row_count;
	return v_stored;
end;
$$;
revoke all on function public.store_patch_quality_tiles(bigint, jsonb) from public, anon;
grant execute on function public.store_patch_quality_tiles(bigint, jsonb) to authenticated, service_role;

-- The processor completes a scoring once every tile is stored: it becomes the label's scoring
-- of its version, with its verdict counts over the tiles at least 90 % inside the AOI, and the
-- earlier one (with its tiles) is removed. Fails unless all the tiles are there. Completing a
-- complete scoring again changes nothing.
create function public.complete_patch_quality(p_scoring_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_row public.v2_patch_quality;
	v_tiles integer;
	v_removed integer;
begin
	if not internal.is_audit_worker() then
		raise exception 'Only the processor stores patch quality' using errcode = '42501';
	end if;
	select * into v_row from public.v2_patch_quality q where q.id = p_scoring_id for update;
	if v_row.id is null then
		raise exception 'scoring % does not exist', p_scoring_id;
	end if;
	select count(*) into v_tiles from public.v2_patch_quality_tiles t where t.scoring_id = p_scoring_id;
	if v_tiles <> v_row.tiles then
		raise exception 'scoring % has % stored tiles, not %', p_scoring_id, v_tiles, v_row.tiles;
	end if;
	delete from public.v2_patch_quality q
	where q.label_id = v_row.label_id and q.model_version = v_row.model_version and q.complete
		and q.id <> p_scoring_id;
	get diagnostics v_removed = row_count;
	update public.v2_patch_quality q set
		complete = true,
		completed_at = coalesce(q.completed_at, now()),
		inside = c.inside, ok = c.ok, minor = c.minor, major = c.major, ambiguous = c.ambiguous
	from (
		select count(*) as inside,
			count(*) filter (where t.verdict = 'ok') as ok,
			count(*) filter (where t.verdict = 'minor') as minor,
			count(*) filter (where t.verdict = 'major') as major,
			count(*) filter (where t.verdict = 'ambiguous') as ambiguous
		from public.v2_patch_quality_tiles t
		where t.scoring_id = p_scoring_id and t.aoi_share >= 0.9
	) c
	where q.id = p_scoring_id;
	return jsonb_build_object('scoring_id', p_scoring_id, 'tiles', v_tiles, 'replaced', v_removed);
end;
$$;
revoke all on function public.complete_patch_quality(bigint) from public, anon;
grant execute on function public.complete_patch_quality(bigint) to authenticated, service_role;
