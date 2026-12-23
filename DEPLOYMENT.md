# Talk2Track Production Deployment Guide

This guide covers deploying Talk2Track using:
- **Database & Auth**: Supabase
- **Video Conferencing & Cloud Recording (Egress)**: LiveKit Cloud + Supabase Storage S3 (or AWS S3 / R2 / GCP / Azure)
- **AI Intelligence & Audio Transcription**: Google Gemini
- **Email Notifications**: Resend
- **Backend API**: Render (FastAPI + background reminder scheduler)
- **Frontend Web App**: Vercel (Next.js 16)

---

## 1. Supabase Setup & SQL Migrations

Execute the following SQL files in **Supabase Dashboard -> SQL Editor** in this exact order:

1. `supabase/core_workspace.sql` (base `profiles`, `projects`, `meetings`, `tasks` tables + RLS)
2. `supabase/ai_meeting_intelligence.sql` (`meeting_transcripts`, `meeting_insights`, `meeting_action_items` + RLS)
3. `supabase/voice_recordings_storage.sql` (private `meeting-recordings` bucket + `meeting_recordings` table + storage owner RLS)
4. `supabase/video_conferencing.sql` (`video_rooms`, `video_room_participants`, invite RPCs + RLS)
5. `supabase/enterprise_platform.sql` (`meeting_egresses`, `task_comments`, `task_activity`, `notifications`, `notification_preferences`, `audit_logs`, plus additive columns on `tasks` and `meeting_insights`)

Verify in **Supabase Dashboard -> Authentication -> URL Configuration**:
- Set **Site URL** to `https://your-app.vercel.app`
- Add **Redirect URLs**: `https://your-app.vercel.app/auth/callback` and `https://your-app.vercel.app/reset-password`

---

## 2. Backend Deployment on Render

1. Connect the repository to Render using `backend/render.yaml` (Root Directory: `backend`, Health Check: `/api/health`).
2. Configure environment variables matching `backend/.env.example`:
   - `SUPABASE_URL`, `SUPABASE_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY` (required for LiveKit webhook updates and background deadline reminder emails across all users)
   - `GEMINI_API_KEY`, `GEMINI_MODEL`
   - `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`
   - `FRONTEND_URL=https://your-app.vercel.app`
   - `ALLOWED_ORIGINS=https://your-app.vercel.app`
   - Optional Egress Object Storage (`EGRESS_STORAGE_PROVIDER`, `EGRESS_S3_*` or GCP/Azure vars)
   - Optional Email Alerts (`RESEND_API_KEY`, `RESEND_FROM_EMAIL`)
   - `ENABLE_REMINDER_SCHEDULER=true`
3. Verify health endpoint after deployment: `GET https://your-backend.onrender.com/api/health` and `GET https://your-backend.onrender.com/api/system/capabilities`.

---

## 3. LiveKit Webhook & Supabase Storage S3 Egress

1. In **Supabase Dashboard -> Storage**, create a **separate private bucket** named `video-recordings` (**Public bucket = OFF**, allowing `video/mp4`) for LiveKit Egress MP4 recordings, keeping `meeting-recordings` strictly for 50 MB audio uploads.
2. In **Supabase Dashboard -> Storage -> Settings -> S3 Access Keys**, generate an S3 Access Key ID and Secret Access Key.
3. Configure these backend environment variables in `backend/.env` (locally) and Render Dashboard (production):
   - `EGRESS_STORAGE_PROVIDER=s3`
   - `EGRESS_S3_BUCKET=video-recordings`
   - `EGRESS_S3_REGION=ap-southeast-2`
   - `EGRESS_S3_ENDPOINT=https://YOUR_PROJECT_REF.storage.supabase.co/storage/v1/s3`
   - `EGRESS_S3_ACCESS_KEY=<YOUR_SUPABASE_S3_ACCESS_KEY_ID>`
   - `EGRESS_S3_SECRET=<YOUR_SUPABASE_S3_SECRET_ACCESS_KEY>`
   - `EGRESS_S3_FORCE_PATH_STYLE=true`
4. In **LiveKit Cloud -> Settings -> Webhooks**, add:
   - Webhook URL: `https://your-backend.onrender.com/api/livekit/webhook`
   - LiveKit signs webhooks using your `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET`, which the backend verifies via `WebhookReceiver` before updating `meeting_egresses`.

---

## 4. Frontend Deployment on Vercel

1. Import the project in Vercel with Root Directory set to `frontend`.
2. Add environment variables from `frontend/.env.example`:
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   - `NEXT_PUBLIC_API_URL=https://your-backend.onrender.com`
   - `NEXT_PUBLIC_SITE_URL=https://your-app.vercel.app`
3. `frontend/vercel.json` is configured with `buildCommand: npx next build --webpack`.

---

## 5. Security Checklist

- Keep `LIVEKIT_API_SECRET`, `GEMINI_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `RESEND_API_KEY`, and `EGRESS_S3_SECRET` strictly in backend env vars (never `NEXT_PUBLIC_*`).
- Never commit `.env` or `.env.local` files.
- Keep Supabase RLS enabled across every table and keep `meeting-recordings` + Egress S3 buckets private (access only through authenticated endpoints and short-lived signed URLs).
