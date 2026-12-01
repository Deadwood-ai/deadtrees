-- Large prediction polygons are cut as stored again (DT-1647).
--
-- 20261201090000 repaired every polygon before the cut. On a forest prediction of polygons over
-- 64 KB (dataset 669) ST_MakeValid made a single box's read outlast the audit worker's 8 s
-- statement timeout, which fails the run. The small polygons, cut with ST_ClipByBox2D, stay
-- repaired: that cut is the one that turned an invalid polygon into the whole box. The big
-- ones go through ST_Intersection, which raises on invalid input rather than returning a wrong
-- piece, as before.
set local lock_timeout = '5s';

create or replace function internal.prediction_pieces(p_label_id bigint, p_boxes public.geometry[])
returns table (box_index bigint, piece public.geometry)
language sql stable set search_path = ''
as $$
	with boxes as (
		select b.box, b.i from unnest(p_boxes) with ordinality as b (box, i)
	),
	layer as (
		select l.label_data::text as name from public.v2_labels l where l.id = p_label_id
	),
	hits as (
		-- pg_column_size reads the stored size without fetching the geometry
		select b.i, g.id, g.geometry, pg_catalog.pg_column_size(g.geometry) > 65536 as big
		from boxes b
		join public.v2_deadwood_geometries g on g.geometry operator(public.&&) b.box
		where (select name from layer) = 'deadwood' and g.label_id = p_label_id and not g.is_deleted
		union all
		select b.i, g.id, g.geometry, pg_catalog.pg_column_size(g.geometry) > 65536
		from boxes b
		join public.v2_forest_cover_geometries g on g.geometry operator(public.&&) b.box
		where (select name from layer) = 'forest_cover' and g.label_id = p_label_id and not g.is_deleted
	),
	-- materialized: inlined into the join below, the intersection would run once per row. A big
	-- polygon is cut as stored: repairing one on every read outlasts the statement timeout.
	big as materialized (
		select d.id, p.geom as part
		from (select distinct on (h.id) h.id, h.geometry from hits h where h.big order by h.id) d
		join (
			select h.id, public.st_union(b.box) as area from hits h join boxes b on b.i = h.i where h.big group by h.id
		) u on u.id = d.id
		cross join lateral public.st_dump(public.st_intersection(d.geometry, u.area)) p
	),
	parts as (
		select h.i, public.st_makevalid(h.geometry) as part from hits h where not h.big
		union all
		select h.i, g.part
		from hits h
		join big g on g.id = h.id
		join boxes b on b.i = h.i
		where g.part operator(public.&&) b.box
	),
	-- the parts are valid here; the cut of a valid polygon can still come out invalid
	cut as (
		select p.i, public.st_collectionextract(
			public.st_makevalid(public.st_clipbybox2d(p.part, public.box2d(b.box))), 3
		) as piece
		from parts p
		join boxes b on b.i = p.i
	)
	select c.i, c.piece from cut c where not public.st_isempty(c.piece);
$$;
