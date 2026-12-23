-- Talk2Track Private Voice Recordings Storage & Metadata Setup
-- Preserves all existing tables and rows.
-- Apply in Supabase Dashboard > SQL Editor if you want persistent private audio storage.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'meeting-recordings',
  'meeting-recordings',
  false,
  52428800,
  array[
    'audio/webm',
    'audio/mp4',
    'audio/m4a',
    'audio/mpeg',
    'audio/mp3',
    'audio/wav',
    'audio/x-wav',
    'audio/ogg',
    'audio/aac',
    'audio/flac'
  ]
)
on conflict (id) do update
set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- Private per-user folder policies on storage.objects (first folder segment must equal auth.uid())
drop policy if exists meeting_recordings_storage_select_own on storage.objects;
create policy meeting_recordings_storage_select_own
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'meeting-recordings'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists meeting_recordings_storage_insert_own on storage.objects;
create policy meeting_recordings_storage_insert_own
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'meeting-recordings'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists meeting_recordings_storage_update_own on storage.objects;
create policy meeting_recordings_storage_update_own
  on storage.objects
  for update
  to authenticated
  using (
    bucket_id = 'meeting-recordings'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id = 'meeting-recordings'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists meeting_recordings_storage_delete_own on storage.objects;
create policy meeting_recordings_storage_delete_own
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'meeting-recordings'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

-- Lightweight metadata table pointing to private storage_path (never stores raw audio bytes)
create table if not exists public.meeting_recordings (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  meeting_id uuid not null references public.meetings(id) on delete cascade,
  project_id uuid references public.projects(id) on delete set null,
  transcript_id uuid references public.meeting_transcripts(id) on delete set null,
  storage_path text not null,
  file_name text not null,
  mime_type text not null,
  file_size_bytes bigint not null check (file_size_bytes > 0),
  duration_seconds integer check (duration_seconds is null or duration_seconds >= 0),
  source_kind text not null default 'microphone' check (source_kind in ('microphone', 'upload')),
  created_at timestamptz not null default now()
);

create index if not exists meeting_recordings_owner_id_idx on public.meeting_recordings(owner_id);
create index if not exists meeting_recordings_meeting_id_idx on public.meeting_recordings(meeting_id);

alter table public.meeting_recordings enable row level security;

drop policy if exists meeting_recordings_select_own on public.meeting_recordings;
create policy meeting_recordings_select_own on public.meeting_recordings
  for select to authenticated
  using (owner_id = (select auth.uid()));

drop policy if exists meeting_recordings_insert_own on public.meeting_recordings;
create policy meeting_recordings_insert_own on public.meeting_recordings
  for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and exists (
      select 1 from public.meetings m
      where m.id = meeting_id and m.owner_id = (select auth.uid())
    )
  );

drop policy if exists meeting_recordings_update_own on public.meeting_recordings;
create policy meeting_recordings_update_own on public.meeting_recordings
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists meeting_recordings_delete_own on public.meeting_recordings;
create policy meeting_recordings_delete_own on public.meeting_recordings
  for delete to authenticated
  using (owner_id = (select auth.uid()));

grant select, insert, update, delete on table public.meeting_recordings to authenticated;
