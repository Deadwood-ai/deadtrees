-- Who downloads the satellite map product and why (DT-1574).
-- Downloading requires an account, so each request is tied to a user whose
-- account email we can write to about product updates. Users see only their
-- own requests; everything else is read with the service role.
create table if not exists "public"."satellite_product_download_requests" (
  "id" uuid primary key default gen_random_uuid(),
  "created_at" timestamptz not null default now(),
  "user_id" uuid not null default auth.uid() references auth.users ("id") on delete cascade,
  "name" text not null check (char_length(btrim("name")) between 1 and 200),
  "affiliation" text not null check (char_length(btrim("affiliation")) between 1 and 300),
  "intended_use" text not null check (char_length(btrim("intended_use")) between 50 and 2000),
  "product_version" text not null check ("product_version" in ('v1', 'v5'))
);

create index if not exists "satellite_product_download_requests_user_id_idx"
  on "public"."satellite_product_download_requests" ("user_id");

alter table "public"."satellite_product_download_requests" enable row level security;

revoke all on table "public"."satellite_product_download_requests" from anon, authenticated;

-- user_id and created_at are not insertable: they always come from the defaults.
grant insert ("name", "affiliation", "intended_use", "product_version")
  on table "public"."satellite_product_download_requests" to authenticated;
grant select on table "public"."satellite_product_download_requests" to authenticated;

drop policy if exists "Users submit their own satellite product download requests"
  on "public"."satellite_product_download_requests";

create policy "Users submit their own satellite product download requests"
  on "public"."satellite_product_download_requests"
  for insert
  to authenticated
  with check ("user_id" = auth.uid());

drop policy if exists "Users read their own satellite product download requests"
  on "public"."satellite_product_download_requests";

create policy "Users read their own satellite product download requests"
  on "public"."satellite_product_download_requests"
  for select
  to authenticated
  using ("user_id" = auth.uid());

comment on table "public"."satellite_product_download_requests" is
  'Download form answers for the Sentinel-2 satellite map product. Signed-in users insert and read their own rows; contact them via auth.users.email.';
