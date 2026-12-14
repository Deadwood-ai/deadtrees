-- Editable text of the satellite map release notes (DT-1574).
-- Everyone reads it; operators edit it on the release page. Without a row the
-- page shows the text shipped in the frontend.
create table if not exists "public"."satellite_map_release_notes" (
  "slug" text primary key check ("slug" = 'sentinel-2-satellite-map'),
  "content" jsonb not null check (
    jsonb_typeof("content" -> 'intro') is not distinct from 'string'
    and jsonb_typeof("content" -> 'versions') is not distinct from 'array'
  ),
  "updated_at" timestamptz not null default now(),
  "updated_by" uuid default auth.uid() references auth.users ("id") on delete set null
);

alter table "public"."satellite_map_release_notes" enable row level security;

revoke all on table "public"."satellite_map_release_notes" from anon, authenticated;
grant select on table "public"."satellite_map_release_notes" to anon, authenticated;
-- updated_by always comes from the session.
-- slug is in the update grant only because an upsert sets it; its check pins it.
grant insert ("slug", "content"), update ("slug", "content")
  on table "public"."satellite_map_release_notes" to authenticated;

drop policy if exists "Anyone reads the satellite map release notes"
  on "public"."satellite_map_release_notes";
create policy "Anyone reads the satellite map release notes"
  on "public"."satellite_map_release_notes"
  for select
  to anon, authenticated
  using (true);

drop policy if exists "Operators add the satellite map release notes"
  on "public"."satellite_map_release_notes";
create policy "Operators add the satellite map release notes"
  on "public"."satellite_map_release_notes"
  for insert
  to authenticated
  with check (public.can_operate() and "updated_by" = auth.uid());

drop policy if exists "Operators edit the satellite map release notes"
  on "public"."satellite_map_release_notes";
create policy "Operators edit the satellite map release notes"
  on "public"."satellite_map_release_notes"
  for update
  to authenticated
  using (public.can_operate())
  with check (public.can_operate());

-- Record who saved last.
create or replace function public.satellite_map_release_notes_stamp()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end;
$$;

drop trigger if exists "satellite_map_release_notes_stamp"
  on "public"."satellite_map_release_notes";
create trigger "satellite_map_release_notes_stamp"
  before update on "public"."satellite_map_release_notes"
  for each row execute function public.satellite_map_release_notes_stamp();

comment on table "public"."satellite_map_release_notes" is
  'Release notes text for the satellite map release page: {intro, versions: [{version, released, changes, knownIssues}]}. Readable by everyone, editable by operators.';
