create table if not exists public.time_letters (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references public.users(id) on delete cascade,
 title text not null check (char_length(title) between 1 and 60),
 body text not null check (char_length(body) between 1 and 1000),
 opens_on date not null,
 opened_at timestamptz
);
create index if not exists time_letters_owner_date on public.time_letters(user_id, opens_on, id);
alter table public.time_letters enable row level security;
revoke all on public.time_letters from public, anon, authenticated;
grant select, insert, update on public.time_letters to service_role;
