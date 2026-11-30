begin;
alter table public.users add column if not exists garden_season text not null default 'auto' check (garden_season in ('auto','spring','summer','autumn','winter'));
alter table public.users add column if not exists garden_sky text not null default 'auto' check (garden_sky in ('auto','dawn','breeze','sunset','shower','rain','mist','cloud','firefly','stars','rainbow'));
commit;
