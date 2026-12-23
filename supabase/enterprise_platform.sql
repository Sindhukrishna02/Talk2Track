-- Talk2Track Enterprise Platform Additive Migration
-- Preserves all existing tables, rows, and RLS policies.
-- Apply in Supabase Dashboard > SQL Editor after core_workspace.sql,
-- ai_meeting_intelligence.sql, voice_recordings_storage.sql, and video_conferencing.sql.

-- 1. Additive task intelligence columns (preserves existing assigned_to uuid and rows)
alter table public.tasks
  add column if not exists source_meeting_id uuid references public.meetings(id) on delete set null,
  add column if not exists assignee_name text,
  add column if not exists completed_at timestamptz;

create index if not exists tasks_source_meeting_id_idx on public.tasks(source_meeting_id);

-- 2. Additive AI meeting intelligence columns
alter table public.meeting_insights
  add column if not exists detailed_summary text,
  add column if not exists topics jsonb not null default '[]'::jsonb,
  add column if not exists questions jsonb not null default '[]'::jsonb,
  add column if not exists follow_up_recommendations jsonb not null default '[]'::jsonb;

-- 3. LiveKit Egress recording jobs
create table if not exists public.meeting_egresses (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  meeting_id uuid not null references public.meetings(id) on delete cascade,
  room_id uuid references public.video_rooms(id) on delete set null,
  room_name text not null,
  egress_id text not null unique,
  status text not null default 'starting'
    check (status in ('starting', 'active', 'ending', 'complete', 'failed')),
  consent_acknowledged boolean not null default false,
  storage_provider text,
  file_location text,
  file_size_bytes bigint,
  duration_seconds integer,
  error_message text,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists meeting_egresses_owner_id_idx on public.meeting_egresses(owner_id);
create index if not exists meeting_egresses_meeting_id_idx on public.meeting_egresses(meeting_id);
create index if not exists meeting_egresses_room_id_idx on public.meeting_egresses(room_id);

alter table public.meeting_egresses enable row level security;

drop policy if exists meeting_egresses_select_own on public.meeting_egresses;
create policy meeting_egresses_select_own on public.meeting_egresses
  for select to authenticated
  using (owner_id = (select auth.uid()));

drop policy if exists meeting_egresses_insert_own on public.meeting_egresses;
create policy meeting_egresses_insert_own on public.meeting_egresses
  for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and exists (
      select 1 from public.meetings m
      where m.id = meeting_id and m.owner_id = (select auth.uid())
    )
  );

drop policy if exists meeting_egresses_update_own on public.meeting_egresses;
create policy meeting_egresses_update_own on public.meeting_egresses
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists meeting_egresses_delete_own on public.meeting_egresses;
create policy meeting_egresses_delete_own on public.meeting_egresses
  for delete to authenticated
  using (owner_id = (select auth.uid()));

-- 4. Task comments & activity history
create table if not exists public.task_comments (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references public.tasks(id) on delete cascade,
  author_id uuid not null references auth.users(id) on delete cascade,
  author_name text not null default 'User',
  content text not null check (char_length(trim(content)) > 0),
  created_at timestamptz not null default now()
);

create index if not exists task_comments_task_id_idx on public.task_comments(task_id, created_at desc);

alter table public.task_comments enable row level security;

drop policy if exists task_comments_select_own on public.task_comments;
create policy task_comments_select_own on public.task_comments
  for select to authenticated
  using (
    exists (
      select 1 from public.tasks t
      where t.id = task_id and (t.owner_id = (select auth.uid()) or t.assigned_to = (select auth.uid()))
    )
  );

drop policy if exists task_comments_insert_own on public.task_comments;
create policy task_comments_insert_own on public.task_comments
  for insert to authenticated
  with check (
    author_id = (select auth.uid())
    and exists (
      select 1 from public.tasks t
      where t.id = task_id and (t.owner_id = (select auth.uid()) or t.assigned_to = (select auth.uid()))
    )
  );

drop policy if exists task_comments_delete_own on public.task_comments;
create policy task_comments_delete_own on public.task_comments
  for delete to authenticated
  using (author_id = (select auth.uid()));

