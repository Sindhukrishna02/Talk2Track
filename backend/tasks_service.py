from __future__ import annotations

from datetime import datetime, timezone
import logging
import re
from typing import Any

from fastapi import HTTPException
from postgrest.exceptions import APIError as PostgrestAPIError

from database import create_service_supabase_client
from notifications_service import dispatch_notification
from video_rooms_service import classify_postgrest_error

logger = logging.getLogger("talk2track.tasks")

_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)


def _clean_uuid(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    return cleaned if _UUID_RE.match(cleaned) else None


_VALID_TASK_PRIORITIES = {"low", "medium", "high", "urgent"}
_VALID_TASK_STATUSES = {"todo", "in_progress", "completed", "blocked"}


def _mask_email_hint(email: str | None) -> str | None:
    if not email or "@" not in email:
        return None
    local, domain = email.strip().split("@", 1)
    if not local or not domain:
        return None
    if len(local) <= 2:
        masked_local = f"{local[0]}***"
    elif len(local) <= 4:
        masked_local = f"{local[:2]}***"
    else:
        masked_local = f"{local[:2]}***{local[-1]}"
    return f"{masked_local}@{domain}"


def _lookup_user_profile_info(admin_db: Any, target_user_id: str) -> tuple[str | None, str | None]:
    if admin_db is None:
        return None, None
    try:
        u = admin_db.auth.admin.get_user_by_id(target_user_id)
        user_obj = getattr(u, "user", None)
        email = getattr(user_obj, "email", None)
        meta = getattr(user_obj, "user_metadata", None) or {}
        full_name = meta.get("full_name") or meta.get("name")
        return (str(full_name).strip() if full_name else None), (
            str(email).strip() if email else None
        )
    except Exception:
        return None, None


def _lookup_user_email(admin_db: Any, target_user_id: str) -> str | None:
    _, email = _lookup_user_profile_info(admin_db, target_user_id)
    return email


def _resolve_display_name(
    *,
    full_name: str | None = None,
    email: str | None = None,
    fallback: str = "Team Member",
) -> str:
    if full_name and full_name.strip():
        return full_name.strip()[:120]
    if email and "@" in email:
        prefix = email.split("@", 1)[0].strip()
        if prefix:
            return prefix[:120]
    return fallback


def _safe_diag_str(value: Any, max_len: int = 160) -> str | None:
    if value is None:
        return None
    cleaned = " ".join(str(value).split())
    if not cleaned:
        return None
    cleaned = re.sub(r"eyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}(?:\.[A-Za-z0-9_-]+)?", "[REDACTED_JWT]", cleaned)
    cleaned = re.sub(r"sb_(?:secret|publishable)_[A-Za-z0-9_-]+", "[REDACTED_KEY]", cleaned)
    return cleaned[:max_len]


def _raise_tasks_postgrest_error(
    exc: PostgrestAPIError,
    *,
    operation: str,
    user_id: str,
    task_id: str | None = None,
    client_mode: str = "user_jwt",
) -> HTTPException:
    code = str(getattr(exc, "code", "") or "").upper() or "unknown"
    msg = _safe_diag_str(getattr(exc, "message", None))
    hint = _safe_diag_str(getattr(exc, "hint", None))
    logger.warning(
        "Tasks DB error: op=%s client=%s user=%s task=%s code=%s message=%r hint=%r",
        operation,
        client_mode,
        user_id,
        task_id,
        code,
        msg,
        hint,
    )
    return classify_postgrest_error(exc, "tasks")


def resolve_accessible_task(
    *,
    db: Any,
    admin_db: Any = None,  # Retained for signature compatibility; reads use user JWT client + RLS.
    task_id: str,
    user_id: str,
) -> dict[str, Any]:
    """Return task via user-JWT RLS client if caller is owner or assigned_to; raise 404 otherwise."""
    cleaned_task_id = _clean_uuid(task_id)
    if not cleaned_task_id:
        raise HTTPException(status_code=400, detail="Invalid task ID.")
    try:
        res = (
            db.table("tasks")
            .select("*")
            .eq("id", cleaned_task_id)
            .limit(1)
            .execute()
        )
    except PostgrestAPIError as exc:
        raise _raise_tasks_postgrest_error(
            exc,
            operation="tasks.resolve_accessible",
            user_id=user_id,
            task_id=cleaned_task_id,
        ) from exc

    rows = res.data or []
    if not rows:
        raise HTTPException(status_code=404, detail="Task not found.")
    task = rows[0]
    if task.get("owner_id") != user_id and task.get("assigned_to") != user_id:
        raise HTTPException(status_code=404, detail="Task not found.")
    return dict(task)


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
    assigned_uid = _clean_uuid(task.get("assigned_to"))
    owner_uid = _clean_uuid(task.get("owner_id")) or user_id

    admin_db, admin_http = create_service_supabase_client()
    try:
        activity_db = admin_db or db

        def _recipient_for_assignment() -> tuple[str, str | None, Any]:
            if assigned_uid:
                target_email = (
                    user_email
                    if assigned_uid == user_id
                    else _lookup_user_email(admin_db, assigned_uid)
                )
                target_db = db if assigned_uid == user_id else (admin_db or db)
                return assigned_uid, target_email, target_db
            return user_id, user_email, db

        if previous_task is None:
            record_task_activity(
                db=activity_db,
                task_id=task_id,
                actor_id=user_id,
                actor_name=actor_name,
                action="created",
                details={"priority": task.get("priority"), "due_date": new_due},
            )
            if new_assignee or assigned_uid:
                target_uid, target_email, target_db = _recipient_for_assignment()
                assignee_label = task.get("assignee_name") or "you"
                msg = (
                    f'{actor_name} assigned "{title}" to you.'
                    if target_uid != user_id
                    else f'"{title}" was assigned to {assignee_label}.'
                )
                await dispatch_notification(
                    db=target_db,
                    user_id=target_uid,
                    user_email=target_email,
                    event_type="task_assigned",
                    title=f"Task assigned: {title}",
                    message=msg,
                    task_id=task_id,
                )
            return

        old_status = str(previous_task.get("status") or "todo")
        old_due = previous_task.get("due_date")
        old_assignee = previous_task.get("assignee_name") or previous_task.get("assigned_to")
        old_assigned_uid = _clean_uuid(previous_task.get("assigned_to"))

        if (new_assignee != old_assignee or assigned_uid != old_assigned_uid) and (
            new_assignee or assigned_uid
        ):
            record_task_activity(
                db=activity_db,
                task_id=task_id,
                actor_id=user_id,
                actor_name=actor_name,
                action="reassigned",
                details={"from": old_assignee, "to": new_assignee},
            )
            target_uid, target_email, target_db = _recipient_for_assignment()
            msg = (
                f'{actor_name} assigned "{title}" to you.'
                if target_uid != user_id
                else f'"{title}" was reassigned to {new_assignee}.'
            )
            await dispatch_notification(
                db=target_db,
                user_id=target_uid,
                user_email=target_email,
                event_type="task_reassigned",
                title=f"Task reassigned: {title}",
                message=msg,
                task_id=task_id,
            )

        if new_due != old_due:
            record_task_activity(
                db=activity_db,
                task_id=task_id,
                actor_id=user_id,
                actor_name=actor_name,
                action="deadline_changed",
                details={"from": old_due, "to": new_due},
            )
            target_uid, target_email, target_db = _recipient_for_assignment()
            await dispatch_notification(
                db=target_db,
                user_id=target_uid,
                user_email=target_email,
                event_type="deadline_changed",
                title=f"Deadline updated: {title}",
                message=f'Due date for "{title}" changed from {old_due or "none"} to {new_due or "none"}.',
                task_id=task_id,
            )

        if new_status != old_status:
            record_task_activity(
                db=activity_db,
                task_id=task_id,
                actor_id=user_id,
                actor_name=actor_name,
                action="status_changed",
                details={"from": old_status, "to": new_status},
            )
            if new_status == "completed":
                if not task.get("completed_at"):
                    try:
                        db.table("tasks").update(
                            {"completed_at": datetime.now(timezone.utc).isoformat()}
                        ).eq("id", task_id).execute()
                    except PostgrestAPIError:
                        pass
                notify_uid = owner_uid if owner_uid != user_id else user_id
                notify_email = (
                    user_email
                    if notify_uid == user_id
                    else _lookup_user_email(admin_db, notify_uid)
                )
                notify_db = db if notify_uid == user_id else (admin_db or db)
                await dispatch_notification(
                    db=notify_db,
                    user_id=notify_uid,
                    user_email=notify_email,
                    event_type="task_completed",
                    title=f"Task completed: {title}",
                    message=f'"{title}" was marked completed by {actor_name}.',
                    task_id=task_id,
                )
    finally:
        if admin_http is not None:
            admin_http.close()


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


def list_workspace_assignees(
    *,
    db: Any,
    admin_db: Any,
    user_id: str,
    user_meta: dict[str, Any],
    room_id: str | None = None,
    meeting_id: str | None = None,
) -> list[dict[str, Any]]:
    """List verified participant/teammate assignees scoped to room, meeting, or shared rooms."""
    read_db = admin_db or db
    candidates: dict[str, dict[str, Any]] = {}
    role_priority = {"host": 3, "participant": 2, "self": 1}

    def _upsert_candidate(
        uid: str,
        *,
        display_name: str | None = None,
        email: str | None = None,
        role: str = "participant",
        source_room_id: str | None = None,
        source_meeting_id: str | None = None,
    ) -> None:
        clean_uid = _clean_uuid(uid)
        if not clean_uid:
            return
        existing = candidates.get(clean_uid)
        cleaned_name = display_name.strip()[:120] if isinstance(display_name, str) and display_name.strip() else None
        hint = _mask_email_hint(email)
        if existing is None:
            candidates[clean_uid] = {
                "user_id": clean_uid,
                "display_name": cleaned_name,
                "email_hint": hint,
                "role": role,
                "is_self": clean_uid == user_id,
                "room_id": source_room_id,
                "meeting_id": source_meeting_id,
            }
            return
        if cleaned_name and (not existing["display_name"] or role == "host"):
            existing["display_name"] = cleaned_name
        if hint and not existing["email_hint"]:
            existing["email_hint"] = hint
        if role_priority.get(role, 0) > role_priority.get(existing["role"], 0):
            existing["role"] = role
        if source_room_id and not existing["room_id"]:
            existing["room_id"] = source_room_id
        if source_meeting_id and not existing["meeting_id"]:
            existing["meeting_id"] = source_meeting_id

    _upsert_candidate(
        user_id,
        display_name=user_meta.get("full_name"),
        email=user_meta.get("email"),
        role="self",
    )

    accessible_rooms: list[dict[str, Any]] = []
    if room_id:
        clean_room_id = _clean_uuid(room_id)
        if not clean_room_id:
            raise HTTPException(status_code=400, detail="Invalid room ID.")
        try:
            room_res = (
                read_db.table("video_rooms")
                .select("id, host_id, meeting_id")
                .eq("id", clean_room_id)
                .limit(1)
                .execute()
            )
        except PostgrestAPIError as exc:
            raise classify_postgrest_error(exc, "video_rooms") from exc
        if not room_res.data:
            raise HTTPException(status_code=404, detail="Meeting room not found.")
        room = room_res.data[0]
        is_member = room.get("host_id") == user_id
        if not is_member:
            try:
                member_res = (
                    read_db.table("video_room_participants")
                    .select("user_id, admission_status")
                    .eq("room_id", clean_room_id)
                    .eq("user_id", user_id)
                    .execute()
                )
                is_member = any(
                    str(row.get("admission_status") or "").lower() != "rejected"
                    for row in (member_res.data or [])
                )
            except PostgrestAPIError:
                is_member = False
        if not is_member:
            raise HTTPException(status_code=403, detail="Not authorized for this meeting room.")
        accessible_rooms = [room]
    elif meeting_id:
        clean_meeting_id = _clean_uuid(meeting_id)
        if not clean_meeting_id:
            raise HTTPException(status_code=400, detail="Invalid meeting ID.")
        try:
            rooms_res = (
                read_db.table("video_rooms")
                .select("id, host_id, meeting_id")
                .eq("meeting_id", clean_meeting_id)
                .execute()
            )
            rooms = rooms_res.data or []
        except PostgrestAPIError as exc:
            raise classify_postgrest_error(exc, "video_rooms") from exc

        room_ids = [str(r["id"]) for r in rooms if r.get("id")]
        member_room_ids: set[str] = set()
        if room_ids:
            try:
                part_res = (
                    read_db.table("video_room_participants")
                    .select("room_id, user_id, admission_status")
                    .in_("room_id", room_ids)
                    .eq("user_id", user_id)
                    .execute()
                )
                for row in part_res.data or []:
                    if str(row.get("admission_status") or "").lower() != "rejected":
                        member_room_ids.add(str(row["room_id"]))
            except PostgrestAPIError:
                pass
        accessible_rooms = [
            r
            for r in rooms
            if r.get("host_id") == user_id or str(r.get("id")) in member_room_ids
        ]
        if not accessible_rooms:
            try:
                m_res = (
                    read_db.table("meetings")
                    .select("id, owner_id")
                    .eq("id", clean_meeting_id)
                    .eq("owner_id", user_id)
                    .limit(1)
                    .execute()
                )
                if not m_res.data:
                    raise HTTPException(status_code=403, detail="Not authorized for this meeting.")
            except PostgrestAPIError:
                pass
    else:
        room_map: dict[str, dict[str, Any]] = {}
        try:
            host_rooms = (
                read_db.table("video_rooms")
                .select("id, host_id, meeting_id")
                .eq("host_id", user_id)
                .execute()
            )
            for r in host_rooms.data or []:
                if r.get("id"):
                    room_map[str(r["id"])] = r
        except PostgrestAPIError:
            pass
        try:
            my_parts = (
                read_db.table("video_room_participants")
                .select("room_id, admission_status")
                .eq("user_id", user_id)
                .execute()
            )
            joined_room_ids = [
                str(row["room_id"])
                for row in (my_parts.data or [])
                if row.get("room_id")
                and str(row.get("admission_status") or "").lower() != "rejected"
                and str(row["room_id"]) not in room_map
            ]
            if joined_room_ids:
                extra_rooms = (
                    read_db.table("video_rooms")
                    .select("id, host_id, meeting_id")
                    .in_("id", joined_room_ids)
                    .execute()
                )
                for r in extra_rooms.data or []:
                    if r.get("id"):
                        room_map[str(r["id"])] = r
        except PostgrestAPIError:
            pass
        accessible_rooms = list(room_map.values())

    if accessible_rooms:
        room_by_id = {str(r["id"]): r for r in accessible_rooms if r.get("id")}
        for r in accessible_rooms:
            if r.get("host_id"):
                _upsert_candidate(
                    str(r["host_id"]),
                    role="host",
                    source_room_id=str(r["id"]),
                    source_meeting_id=r.get("meeting_id"),
                )
        try:
            all_parts = (
                read_db.table("video_room_participants")
                .select("room_id, user_id, display_name, role, admission_status")
                .in_("room_id", list(room_by_id.keys()))
                .execute()
            )
            for row in all_parts.data or []:
                if str(row.get("admission_status") or "").lower() == "rejected":
                    continue
                rid = str(row.get("room_id") or "")
                parent_room = room_by_id.get(rid) or {}
                part_role = (
                    "host"
                    if row.get("role") == "host" or parent_room.get("host_id") == row.get("user_id")
                    else "participant"
                )
                _upsert_candidate(
                    str(row.get("user_id") or ""),
                    display_name=row.get("display_name"),
                    role=part_role,
                    source_room_id=rid or None,
                    source_meeting_id=parent_room.get("meeting_id"),
                )
        except PostgrestAPIError:
            pass

    uids = list(candidates.keys())
    if uids:
        try:
            prof_res = (
                read_db.table("profiles")
                .select("id, full_name")
                .in_("id", uids)
                .execute()
            )
            for prof in prof_res.data or []:
                uid = _clean_uuid(prof.get("id"))
                if uid and uid in candidates and not candidates[uid]["display_name"]:
                    candidates[uid]["display_name"] = (
                        str(prof.get("full_name") or "").strip()[:120] or None
                    )
        except PostgrestAPIError:
            pass

        if admin_db is not None:
            for uid in uids:
                entry = candidates[uid]
                if not entry["display_name"] or not entry["email_hint"]:
                    full_name, email = _lookup_user_profile_info(admin_db, uid)
                    if full_name and not entry["display_name"]:
                        entry["display_name"] = full_name[:120]
                    if email and not entry["email_hint"]:
                        entry["email_hint"] = _mask_email_hint(email)
                    if not entry["display_name"] and email:
                        entry["display_name"] = _resolve_display_name(email=email)

    for uid, entry in candidates.items():
        if not entry["display_name"]:
            entry["display_name"] = f"Member ({uid[:8]})"
        entry["short_id"] = uid[:8]

    name_counts: dict[str, int] = {}
    for entry in candidates.values():
        key = str(entry["display_name"]).strip().lower()
        name_counts[key] = name_counts.get(key, 0) + 1

    result: list[dict[str, Any]] = []
    for entry in candidates.values():
        key = str(entry["display_name"]).strip().lower()
        entry["has_duplicate_name"] = name_counts.get(key, 0) > 1
        result.append(entry)

    result.sort(
        key=lambda item: (
            0 if item["is_self"] else (1 if item["role"] == "host" else 2),
            str(item["display_name"]).lower(),
            item["user_id"],
        )
    )
    return result


def list_accessible_tasks(
    *,
    db: Any,
    admin_db: Any,
    user_id: str,
) -> list[dict[str, Any]]:
    """Return tasks owned by or assigned to the authenticated user via RLS-enforced client."""
    merged: dict[str, dict[str, Any]] = {}

    try:
        owned_res = (
            db.table("tasks")
            .select("*")
            .eq("owner_id", user_id)
            .order("created_at", desc=True)
            .execute()
        )
        for row in owned_res.data or []:
            if row.get("id"):
                merged[str(row["id"])] = dict(row)
    except PostgrestAPIError as exc:
        raise _raise_tasks_postgrest_error(
            exc,
            operation="tasks.list_accessible_owned",
            user_id=user_id,
        ) from exc

    try:
        assigned_res = (
            db.table("tasks")
            .select("*")
            .eq("assigned_to", user_id)
            .order("created_at", desc=True)
            .execute()
        )
        for row in assigned_res.data or []:
            if row.get("id"):
                merged[str(row["id"])] = dict(row)
    except PostgrestAPIError as exc:
        raise _raise_tasks_postgrest_error(
            exc,
            operation="tasks.list_accessible_assigned",
            user_id=user_id,
        ) from exc

    owner_cache: dict[str, str | None] = {}
    items = list(merged.values())
    for row in items:
        owner_uid = _clean_uuid(row.get("owner_id"))
        row["is_assigned_to_me"] = row.get("assigned_to") == user_id and owner_uid != user_id
        if owner_uid and owner_uid != user_id:
            if owner_uid not in owner_cache:
                full_name, email = _lookup_user_profile_info(admin_db, owner_uid)
                owner_cache[owner_uid] = _resolve_display_name(
                    full_name=full_name,
                    email=email,
                    fallback=f"Host ({owner_uid[:8]})",
                )
            row["owner_name"] = owner_cache[owner_uid]
        elif owner_uid == user_id:
            row["owner_name"] = None

    items.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
    return items


async def assign_workspace_task(
    *,
    db: Any,
    admin_db: Any,
    user_id: str,
    user_email: str | None,
    actor_name: str,
    title: str,
    description: str = "",
    priority: str = "medium",
    status: str = "todo",
    due_date: str | None = None,
    project_id: str | None = None,
    source_meeting_id: str | None = None,
    room_id: str | None = None,
    assigned_to: str | None = None,
    assignee_name: str | None = None,
) -> dict[str, Any]:
    """Create and assign a task cleanly against verified user IDs and notify assignee."""
    cleaned_title = title.strip()
    if not cleaned_title:
        raise HTTPException(status_code=422, detail="Task title cannot be empty.")

    cleaned_priority = priority.strip().lower() if priority else "medium"
    if cleaned_priority not in _VALID_TASK_PRIORITIES:
        raise HTTPException(status_code=422, detail="Invalid task priority.")

    cleaned_status = status.strip().lower() if status else "todo"
    if cleaned_status not in _VALID_TASK_STATUSES:
        raise HTTPException(status_code=422, detail="Invalid task status.")

    cleaned_project_id: str | None = None
    if project_id and project_id.strip():
        cleaned_project_id = _clean_uuid(project_id)
        if not cleaned_project_id:
            raise HTTPException(status_code=400, detail="Invalid project ID.")
        try:
            proj_res = (
                (admin_db or db)
                .table("projects")
                .select("id, owner_id")
                .eq("id", cleaned_project_id)
                .eq("owner_id", user_id)
                .limit(1)
                .execute()
            )
        except PostgrestAPIError as exc:
            raise classify_postgrest_error(exc, "projects") from exc
        if not proj_res.data:
            raise HTTPException(status_code=404, detail="Selected project not found.")

    cleaned_meeting_id: str | None = None
    if source_meeting_id and source_meeting_id.strip():
        cleaned_meeting_id = _clean_uuid(source_meeting_id)
        if not cleaned_meeting_id:
            raise HTTPException(status_code=400, detail="Invalid meeting ID.")

    cleaned_room_id: str | None = None
    if room_id and room_id.strip():
        cleaned_room_id = _clean_uuid(room_id)
        if not cleaned_room_id:
            raise HTTPException(status_code=400, detail="Invalid room ID.")
        try:
            room_res = (
                (admin_db or db)
                .table("video_rooms")
                .select("id, host_id, meeting_id")
                .eq("id", cleaned_room_id)
                .limit(1)
                .execute()
            )
        except PostgrestAPIError as exc:
            raise classify_postgrest_error(exc, "video_rooms") from exc
        if not room_res.data:
            raise HTTPException(status_code=404, detail="Meeting room not found.")
        room_row = room_res.data[0]
        if room_row.get("host_id") != user_id:
            raise HTTPException(
                status_code=403,
                detail="Only the meeting host can assign tasks from this video meeting room.",
            )
        if not cleaned_meeting_id and room_row.get("meeting_id"):
            cleaned_meeting_id = _clean_uuid(room_row.get("meeting_id"))

    cleaned_assigned_to: str | None = None
    resolved_assignee_name = assignee_name.strip()[:160] if isinstance(assignee_name, str) and assignee_name.strip() else None
    if assigned_to and assigned_to.strip():
        cleaned_assigned_to = _clean_uuid(assigned_to)
        if not cleaned_assigned_to:
            raise HTTPException(status_code=400, detail="Invalid assignee user ID.")
        if not resolved_assignee_name:
            if cleaned_assigned_to == user_id:
                resolved_assignee_name = actor_name
            else:
                full_name, email = _lookup_user_profile_info(admin_db, cleaned_assigned_to)
                resolved_assignee_name = _resolve_display_name(
                    full_name=full_name,
                    email=email,
                    fallback=f"Member ({cleaned_assigned_to[:8]})",
                )

    insert_payload: dict[str, Any] = {
        "owner_id": user_id,
        "title": cleaned_title[:200],
        "description": description.strip()[:2000],
        "priority": cleaned_priority,
        "status": cleaned_status,
        "due_date": due_date.strip() if isinstance(due_date, str) and due_date.strip() else None,
        "project_id": cleaned_project_id,
        "source_meeting_id": cleaned_meeting_id,
        "assigned_to": cleaned_assigned_to,
        "assignee_name": resolved_assignee_name,
    }
    if cleaned_status == "completed":
        insert_payload["completed_at"] = datetime.now(timezone.utc).isoformat()

    try:
        res = (
            db.table("tasks")
            .insert(insert_payload)
            .select("*")
            .single()
            .execute()
        )
        created_task = res.data
    except PostgrestAPIError as exc:
        raise _raise_tasks_postgrest_error(
            exc,
            operation="tasks.assign_insert",
            user_id=user_id,
        ) from exc

    await handle_task_event_notifications(
        db=db,
        user_id=user_id,
        user_email=user_email,
        actor_name=actor_name,
        task=created_task,
        previous_task=None,
    )
    return created_task


async def update_accessible_task_status(
    *,
    db: Any,
    admin_db: Any = None,  # Retained for compatibility; task writes enforce user JWT + RLS/trigger.
    task_id: str,
    user_id: str,
    user_email: str | None,
    actor_name: str,
    status: str,
) -> dict[str, Any]:
    """Allow task owner or assignee to update status via user-JWT client and trigger notifications."""
    cleaned_status = status.strip().lower()
    if cleaned_status not in _VALID_TASK_STATUSES:
        raise HTTPException(status_code=422, detail="Invalid task status.")

    existing_task = resolve_accessible_task(
        db=db,
        task_id=task_id,
        user_id=user_id,
    )
    patch_payload: dict[str, Any] = {
        "status": cleaned_status,
        "completed_at": (
            datetime.now(timezone.utc).isoformat() if cleaned_status == "completed" else None
        ),
    }
    try:
        res = (
            db.table("tasks")
            .update(patch_payload)
            .eq("id", existing_task["id"])
            .select("*")
            .single()
            .execute()
        )
        updated_task = res.data
    except PostgrestAPIError as exc:
        raise _raise_tasks_postgrest_error(
            exc,
            operation="tasks.update_status",
            user_id=user_id,
            task_id=str(existing_task.get("id") or task_id),
        ) from exc

    await handle_task_event_notifications(
        db=db,
        user_id=user_id,
        user_email=user_email,
        actor_name=actor_name,
        task=updated_task,
        previous_task=existing_task,
    )
    return updated_task
