# Talk2Track Core Workspace installation

This package adds real Projects, Meetings, Tasks and Calendar pages to your existing T2T Next.js app. It does not replace your dashboard, auth pages, `.env.local`, or existing Supabase client.

## A. Copy files
Extract the ZIP into `C:\Users\ganes\Desktop\T2T` and allow files to merge into the existing `frontend` folder.

## B. Apply the database SQL
Open the NEW `talk2track-new` Supabase project > SQL Editor. Open `supabase/core_workspace.sql` from this package, copy all its contents into a new query and click Run. It creates the core tables if missing and applies authenticated owner-only RLS policies. Do not disable RLS or create anon policies.

## C. Connect dashboard navigation
Open `frontend/src/app/page.tsx`.
Add this import:
```tsx
import { useRouter } from "next/navigation";
```
Inside `Home()`, after the existing useState declarations, add:
```tsx
const router = useRouter();
```
Find the sidebar navigation button handler:
```tsx
onClick={() => {
  setActiveNav(item.name);
  if (item.name !== "Overview") showNotice(`${item.name} workspace selected. This section will be developed next.`);
}}
```
Replace it with:
```tsx
onClick={() => {
  setActiveNav(item.name);
  const routes: Record<string, string> = {
    Meetings: "/meetings",
    Calendar: "/calendar",
    Projects: "/projects",
    Tasks: "/tasks",
  };
  if (routes[item.name]) router.push(routes[item.name]);
  else if (item.name !== "Overview") {
    showNotice(`${item.name} workspace selected. This section will be developed next.`);
  }
}}
```
Save the file. Your current dashboard design remains intact.

## D. Run
```powershell
cd C:\Users\ganes\Desktop\T2T\frontend
npm run dev
```
Sign in, then use the sidebar links.

## E. Minimal check
1. Create a project.
2. Create a meeting and link it to the project.
3. Open Calendar and select the meeting date.
4. Create a task and link it to the project.
5. Refresh; records should remain.
6. Sign out and sign in again; records should still be present.

If Supabase reports an error, keep RLS enabled and share the exact error text.

## Scope
This module provides CRUD for projects, meetings and tasks, plus a calendar view of saved meetings. Existing dashboard statistic cards and sample meeting lists are still sample data until separately wired to database queries. Live video/audio, meeting rooms, chat, recording, transcription, AI summaries, team invitations and cross-user collaboration are not included in this module; those require separate integrations and authorization design.
