-- Talk2Track Multi-User Task Assignment & Member Visibility (Additive Migration)
-- Preserves all existing tables, rows, and host/owner permissions.
-- Apply in Supabase Dashboard > SQL Editor so assigned team members can view
-- tasks assigned to them (`assigned_to = auth.uid()`) and update their status.

-- 1. Index tasks.assigned_to for fast per-member lookups and reminder scans
create index if not exists tasks_assigned_to_idx on public.tasks(assigned_to);

-- 2. Allow both task owner (host) and assigned participant to view tasks
drop policy if exists workspace_tasks_select_own on public.tasks;
create policy workspace_tasks_select_own on public.tasks
  for select to authenticated
  using (
    owner_id = (select auth.uid())
    or assigned_to = (select auth.uid())
  );

-- 3. Allow task owner full updates, and assigned participant status updates
drop policy if exists workspace_tasks_update_own on public.tasks;
create policy workspace_tasks_update_own on public.tasks
  for update to authenticated
  using (
    owner_id = (select auth.uid())
    or assigned_to = (select auth.uid())
  )
  with check (
    owner_id = (select auth.uid())
    or assigned_to = (select auth.uid())
  );

-- 4. Guard against an assignee altering host-owned metadata (title, assignee, due_date, etc.)
create or replace function public.enforce_task_assignee_update_scope()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  -- Allow service_role / SQL editor / task owner unrestricted updates
  if v_uid is null or old.owner_id = v_uid then
    return new;
  end if;

  if old.assigned_to = v_uid then
    if new.id is distinct from old.id
       or new.owner_id is distinct from old.owner_id
       or new.project_id is distinct from old.project_id
       or new.source_meeting_id is distinct from old.source_meeting_id
       or new.title is distinct from old.title
       or new.description is distinct from old.description
       or new.assigned_to is distinct from old.assigned_to
       or new.assignee_name is distinct from old.assignee_name
       or new.priority is distinct from old.priority
       or new.due_date is distinct from old.due_date
       or new.created_at is distinct from old.created_at then
      raise exception 'Assigned members may only update task status and completion timestamp.';
    end if;
    return new;
  end if;

  raise exception 'Not authorized to update this task.';
end;
$$;

drop trigger if exists trg_enforce_task_assignee_update_scope on public.tasks;
create trigger trg_enforce_task_assignee_update_scope
  before update on public.tasks
  for each row
  execute function public.enforce_task_assignee_update_scope();
