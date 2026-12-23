-- Talk2Track Video Conferencing RLS Policies & Safe Invite/Host RPCs
-- Preserves all existing tables, rows, and owner-only policies on meetings/projects/tasks.
-- Apply in Supabase Dashboard > SQL Editor so invited authenticated users can join rooms
-- and hosts can manage waiting-room participants securely without exposing service-role keys.

-- Ensure authenticated role has required table privileges (RLS policies still enforce access)
grant select, insert, update, delete on table
  public.video_rooms,
  public.video_room_participants
to authenticated;

alter table public.video_rooms enable row level security;
alter table public.video_room_participants enable row level security;

-- video_rooms policies (owner has full CRUD; invited lookup uses SECURITY DEFINER RPC below)
drop policy if exists video_rooms_select_own on public.video_rooms;
create policy video_rooms_select_own on public.video_rooms
  for select to authenticated
  using (owner_id = (select auth.uid()));

drop policy if exists video_rooms_insert_own on public.video_rooms;
create policy video_rooms_insert_own on public.video_rooms
  for insert to authenticated
  with check (owner_id = (select auth.uid()));

drop policy if exists video_rooms_update_own on public.video_rooms;
create policy video_rooms_update_own on public.video_rooms
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists video_rooms_delete_own on public.video_rooms;
create policy video_rooms_delete_own on public.video_rooms
  for delete to authenticated
  using (owner_id = (select auth.uid()));

-- video_room_participants policies
drop policy if exists video_participants_select_own_or_host on public.video_room_participants;
create policy video_participants_select_own_or_host on public.video_room_participants
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or exists (
      select 1 from public.video_rooms r
      where r.id = room_id and r.owner_id = (select auth.uid())
    )
  );

drop policy if exists video_participants_insert_own on public.video_room_participants;
create policy video_participants_insert_own on public.video_room_participants
  for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists video_participants_update_host on public.video_room_participants;
create policy video_participants_update_host on public.video_room_participants
  for update to authenticated
  using (
    exists (
      select 1 from public.video_rooms r
      where r.id = room_id and r.owner_id = (select auth.uid())
    )
  )
  with check (
    exists (
      select 1 from public.video_rooms r
      where r.id = room_id and r.owner_id = (select auth.uid())
    )
  );

drop policy if exists video_participants_delete_own_or_host on public.video_room_participants;
create policy video_participants_delete_own_or_host on public.video_room_participants
  for delete to authenticated
  using (
    user_id = (select auth.uid())
    or exists (
      select 1 from public.video_rooms r
      where r.id = room_id and r.owner_id = (select auth.uid())
    )
  );

