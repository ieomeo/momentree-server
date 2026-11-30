begin;
alter table public.posts add column if not exists audio_path text;
insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
values ('lyrics-audio','lyrics-audio',false,10485760,array['audio/mpeg','audio/mp4','audio/x-m4a'])
on conflict (id) do update set public=false,file_size_limit=excluded.file_size_limit,allowed_mime_types=excluded.allowed_mime_types;
commit;
