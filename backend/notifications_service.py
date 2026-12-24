from __future__ import annotations

import asyncio
import logging
import os
from datetime import date, datetime, timedelta, timezone, tzinfo
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from postgrest.exceptions import APIError as PostgrestAPIError

from database import build_supabase_client_options

logger = logging.getLogger("talk2track.notifications")


def _env(name: str) -> str:
    return (os.getenv(name) or "").strip()


def get_notification_capabilities() -> dict[str, Any]:
    resend_key = _env("RESEND_API_KEY")
    resend_from = _env("RESEND_FROM_EMAIL")
    service_role = _env("SUPABASE_SERVICE_ROLE_KEY")
    return {
        "email_configured": bool(resend_key and resend_from),
        "email_provider": "resend" if (resend_key and resend_from) else None,
        "scheduler_background_enabled": bool(service_role),
        "missing_env": [
            *([] if (resend_key and resend_from) else ["RESEND_API_KEY", "RESEND_FROM_EMAIL"]),
            *([] if service_role else ["SUPABASE_SERVICE_ROLE_KEY (for unattended background scheduler)"]),
        ],
    }


def _safe_zoneinfo(tz_name: str | None) -> tzinfo:
    candidate = (tz_name or "UTC").strip() or "UTC"
    try:
        return ZoneInfo(candidate)
    except ZoneInfoNotFoundError:
        return timezone.utc


async def send_resend_email(
    *,
    to_email: str,
    subject: str,
    text_body: str,
) -> bool:
    """Send an email via Resend REST API when configured. Never fakes delivery."""
    api_key = _env("RESEND_API_KEY")
    from_email = _env("RESEND_FROM_EMAIL")
    if not api_key or not from_email or not to_email:
        return False

    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(
                "https://api.resend.com/emails",
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                },
                json={
                    "from": from_email,
                    "to": [to_email],
                    "subject": subject,
                    "text": text_body,
                },
            )
        if resp.status_code >= 400:
            logger.warning("Resend email returned HTTP %s", resp.status_code)
            return False
        return True
    except httpx.HTTPError:
        logger.warning("Network error sending email via Resend")
        return False


