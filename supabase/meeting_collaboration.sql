-- Talk2Track Real-Time Meeting Collaboration Migration
-- Additive & idempotent. Preserves all existing tables, rows, and RLS policies.
-- Apply in Supabase Dashboard > SQL Editor after video_conferencing.sql and enterprise_platform.sql.

-- 1. Additive room locking and collaboration permission settings on video_rooms
alter table public.video_rooms
  add column if not exists is_locked boolean not null default false,
  add column if not exists collaboration_settings jsonb not null default '{"whiteboard_permission":"all","annotation_permission":"presenter_and_host"}'::jsonb;

-- 2. Additive whiteboard notes integration column on meeting_insights
alter table public.meeting_insights
  add column if not exists whiteboard_notes jsonb not null default '[]'::jsonb;

-- 3. Persistent collaborative whiteboards per meeting/video room
create table if not exists public.meeting_whiteboards (
  id uuid primary key default gen_random_uuid(),
  meeting_id uuid not null references public.meetings(id) on delete cascade,
  room_id uuid references public.video_rooms(id) on delete set null,
  owner_id uuid not null references auth.users(id) on delete cascade,
  title text not null default 'Meeting Whiteboard',
  elements jsonb not null default '[]'::jsonb,
  extracted_text text not null default '',
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists meeting_whiteboards_meeting_id_uidx
  on public.meeting_whiteboards(meeting_id);
create index if not exists meeting_whiteboards_room_id_idx
  on public.meeting_whiteboards(room_id);

alter table public.meeting_whiteboards enable row level security;

create or replace function public.can_edit_meeting_whiteboard(
  p_meeting_id uuid,
  p_room_id uuid,
  p_owner_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_meeting_owner uuid;
  v_room record;
  v_admission_status text;
  v_wb_perm text;
begin
  if v_uid is null or p_meeting_id is null or p_owner_id is null then
    return false;
  end if;

  select m.owner_id
  into v_meeting_owner
  from public.meetings m
  where m.id = p_meeting_id
  limit 1;

  if not found then
    return false;
  end if;
  if p_owner_id <> v_meeting_owner then
    return false;
  end if;

  if v_meeting_owner = v_uid then
    return p_room_id is null or exists (
      select 1
      from public.video_rooms r
      where r.id = p_room_id
        and r.meeting_id = p_meeting_id
        and r.owner_id = v_uid
    );
  end if;

  if p_room_id is null then
    return false;
  end if;

  select r.id, r.meeting_id, r.collaboration_settings
  into v_room
  from public.video_rooms r
  where r.id = p_room_id
  limit 1;

  if not found then
    return false;
  end if;
  if v_room.meeting_id <> p_meeting_id then
    return false;
  end if;

  select p.admission_status
  into v_admission_status
  from public.video_room_participants p
  where p.room_id = p_room_id and p.user_id = v_uid
  limit 1;

  if v_admission_status is distinct from 'active' then
    return false;
  end if;

  v_wb_perm := coalesce(v_room.collaboration_settings->>'whiteboard_permission', 'all');
  return v_wb_perm <> 'host_only';
end;
$$;

revoke all on function public.can_edit_meeting_whiteboard(uuid, uuid, uuid) from public;
grant execute on function public.can_edit_meeting_whiteboard(uuid, uuid, uuid) to authenticated;

drop policy if exists meeting_whiteboards_select_participant on public.meeting_whiteboards;
create policy meeting_whiteboards_select_participant on public.meeting_whiteboards
  for select to authenticated
  using (
    owner_id = (select auth.uid())
    or exists (
      select 1 from public.video_room_participants p
      where p.room_id = meeting_whiteboards.room_id
        and p.user_id = (select auth.uid())
        and p.admission_status = 'active'
    )
  );

drop policy if exists meeting_whiteboards_insert_participant on public.meeting_whiteboards;
create policy meeting_whiteboards_insert_participant on public.meeting_whiteboards
  for insert to authenticated
  with check (
    public.can_edit_meeting_whiteboard(meeting_id, room_id, owner_id)
  );

drop policy if exists meeting_whiteboards_update_participant on public.meeting_whiteboards;
create policy meeting_whiteboards_update_participant on public.meeting_whiteboards
  for update to authenticated
  using (
    public.can_edit_meeting_whiteboard(meeting_id, room_id, owner_id)
  )
  with check (
    public.can_edit_meeting_whiteboard(meeting_id, room_id, owner_id)
  );

drop policy if exists meeting_whiteboards_delete_own on public.meeting_whiteboards;
create policy meeting_whiteboards_delete_own on public.meeting_whiteboards
  for delete to authenticated
  using (owner_id = (select auth.uid()));

-- 4. Breakout rooms per video meeting
create table if not exists public.meeting_breakout_rooms (
  id uuid primary key default gen_random_uuid(),
  parent_room_id uuid not null references public.video_rooms(id) on delete cascade,
  meeting_id uuid not null references public.meetings(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  livekit_room_name text not null unique,
  status text not null default 'open' check (status in ('open', 'closed')),
  assigned_identities jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  closed_at timestamptz
);

create index if not exists meeting_breakout_rooms_parent_idx
  on public.meeting_breakout_rooms(parent_room_id, status);

alter table public.meeting_breakout_rooms enable row level security;

drop policy if exists meeting_breakout_select_participant on public.meeting_breakout_rooms;
create policy meeting_breakout_select_participant on public.meeting_breakout_rooms
  for select to authenticated
  using (
    owner_id = (select auth.uid())
    or exists (
      select 1 from public.video_room_participants p
      where p.room_id = meeting_breakout_rooms.parent_room_id
        and p.user_id = (select auth.uid())
        and p.admission_status = 'active'
    )
  );

drop policy if exists meeting_breakout_insert_own on public.meeting_breakout_rooms;
create policy meeting_breakout_insert_own on public.meeting_breakout_rooms
  for insert to authenticated
  with check (owner_id = (select auth.uid()));

drop policy if exists meeting_breakout_update_own on public.meeting_breakout_rooms;
create policy meeting_breakout_update_own on public.meeting_breakout_rooms
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists meeting_breakout_delete_own on public.meeting_breakout_rooms;
create policy meeting_breakout_delete_own on public.meeting_breakout_rooms
  for delete to authenticated
  using (owner_id = (select auth.uid()));

grant select, insert, update, delete on table
  public.meeting_whiteboards,
  public.meeting_breakout_rooms
to authenticated;

-- 5. Security-definer helpers so invited participants can read room lock & whiteboard permissions safely
create or replace function public.get_room_collaboration_context(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room record;
  v_admission_status text;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select
    r.id,
    r.owner_id,
    r.meeting_id,
    r.is_locked,
    r.collaboration_settings
  into v_room
  from public.video_rooms r
  where r.id = p_room_id
  limit 1;

  if not found then
    return null;
  end if;

  select p.admission_status
  into v_admission_status
  from public.video_room_participants p
  where p.room_id = p_room_id and p.user_id = v_uid
  limit 1;

  if v_room.owner_id <> v_uid and v_admission_status is distinct from 'active' then
    return jsonb_build_object('error', 'forbidden');
  end if;

  return jsonb_build_object(
    'room_id', v_room.id,
    'owner_id', v_room.owner_id,
    'meeting_id', v_room.meeting_id,
    'is_host', (v_room.owner_id = v_uid),
    'is_locked', coalesce(v_room.is_locked, false),
    'collaboration_settings', coalesce(
      v_room.collaboration_settings,
      '{"whiteboard_permission":"all","annotation_permission":"presenter_and_host"}'::jsonb
    )
  );
end;
$$;

create or replace function public.check_video_room_lock(p_invite_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room record;
  v_admission_status text;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select r.id, r.owner_id, coalesce(r.is_locked, false) as is_locked
  into v_room
  from public.video_rooms r
  where r.invite_code = p_invite_code
  limit 1;

  if not found then
    return jsonb_build_object('found', false, 'locked_for_user', false);
  end if;

  if not v_room.is_locked or v_room.owner_id = v_uid then
    return jsonb_build_object('found', true, 'locked_for_user', false);
  end if;

  select p.admission_status
  into v_admission_status
  from public.video_room_participants p
  where p.room_id = v_room.id and p.user_id = v_uid
  limit 1;

  return jsonb_build_object(
    'found', true,
    'locked_for_user', (v_admission_status is distinct from 'active')
  );
end;
$$;

revoke all on function public.get_room_collaboration_context(uuid) from public;
grant execute on function public.get_room_collaboration_context(uuid) to authenticated;

revoke all on function public.check_video_room_lock(text) from public;
grant execute on function public.check_video_room_lock(text) to authenticated;