create table if not exists public.task_activity (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references public.tasks(id) on delete cascade,
  actor_id uuid not null references auth.users(id) on delete cascade,
  actor_name text not null default 'User',
  action text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists task_activity_task_id_idx on public.task_activity(task_id, created_at desc);

alter table public.task_activity enable row level security;

drop policy if exists task_activity_select_own on public.task_activity;
create policy task_activity_select_own on public.task_activity
  for select to authenticated
  using (
    exists (
      select 1 from public.tasks t
      where t.id = task_id and (t.owner_id = (select auth.uid()) or t.assigned_to = (select auth.uid()))
    )
  );

drop policy if exists task_activity_insert_own on public.task_activity;
create policy task_activity_insert_own on public.task_activity
  for insert to authenticated
  with check (
    actor_id = (select auth.uid())
    and exists (
      select 1 from public.tasks t
      where t.id = task_id and (t.owner_id = (select auth.uid()) or t.assigned_to = (select auth.uid()))
    )
  );

-- 5. Persistent notifications & user notification preferences
create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  task_id uuid references public.tasks(id) on delete cascade,
  meeting_id uuid references public.meetings(id) on delete cascade,
  event_type text not null
    check (event_type in (
      'task_assigned',
      'task_reassigned',
      'deadline_changed',
      'deadline_approaching',
      'task_overdue',
      'task_completed',
      'meeting_reminder',
      'recording_ready'
    )),
  title text not null,
  message text not null,
  channel text not null default 'in_app' check (channel in ('in_app', 'email', 'both')),
  email_sent boolean not null default false,
  is_read boolean not null default false,
  read_at timestamptz,
  dedupe_key text,
  created_at timestamptz not null default now()
);

create index if not exists notifications_user_id_idx on public.notifications(user_id, created_at desc);
create unique index if not exists notifications_user_dedupe_idx
  on public.notifications(user_id, dedupe_key)
  where dedupe_key is not null;

alter table public.notifications enable row level security;

drop policy if exists notifications_select_own on public.notifications;
create policy notifications_select_own on public.notifications
  for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists notifications_insert_own on public.notifications;
create policy notifications_insert_own on public.notifications
  for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists notifications_update_own on public.notifications;
create policy notifications_update_own on public.notifications
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists notifications_delete_own on public.notifications;
create policy notifications_delete_own on public.notifications
  for delete to authenticated
  using (user_id = (select auth.uid()));

create table if not exists public.notification_preferences (
  user_id uuid primary key references auth.users(id) on delete cascade,
  in_app_enabled boolean not null default true,
  email_enabled boolean not null default true,
  reminder_hours_before integer not null default 24 check (reminder_hours_before between 1 and 168),
  overdue_alerts_enabled boolean not null default true,
  timezone text not null default 'UTC',
  updated_at timestamptz not null default now()
);

alter table public.notification_preferences enable row level security;

drop policy if exists notification_prefs_select_own on public.notification_preferences;
create policy notification_prefs_select_own on public.notification_preferences
  for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists notification_prefs_insert_own on public.notification_preferences;
create policy notification_prefs_insert_own on public.notification_preferences
  for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists notification_prefs_update_own on public.notification_preferences;
create policy notification_prefs_update_own on public.notification_preferences
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- 6. Security audit logs
create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid not null references auth.users(id) on delete cascade,
  action text not null,
  resource_type text not null,
  resource_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists audit_logs_actor_id_idx on public.audit_logs(actor_id, created_at desc);

alter table public.audit_logs enable row level security;

drop policy if exists audit_logs_select_own on public.audit_logs;
create policy audit_logs_select_own on public.audit_logs
  for select to authenticated
  using (actor_id = (select auth.uid()));

drop policy if exists audit_logs_insert_own on public.audit_logs;
create policy audit_logs_insert_own on public.audit_logs
  for insert to authenticated
  with check (actor_id = (select auth.uid()));

grant select, insert, update, delete on table
  public.meeting_egresses,
  public.task_comments,
  public.task_activity,
  public.notifications,
  public.notification_preferences,
  public.audit_logs
to authenticated;