def get_user_preferences(db: Any, user_id: str) -> dict[str, Any]:
    defaults = {
        "user_id": user_id,
        "in_app_enabled": True,
        "email_enabled": True,
        "reminder_hours_before": 24,
        "overdue_alerts_enabled": True,
        "timezone": "UTC",
    }
    try:
        res = (
            db.table("notification_preferences")
            .select("*")
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
        if res.data:
            return {**defaults, **res.data[0]}
    except PostgrestAPIError:
        pass
    return defaults


async def dispatch_notification(
    *,
    db: Any,
    user_id: str,
    user_email: str | None,
    event_type: str,
    title: str,
    message: str,
    task_id: str | None = None,
    meeting_id: str | None = None,
    dedupe_key: str | None = None,
) -> dict[str, Any] | None:
    """Create a persistent notification (respecting dedupe_key and preferences) and send email if enabled."""
    prefs = get_user_preferences(db, user_id)
    if not prefs.get("in_app_enabled", True) and not prefs.get("email_enabled", True):
        return None

    if dedupe_key:
        try:
            existing = (
                db.table("notifications")
                .select("id")
                .eq("user_id", user_id)
                .eq("dedupe_key", dedupe_key)
                .limit(1)
                .execute()
            )
            if existing.data:
                return None
        except PostgrestAPIError:
            return None

    email_sent = False
    if prefs.get("email_enabled", True) and user_email:
        email_sent = await send_resend_email(
            to_email=user_email,
            subject=f"[Talk2Track] {title}",
            text_body=f"{title}\n\n{message}\n\nSign in to Talk2Track to view details.",
        )

    channel = (
        "both"
        if (prefs.get("in_app_enabled", True) and email_sent)
        else "email"
        if email_sent
        else "in_app"
    )

    try:
        ins = (
            db.table("notifications")
            .insert(
                {
                    "user_id": user_id,
                    "task_id": task_id,
                    "meeting_id": meeting_id,
                    "event_type": event_type,
                    "title": title[:200],
                    "message": message[:1000],
                    "channel": channel,
                    "email_sent": email_sent,
                    "is_read": False,
                    "dedupe_key": dedupe_key,
                }
            )
            .select("*")
            .single()
            .execute()
        )
        return ins.data
    except PostgrestAPIError as exc:
        code = str(getattr(exc, "code", "") or "").upper()
        if code == "23505":
            return None
        logger.warning("Failed to persist notification (%s)", code)
        return None


async def scan_user_due_reminders(
    *,
    db: Any,
    user_id: str,
    user_email: str | None,
) -> dict[str, int]:
    """Scan pending tasks and upcoming meetings for one user and emit deduped reminders."""
    prefs = get_user_preferences(db, user_id)
    tz = _safe_zoneinfo(prefs.get("timezone"))
    now_local = datetime.now(tz)
    today_local = now_local.date()
    lead_hours = int(prefs.get("reminder_hours_before") or 24)
    horizon_date = (now_local + timedelta(hours=lead_hours)).date()

    created_count = 0
    overdue_count = 0
    approaching_count = 0
    meeting_count = 0

    tasks_by_id: dict[str, dict[str, Any]] = {}
    for filter_col in ("owner_id", "assigned_to"):
        try:
            tasks_res = (
                db.table("tasks")
                .select("id,owner_id,assigned_to,assignee_name,title,due_date,status,priority")
                .eq(filter_col, user_id)
                .neq("status", "completed")
                .execute()
            )
            for row in tasks_res.data or []:
                tid = str(row.get("id") or "")
                if tid and tid not in tasks_by_id:
                    tasks_by_id[tid] = row
        except PostgrestAPIError:
            continue
    tasks = list(tasks_by_id.values())

    for task in tasks:
        raw_due = (task.get("due_date") or "").strip()
        if not raw_due:
            continue
        try:
            due = date.fromisoformat(raw_due[:10])
        except ValueError:
            continue

        assigned_uid = str(task.get("assigned_to") or "").strip()
        owner_uid = str(task.get("owner_id") or "").strip()
        is_delegated_to_other = bool(
            assigned_uid and owner_uid == str(user_id) and assigned_uid != str(user_id)
        )
        assignee_label = str(task.get("assignee_name") or "").strip() or "assigned member"

        if due < today_local and prefs.get("overdue_alerts_enabled", True):
            days_late = (today_local - due).days
            if is_delegated_to_other:
                title = f"Overdue team task: {task['title']}"
                message = (
                    f'Task "{task["title"]}" assigned to {assignee_label} was due on '
                    f"{due.isoformat()} ({days_late} day(s) overdue)."
                )
                dedupe = f"host-overdue:{task['id']}:{today_local.isoformat()}"
            else:
                title = f"Overdue task: {task['title']}"
                message = f'Task "{task["title"]}" was due on {due.isoformat()} ({days_late} day(s) overdue).'
                dedupe = f"overdue:{task['id']}:{today_local.isoformat()}"

            res = await dispatch_notification(
                db=db,
                user_id=user_id,
                user_email=user_email,
                event_type="task_overdue",
                title=title,
                message=message,
                task_id=task["id"],
                dedupe_key=dedupe,
            )
            if res:
                created_count += 1
                overdue_count += 1
        elif not is_delegated_to_other and today_local <= due <= horizon_date:
            res = await dispatch_notification(
                db=db,
                user_id=user_id,
                user_email=user_email,
                event_type="deadline_approaching",
                title=f"Upcoming deadline: {task['title']}",
                message=f'Task "{task["title"]}" is due on {due.isoformat()} (within your {lead_hours}h reminder window).',
                task_id=task["id"],
                dedupe_key=f"approaching:{task['id']}:{due.isoformat()}",
            )
            if res:
                created_count += 1
                approaching_count += 1

    # Upcoming meetings within next 60 minutes
    now_utc = datetime.now(timezone.utc)
    hour_ahead = now_utc + timedelta(minutes=60)
    try:
        m_res = (
            db.table("meetings")
            .select("id,title,scheduled_at,status")
            .eq("owner_id", user_id)
            .eq("status", "scheduled")
            .gte("scheduled_at", now_utc.isoformat())
            .lte("scheduled_at", hour_ahead.isoformat())
            .execute()
        )
        meetings = m_res.data or []
    except PostgrestAPIError:
        meetings = []

    for m in meetings:
        res = await dispatch_notification(
            db=db,
            user_id=user_id,
            user_email=user_email,
            event_type="meeting_reminder",
            title=f"Meeting starting soon: {m['title']}",
            message=f'Your scheduled meeting "{m["title"]}" starts within 60 minutes.',
            meeting_id=m["id"],
            dedupe_key=f"meeting:{m['id']}:{today_local.isoformat()}",
        )
        if res:
            created_count += 1
            meeting_count += 1

    return {
        "created": created_count,
        "overdue": overdue_count,
        "approaching": approaching_count,
        "meetings": meeting_count,
    }


async def run_background_reminder_sweep() -> int:
    """Unattended background sweep using SUPABASE_SERVICE_ROLE_KEY when configured."""
    from database import create_service_supabase_client

    admin_db, admin_http = create_service_supabase_client()
    if admin_db is None:
        return 0

    try:
        try:
            users_res = (
                admin_db.table("tasks")
                .select("owner_id,assigned_to")
                .neq("status", "completed")
                .execute()
            )
            user_ids: set[str] = set()
            for r in users_res.data or []:
                if r.get("owner_id"):
                    user_ids.add(str(r["owner_id"]))
                if r.get("assigned_to"):
                    user_ids.add(str(r["assigned_to"]))

            try:
                meetings_res = (
                    admin_db.table("meetings")
                    .select("owner_id")
                    .eq("status", "scheduled")
                    .execute()
                )
                for m in meetings_res.data or []:
                    if m.get("owner_id"):
                        user_ids.add(str(m["owner_id"]))
            except Exception:
                pass

            sorted_user_ids = sorted(user_ids)
        except Exception:
            logger.warning("Background reminder sweep skipped (tables or service client unavailable)")
            return 0

        total = 0
        for uid in sorted_user_ids:
            email = None
            try:
                u = admin_db.auth.admin.get_user_by_id(uid)
                email = getattr(getattr(u, "user", None), "email", None)
            except Exception:
                email = None
            stats = await scan_user_due_reminders(db=admin_db, user_id=uid, user_email=email)
            total += stats["created"]
        return total
    finally:
        if admin_http is not None:
            admin_http.close()


async def reminder_scheduler_loop(stop_event: asyncio.Event) -> None:
    """Periodic 15-minute background reminder scheduler."""
    while not stop_event.is_set():
        try:
            await run_background_reminder_sweep()
        except Exception:
            logger.exception("Error inside reminder_scheduler_loop")
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=900.0)
        except asyncio.TimeoutError:
            continue