-- 1. Safe invitation lookup for authenticated users (never exposes other meetings)
create or replace function public.lookup_video_room_invite(p_invite_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room record;
  v_participant record;
  v_host_name text;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select
    r.id as room_id,
    r.meeting_id,
    r.owner_id,
    r.room_name,
    r.invite_code,
    r.status as room_status,
    r.waiting_room_enabled,
    r.participant_chat_enabled,
    m.title as meeting_title,
    m.description as meeting_description,
    m.scheduled_at,
    m.status as meeting_status
  into v_room
  from public.video_rooms r
  join public.meetings m on m.id = r.meeting_id
  where r.invite_code = p_invite_code
  limit 1;

  if not found then
    return null;
  end if;

  select p.id, p.display_name, p.role, p.admission_status
  into v_participant
  from public.video_room_participants p
  where p.room_id = v_room.room_id and p.user_id = v_uid
  limit 1;

  select p.display_name
  into v_host_name
  from public.video_room_participants p
  where p.room_id = v_room.room_id and p.role = 'host'
  limit 1;

  return jsonb_build_object(
    'room_id', v_room.room_id,
    'meeting_id', v_room.meeting_id,
    'owner_id', v_room.owner_id,
    'room_name', v_room.room_name,
    'invite_code', v_room.invite_code,
    'room_status', v_room.room_status,
    'waiting_room_enabled', v_room.waiting_room_enabled,
    'participant_chat_enabled', v_room.participant_chat_enabled,
    'meeting_title', v_room.meeting_title,
    'meeting_description', coalesce(v_room.meeting_description, ''),
    'scheduled_at', v_room.scheduled_at,
    'meeting_status', v_room.meeting_status,
    'host_display_name', coalesce(v_host_name, 'Host'),
    'is_host', (v_room.owner_id = v_uid),
    'participant_id', v_participant.id,
    'participant_role', v_participant.role,
    'admission_status', v_participant.admission_status,
    'participant_display_name', v_participant.display_name
  );
end;
$$;

-- 2. Join or request admission into a room by invite code
create or replace function public.join_video_room_by_invite(
  p_invite_code text,
  p_display_name text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room record;
  v_existing record;
  v_clean_name text := nullif(trim(coalesce(p_display_name, '')), '');
  v_role text;
  v_status text;
  v_participant_id uuid;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select
    r.id as room_id,
    r.meeting_id,
    r.owner_id,
    r.room_name,
    r.status as room_status,
    r.waiting_room_enabled,
    r.participant_chat_enabled,
    m.title as meeting_title,
    m.status as meeting_status
  into v_room
  from public.video_rooms r
  join public.meetings m on m.id = r.meeting_id
  where r.invite_code = p_invite_code
  limit 1;

  if not found then
    return jsonb_build_object('error', 'not_found');
  end if;

  if v_room.room_status in ('ended', 'cancelled')
     or v_room.meeting_status in ('cancelled', 'completed') then
    return jsonb_build_object(
      'error', 'ended',
      'room_status', v_room.room_status,
      'meeting_status', v_room.meeting_status
    );
  end if;

  select p.id, p.role, p.admission_status, p.display_name
  into v_existing
  from public.video_room_participants p
  where p.room_id = v_room.room_id and p.user_id = v_uid
  limit 1;

  if v_room.owner_id = v_uid then
    v_role := 'host';
    v_status := 'active';
  elsif found then
    v_role := 'participant';
    if v_existing.admission_status in ('rejected', 'removed') then
      return jsonb_build_object(
        'error', v_existing.admission_status,
        'room_id', v_room.room_id,
        'admission_status', v_existing.admission_status
      );
    end if;
    v_status := v_existing.admission_status;
  else
    v_role := 'participant';
    v_status := case when v_room.waiting_room_enabled then 'waiting' else 'active' end;
  end if;

  if found then
    update public.video_room_participants
    set
      display_name = coalesce(v_clean_name, display_name),
      role = v_role,
      admission_status = v_status
    where id = v_existing.id
    returning id into v_participant_id;
  else
    insert into public.video_room_participants (
      room_id,
      user_id,
      participant_identity,
      display_name,
      role,
      admission_status
    )
    values (
      v_room.room_id,
      v_uid,
      v_uid::text,
      coalesce(v_clean_name, 'Participant'),
      v_role,
      v_status
    )
    returning id into v_participant_id;
  end if;

  return jsonb_build_object(
    'room_id', v_room.room_id,
    'meeting_id', v_room.meeting_id,
    'room_name', v_room.room_name,
    'meeting_title', v_room.meeting_title,
    'room_status', v_room.room_status,
    'waiting_room_enabled', v_room.waiting_room_enabled,
    'participant_chat_enabled', v_room.participant_chat_enabled,
    'participant_id', v_participant_id,
    'participant_identity', v_uid::text,
    'display_name', coalesce(v_clean_name, v_existing.display_name, 'Participant'),
    'role', v_role,
    'admission_status', v_status
  );
end;
$$;

-- 3. Participant/host status check for room polling
create or replace function public.get_video_room_status_for_user(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room record;
  v_part record;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select
    r.id as room_id,
    r.meeting_id,
    r.owner_id,
    r.room_name,
    r.status as room_status,
    r.waiting_room_enabled,
    r.participant_chat_enabled,
    m.status as meeting_status,
    m.title as meeting_title
  into v_room
  from public.video_rooms r
  join public.meetings m on m.id = r.meeting_id
  where r.id = p_room_id
  limit 1;

  if not found then
    return null;
  end if;

  select p.id, p.display_name, p.role, p.admission_status, p.participant_identity
  into v_part
  from public.video_room_participants p
  where p.room_id = p_room_id and p.user_id = v_uid
  limit 1;

  if not found and v_room.owner_id <> v_uid then
    return jsonb_build_object('error', 'forbidden');
  end if;

  return jsonb_build_object(
    'room_id', v_room.room_id,
    'meeting_id', v_room.meeting_id,
    'room_name', v_room.room_name,
    'meeting_title', v_room.meeting_title,
    'room_status', v_room.room_status,
    'meeting_status', v_room.meeting_status,
    'waiting_room_enabled', v_room.waiting_room_enabled,
    'participant_chat_enabled', v_room.participant_chat_enabled,
    'is_host', (v_room.owner_id = v_uid),
    'role', case when v_room.owner_id = v_uid then 'host' else coalesce(v_part.role, 'participant') end,
    'admission_status', case when v_room.owner_id = v_uid then 'active' else v_part.admission_status end,
    'display_name', coalesce(v_part.display_name, 'Participant'),
    'participant_identity', coalesce(v_part.participant_identity, v_uid::text)
  );
end;
$$;

revoke all on function public.lookup_video_room_invite(text) from public;
grant execute on function public.lookup_video_room_invite(text) to authenticated;

revoke all on function public.join_video_room_by_invite(text, text) from public;
grant execute on function public.join_video_room_by_invite(text, text) to authenticated;

revoke all on function public.get_video_room_status_for_user(uuid) from public;
grant execute on function public.get_video_room_status_for_user(uuid) to authenticated;
