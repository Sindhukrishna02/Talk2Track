-- Talk2Track AI Meeting Intelligence migration
-- Preserves all existing tables (projects, meetings, tasks) and existing rows.
-- Apply in Supabase Dashboard > SQL Editor.

create table if not exists public.meeting_transcripts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  meeting_id uuid not null references public.meetings(id) on delete cascade,
  project_id uuid references public.projects(id) on delete set null,
  source_type text not null default 'paste' check (source_type in ('paste', 'upload')),
  file_name text,
  content text not null check (char_length(trim(content)) > 0),
  word_count integer not null default 0 check (word_count >= 0),
  created_at timestamptz not null default now()
);

create table if not exists public.meeting_insights (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  meeting_id uuid not null references public.meetings(id) on delete cascade,
  project_id uuid references public.projects(id) on delete set null,
  transcript_id uuid references public.meeting_transcripts(id) on delete set null,
  summary text not null check (char_length(trim(summary)) > 0),
  key_points jsonb not null default '[]'::jsonb,
  decisions jsonb not null default '[]'::jsonb,
  risks jsonb not null default '[]'::jsonb,
  provider text not null,
  model text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.meeting_action_items (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  insight_id uuid not null references public.meeting_insights(id) on delete cascade,
  meeting_id uuid not null references public.meetings(id) on delete cascade,
  project_id uuid references public.projects(id) on delete set null,
  title text not null check (char_length(trim(title)) > 0),
  description text not null default '',
  suggested_owner text,
  priority text not null default 'medium' check (priority in ('low', 'medium', 'high', 'urgent')),
  due_date date,
  status text not null default 'pending' check (status in ('pending', 'approved', 'dismissed')),
  task_id uuid references public.tasks(id) on delete set null,
  fingerprint text not null,
  created_at timestamptz not null default now(),
  approved_at timestamptz
);

create index if not exists meeting_transcripts_owner_id_idx on public.meeting_transcripts(owner_id);
create index if not exists meeting_transcripts_meeting_id_idx on public.meeting_transcripts(meeting_id);
create index if not exists meeting_insights_owner_id_idx on public.meeting_insights(owner_id);
create index if not exists meeting_insights_meeting_id_idx on public.meeting_insights(meeting_id);
create index if not exists meeting_insights_created_at_idx on public.meeting_insights(created_at desc);
create index if not exists meeting_action_items_owner_id_idx on public.meeting_action_items(owner_id);
create index if not exists meeting_action_items_insight_id_idx on public.meeting_action_items(insight_id);
create index if not exists meeting_action_items_status_idx on public.meeting_action_items(status);
create unique index if not exists meeting_action_items_approved_dedupe_idx
  on public.meeting_action_items(owner_id, meeting_id, fingerprint)
  where status = 'approved';

alter table public.meeting_transcripts enable row level security;
alter table public.meeting_insights enable row level security;
alter table public.meeting_action_items enable row level security;

-- meeting_transcripts RLS policies
drop policy if exists ai_transcripts_select_own on public.meeting_transcripts;
create policy ai_transcripts_select_own on public.meeting_transcripts
  for select to authenticated
  using (owner_id = (select auth.uid()));

drop policy if exists ai_transcripts_insert_own on public.meeting_transcripts;
create policy ai_transcripts_insert_own on public.meeting_transcripts
  for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and exists (
      select 1 from public.meetings m
      where m.id = meeting_id and m.owner_id = (select auth.uid())
    )
  );

drop policy if exists ai_transcripts_update_own on public.meeting_transcripts;
create policy ai_transcripts_update_own on public.meeting_transcripts
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists ai_transcripts_delete_own on public.meeting_transcripts;
create policy ai_transcripts_delete_own on public.meeting_transcripts
  for delete to authenticated
  using (owner_id = (select auth.uid()));

-- meeting_insights RLS policies
drop policy if exists ai_insights_select_own on public.meeting_insights;
create policy ai_insights_select_own on public.meeting_insights
  for select to authenticated
  using (owner_id = (select auth.uid()));

drop policy if exists ai_insights_insert_own on public.meeting_insights;
create policy ai_insights_insert_own on public.meeting_insights
  for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and exists (
      select 1 from public.meetings m
      where m.id = meeting_id and m.owner_id = (select auth.uid())
    )
  );

drop policy if exists ai_insights_update_own on public.meeting_insights;
create policy ai_insights_update_own on public.meeting_insights
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists ai_insights_delete_own on public.meeting_insights;
create policy ai_insights_delete_own on public.meeting_insights
  for delete to authenticated
  using (owner_id = (select auth.uid()));

-- meeting_action_items RLS policies
drop policy if exists ai_action_items_select_own on public.meeting_action_items;
create policy ai_action_items_select_own on public.meeting_action_items
  for select to authenticated
  using (owner_id = (select auth.uid()));

drop policy if exists ai_action_items_insert_own on public.meeting_action_items;
create policy ai_action_items_insert_own on public.meeting_action_items
  for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and exists (
      select 1 from public.meeting_insights i
      where i.id = insight_id and i.owner_id = (select auth.uid())
    )
  );

drop policy if exists ai_action_items_update_own on public.meeting_action_items;
create policy ai_action_items_update_own on public.meeting_action_items
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists ai_action_items_delete_own on public.meeting_action_items;
create policy ai_action_items_delete_own on public.meeting_action_items
  for delete to authenticated
  using (owner_id = (select auth.uid()));

-- Grant table privileges to authenticated users (RLS policies above still enforce owner-only access)
grant select, insert, update, delete on table
  public.meeting_transcripts,
  public.meeting_insights,
  public.meeting_action_items
to authenticated;
