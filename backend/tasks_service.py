from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastapi import HTTPException
from postgrest.exceptions import APIError as PostgrestAPIError

from notifications_service import dispatch_notification
from video_rooms_service import classify_postgrest_error


def record_task_activity(
    *,
    db: Any,
    task_id: str,
    actor_id: str,
    actor_name: str,
    action: str,
    details: dict[str, Any] | None = None,
) -> None:
    try:
        db.table("task_activity").insert(
            {
                "task_id": task_id,
                "actor_id": actor_id,
                "actor_name": actor_name[:120] or "User",
                "action": action,
                "details": details or {},
            }
        ).execute()
    except PostgrestAPIError:
        # Additive table may not be applied yet; do not block core task updates.
        pass


async def handle_task_event_notifications(
    *,
    db: Any,
    user_id: str,
    user_email: str | None,
    actor_name: str,
    task: dict[str, Any],
    previous_task: dict[str, Any] | None,
) -> None:
    """Emit persistent task notifications + activity trail on create/update events."""
    task_id = str(task["id"])
    title = str(task.get("title") or "Task")
    new_status = str(task.get("status") or "todo")
    new_due = task.get("due_date")
    new_assignee = task.get("assignee_name") or task.get("assigned_to")

    if previous_task is None:
        record_task_activity(
            db=db,
            task_id=task_id,
            actor_id=user_id,
            actor_name=actor_name,
            action="created",
            details={"priority": task.get("priority"), "due_date": new_due},
        )
        if new_assignee:
            await dispatch_notification(
                db=db,
                user_id=user_id,
                user_email=user_email,
                event_type="task_assigned",
                title=f"Task assigned: {title}",
                message=f'"{title}" was assigned to {new_assignee}.',
                task_id=task_id,
            )
        return

    old_status = str(previous_task.get("status") or "todo")
    old_due = previous_task.get("due_date")
    old_assignee = previous_task.get("assignee_name") or previous_task.get("assigned_to")

    if new_assignee != old_assignee and new_assignee:
        record_task_activity(
            db=db,
            task_id=task_id,
            actor_id=user_id,
            actor_name=actor_name,
            action="reassigned",
            details={"from": old_assignee, "to": new_assignee},
        )
        await dispatch_notification(
            db=db,
            user_id=user_id,
            user_email=user_email,
            event_type="task_reassigned",
            title=f"Task reassigned: {title}",
            message=f'"{title}" was reassigned to {new_assignee}.',
            task_id=task_id,
        )

    if new_due != old_due:
        record_task_activity(
            db=db,
            task_id=task_id,
            actor_id=user_id,
            actor_name=actor_name,
            action="deadline_changed",
            details={"from": old_due, "to": new_due},
        )
        await dispatch_notification(
            db=db,
            user_id=user_id,
            user_email=user_email,
            event_type="deadline_changed",
            title=f"Deadline updated: {title}",
            message=f'Due date for "{title}" changed from {old_due or "none"} to {new_due or "none"}.',
            task_id=task_id,
        )

    if new_status != old_status:
        record_task_activity(
            db=db,
            task_id=task_id,
            actor_id=user_id,
            actor_name=actor_name,
            action="status_changed",
            details={"from": old_status, "to": new_status},
        )
        if new_status == "completed":
            try:
                db.table("tasks").update(
                    {"completed_at": datetime.now(timezone.utc).isoformat()}
                ).eq("id", task_id).eq("owner_id", user_id).execute()
            except PostgrestAPIError:
                pass
            await dispatch_notification(
                db=db,
                user_id=user_id,
                user_email=user_email,
                event_type="task_completed",
                title=f"Task completed: {title}",
                message=f'"{title}" was marked completed by {actor_name}.',
                task_id=task_id,
            )


def list_task_comments_and_activity(
    *,
    db: Any,
    task_id: str,
) -> dict[str, Any]:
    comments: list[dict[str, Any]] = []
    activity: list[dict[str, Any]] = []
    migration_needed = False

    try:
        c_res = (
            db.table("task_comments")
            .select("*")
            .eq("task_id", task_id)
            .order("created_at", desc=False)
            .execute()
        )
        comments = c_res.data or []
    except PostgrestAPIError as exc:
        if str(getattr(exc, "code", "")).upper() in ("42P01", "PGRST205"):
            migration_needed = True
        else:
            raise classify_postgrest_error(exc, "task_comments") from exc

    try:
        a_res = (
            db.table("task_activity")
            .select("*")
            .eq("task_id", task_id)
            .order("created_at", desc=True)
            .limit(40)
            .execute()
        )
        activity = a_res.data or []
    except PostgrestAPIError as exc:
        if str(getattr(exc, "code", "")).upper() in ("42P01", "PGRST205"):
            migration_needed = True
        else:
            raise classify_postgrest_error(exc, "task_activity") from exc

    return {
        "comments": comments,
        "activity": activity,
        "migration_needed": migration_needed,
    }


def add_task_comment(
    *,
    db: Any,
    task_id: str,
    user_id: str,
    author_name: str,
    content: str,
) -> dict[str, Any]:
    cleaned = content.strip()
    if not cleaned:
        raise HTTPException(status_code=422, detail="Comment cannot be empty.")

    try:
        res = (
            db.table("task_comments")
            .insert(
                {
                    "task_id": task_id,
                    "author_id": user_id,
                    "author_name": author_name[:120] or "User",
                    "content": cleaned,
                }
            )
            .select("*")
            .single()
            .execute()
        )
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "task_comments") from exc

    record_task_activity(
        db=db,
        task_id=task_id,
        actor_id=user_id,
        actor_name=author_name,
        action="commented",
        details={"excerpt": cleaned[:120]},
    )
    return res.data
