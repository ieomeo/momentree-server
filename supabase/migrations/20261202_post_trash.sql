begin;
alter table public.posts add column if not exists trashed_until timestamptz;
create index if not exists posts_trash_expiry_idx on public.posts(trashed_until) where trashed_until is not null;
create extension if not exists pg_cron;
select cron.schedule('momentree-purge-post-trash','*/15 * * * *', $$delete from public.posts where trashed_until <= now()$$);
commit;
