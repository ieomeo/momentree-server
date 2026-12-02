create table if not exists public.mind_calendar (
 user_id uuid not null references public.users(id) on delete cascade,
 day date not null,
 note text not null default '' check (char_length(note) <= 120),
 primary key (user_id, day)
);
alter table public.mind_calendar enable row level security;
revoke all on public.mind_calendar from anon, authenticated;
grant select, insert, update on public.mind_calendar to service_role;
