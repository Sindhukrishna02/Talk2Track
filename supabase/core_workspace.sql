create table if not exists public.projects (
 id uuid primary key default gen_random_uuid(),
 owner_id uuid not null references auth.users(id) on delete cascade,
 name text not null, description text not null default '',
 status text not null default 'active' check (status in ('active','on_hold','completed')),
 created_at timestamptz not null default now()
);
create table if not exists public.meetings (
 id uuid primary key default gen_random_uuid(),
 owner_id uuid not null references auth.users(id) on delete cascade,
 project_id uuid references public.projects(id) on delete set null,
 title text not null, description text not null default '',
 scheduled_at timestamptz not null,
 duration_minutes integer not null default 30 check (duration_minutes > 0),
 status text not null default 'scheduled' check (status in ('scheduled','completed','cancelled')),
 meeting_link text, created_at timestamptz not null default now()
);
create table if not exists public.tasks (
 id uuid primary key default gen_random_uuid(),
 owner_id uuid not null references auth.users(id) on delete cascade,
 project_id uuid references public.projects(id) on delete set null,
 title text not null, description text not null default '',
 assigned_to text,
 priority text not null default 'medium' check (priority in ('low','medium','high','urgent')),
 status text not null default 'todo' check (status in ('todo','in_progress','completed')),
 due_date date, created_at timestamptz not null default now()
);
create index if not exists projects_owner_id_idx on public.projects(owner_id);
create index if not exists meetings_owner_id_idx on public.meetings(owner_id);
create index if not exists meetings_scheduled_at_idx on public.meetings(scheduled_at);
create index if not exists tasks_owner_id_idx on public.tasks(owner_id);
create index if not exists tasks_due_date_idx on public.tasks(due_date);

alter table public.projects enable row level security;
alter table public.meetings enable row level security;
alter table public.tasks enable row level security;

drop policy if exists workspace_projects_select_own on public.projects;
create policy workspace_projects_select_own on public.projects for select to authenticated using (owner_id = (select auth.uid()));
drop policy if exists workspace_projects_insert_own on public.projects;
create policy workspace_projects_insert_own on public.projects for insert to authenticated with check (owner_id = (select auth.uid()));
drop policy if exists workspace_projects_update_own on public.projects;
create policy workspace_projects_update_own on public.projects for update to authenticated using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
drop policy if exists workspace_projects_delete_own on public.projects;
create policy workspace_projects_delete_own on public.projects for delete to authenticated using (owner_id = (select auth.uid()));

drop policy if exists workspace_meetings_select_own on public.meetings;
create policy workspace_meetings_select_own on public.meetings for select to authenticated using (owner_id = (select auth.uid()));
drop policy if exists workspace_meetings_insert_own on public.meetings;
create policy workspace_meetings_insert_own on public.meetings for insert to authenticated with check (owner_id = (select auth.uid()));
drop policy if exists workspace_meetings_update_own on public.meetings;
create policy workspace_meetings_update_own on public.meetings for update to authenticated using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
drop policy if exists workspace_meetings_delete_own on public.meetings;
create policy workspace_meetings_delete_own on public.meetings for delete to authenticated using (owner_id = (select auth.uid()));

drop policy if exists workspace_tasks_select_own on public.tasks;
create policy workspace_tasks_select_own on public.tasks for select to authenticated using (owner_id = (select auth.uid()));
drop policy if exists workspace_tasks_insert_own on public.tasks;
create policy workspace_tasks_insert_own on public.tasks for insert to authenticated with check (owner_id = (select auth.uid()));
drop policy if exists workspace_tasks_update_own on public.tasks;
create policy workspace_tasks_update_own on public.tasks for update to authenticated using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
drop policy if exists workspace_tasks_delete_own on public.tasks;
create policy workspace_tasks_delete_own on public.tasks for delete to authenticated using (owner_id = (select auth.uid()));
