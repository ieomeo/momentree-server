begin;
alter table public.posts add column if not exists edited_at timestamptz;
alter table public.comments add column if not exists parent_id uuid references public.comments(id) on delete set null;
create index if not exists comments_parent_idx on public.comments(parent_id);
commit;
