from __future__ import annotations

import json
import logging
import secrets
from datetime import datetime, timezone
from typing import Any

from fastapi import HTTPException
from livekit import api as livekit_api
from livekit.api.twirp_client import ServerError as LiveKitServerError
from postgrest.exceptions import APIError as PostgrestAPIError

from ai_intelligence import WhiteboardAnalysisOutput
from video_rooms_service import (
    build_livekit_api_client,
    classify_postgrest_error,
    detect_livekit_clock_offset,
    ensure_livekit_room_exists,
    get_room_status_context,
    load_and_validate_livekit_config,
    mint_participant_livekit_token,
    require_verified_host_room,
)

logger = logging.getLogger("talk2track.collaboration")


def _is_missing_schema_error(exc: PostgrestAPIError) -> bool:
    code = str(getattr(exc, "code", "") or "").upper()
    msg = str(getattr(exc, "message", "") or "").lower()
    return code in ("42P01", "PGRST205", "PGRST204", "42703") or "column" in msg


def check_room_lock_before_join(
    *,
    db: Any,
    invite_code: str,
    user_id: str,
) -> None:
    """Block new non-host joiners when the host has locked the meeting room."""
    try:
        rpc_res = db.rpc("check_video_room_lock", {"p_invite_code": invite_code}).execute()
        data = rpc_res.data
        if isinstance(data, dict) and data.get("locked_for_user"):
            raise HTTPException(
                status_code=423,
                detail="This meeting has been locked by the host and is no longer accepting new participants.",
            )
        return
    except HTTPException:
        raise
    except Exception:
        pass

    try:
        room_res = (
            db.table("video_rooms")
            .select("id,owner_id,is_locked")
            .eq("invite_code", invite_code)
            .limit(1)
            .execute()
        )
    except PostgrestAPIError as exc:
        if _is_missing_schema_error(exc):
            return
        raise classify_postgrest_error(exc, "video_rooms") from exc

    if not room_res.data:
        return
    room = room_res.data[0]
    if not room.get("is_locked") or str(room.get("owner_id")) == str(user_id):
        return

    raise HTTPException(
        status_code=423,
        detail="This meeting has been locked by the host and is no longer accepting new participants.",
    )


async def update_room_controls(
    *,
    db: Any,
    user_id: str,
    room_id: str,
    is_locked: bool | None = None,
    waiting_room_enabled: bool | None = None,
    participant_chat_enabled: bool | None = None,
    whiteboard_permission: str | None = None,
    annotation_permission: str | None = None,
) -> dict[str, Any]:
    room = require_verified_host_room(db=db, user_id=user_id, room_id=room_id)
    base_patch: dict[str, Any] = {}
    if waiting_room_enabled is not None:
        base_patch["waiting_room_enabled"] = waiting_room_enabled
    if participant_chat_enabled is not None:
        base_patch["participant_chat_enabled"] = participant_chat_enabled

    collab_settings = {
        "whiteboard_permission": whiteboard_permission or "all",
        "annotation_permission": annotation_permission or "presenter_and_host",
    }

    extended_patch = {
        **base_patch,
        "collaboration_settings": collab_settings,
    }
    if is_locked is not None:
        extended_patch["is_locked"] = is_locked

    migration_needed = False
    updated_room = dict(room)
    try:
        if extended_patch:
            res = (
                db.table("video_rooms")
                .update(extended_patch)
                .eq("id", room_id)
                .eq("owner_id", user_id)
                .execute()
            )
            if res.data:
                updated_room = res.data[0]
    except PostgrestAPIError as exc:
        if _is_missing_schema_error(exc):
            migration_needed = True
            if base_patch:
                res = (
                    db.table("video_rooms")
                    .update(base_patch)
                    .eq("id", room_id)
                    .eq("owner_id", user_id)
                    .execute()
                )
                if res.data:
                    updated_room = res.data[0]
        else:
            raise classify_postgrest_error(exc, "video_rooms") from exc

    # Push metadata directly onto LiveKit Cloud room for immediate room-wide visibility.
    try:
        _, lk_http_url, lk_key, lk_secret = load_and_validate_livekit_config()
        clock_offset = await detect_livekit_clock_offset(lk_http_url)
        lk_client = build_livekit_api_client(
            livekit_http_url=lk_http_url,
            api_key=lk_key,
            api_secret=lk_secret,
            clock_offset_seconds=clock_offset,
        )
        try:
            meta_payload = json.dumps(
                {
                    "is_locked": bool(
                        is_locked if is_locked is not None else updated_room.get("is_locked", False)
                    ),
                    "participant_chat_enabled": bool(
                        updated_room.get("participant_chat_enabled", True)
                    ),
                    **collab_settings,
                }
            )
            await lk_client.room.update_room_metadata(
                livekit_api.UpdateRoomMetadataRequest(
                    room=room["room_name"],
                    metadata=meta_payload,
                )
            )
        finally:
            await lk_client.aclose()
    except Exception:
        pass

    return {
        "success": True,
        "room_id": room_id,
        "is_locked": bool(is_locked if is_locked is not None else updated_room.get("is_locked", False)),
        "waiting_room_enabled": bool(updated_room.get("waiting_room_enabled", True)),
        "participant_chat_enabled": bool(updated_room.get("participant_chat_enabled", True)),
        "collaboration_settings": collab_settings,
        "migration_needed": migration_needed,
    }


async def mute_all_participants(
    *,
    db: Any,
    user_id: str,
    room_id: str,
) -> dict[str, Any]:
    room = require_verified_host_room(db=db, user_id=user_id, room_id=room_id)
    _, lk_http_url, lk_key, lk_secret = load_and_validate_livekit_config()
    clock_offset = await detect_livekit_clock_offset(lk_http_url)
    lk_client = build_livekit_api_client(
        livekit_http_url=lk_http_url,
        api_key=lk_key,
        api_secret=lk_secret,
        clock_offset_seconds=clock_offset,
    )
    muted_count = 0
    try:
        list_res = await lk_client.room.list_participants(
            livekit_api.ListParticipantsRequest(room=room["room_name"])
        )
        for p in list_res.participants:
            if p.identity == str(user_id):
                continue
            for track in p.tracks:
                if track.type == livekit_api.TrackType.AUDIO and not track.muted:
                    await lk_client.room.mute_published_track(
                        livekit_api.MuteRoomTrackRequest(
                            room=room["room_name"],
                            identity=p.identity,
                            track_sid=track.sid,
                            muted=True,
                        )
                    )
                    muted_count += 1
    except LiveKitServerError as exc:
        if exc.status != 404:
            raise HTTPException(
                status_code=502,
                detail=f"LiveKit mute-all failed (HTTP {exc.status}): {exc.message or exc.code}.",
            ) from exc
    finally:
        await lk_client.aclose()

    return {"success": True, "muted_tracks": muted_count}


async def set_participant_permissions(
    *,
    db: Any,
    user_id: str,
    room_id: str,
    participant_identity: str,
    can_publish: bool,
    can_publish_data: bool,
) -> dict[str, Any]:
    room = require_verified_host_room(db=db, user_id=user_id, room_id=room_id)
    if participant_identity == str(user_id):
        raise HTTPException(
            status_code=400, detail="Host permissions cannot be restricted on yourself."
        )

    _, lk_http_url, lk_key, lk_secret = load_and_validate_livekit_config()
    clock_offset = await detect_livekit_clock_offset(lk_http_url)
    lk_client = build_livekit_api_client(
        livekit_http_url=lk_http_url,
        api_key=lk_key,
        api_secret=lk_secret,
        clock_offset_seconds=clock_offset,
    )
    try:
        await lk_client.room.update_participant(
            livekit_api.UpdateParticipantRequest(
                room=room["room_name"],
                identity=participant_identity,
                permission=livekit_api.ParticipantPermission(
                    can_subscribe=True,
                    can_publish=bool(can_publish),
                    can_publish_data=bool(can_publish_data),
                ),
            )
        )
    except LiveKitServerError as exc:
        if exc.status == 404:
            raise HTTPException(
                status_code=404,
                detail="Participant is no longer connected to the LiveKit room.",
            ) from exc
        raise HTTPException(
            status_code=502,
            detail=f"Failed to update LiveKit participant permissions (HTTP {exc.status}).",
        ) from exc
    finally:
        await lk_client.aclose()

    return {
        "success": True,
        "participant_identity": participant_identity,
        "can_publish": bool(can_publish),
        "can_publish_data": bool(can_publish_data),
    }


def load_whiteboard_for_room(
    *,
    db: Any,
    user_id: str,
    room_id: str,
) -> dict[str, Any]:
    ctx = get_room_status_context(db=db, user_id=user_id, room_id=room_id)
    if ctx.get("admission_status") != "active" and not ctx.get("is_host"):
        raise HTTPException(status_code=403, detail="Active room membership required.")

    try:
        res = (
            db.table("meeting_whiteboards")
            .select("*")
            .eq("meeting_id", ctx["meeting_id"])
            .limit(1)
            .execute()
        )
        board = res.data[0] if res.data else None
        return {
            "whiteboard": board,
            "migration_needed": False,
        }
    except PostgrestAPIError as exc:
        if _is_missing_schema_error(exc):
            return {"whiteboard": None, "migration_needed": True}
        raise classify_postgrest_error(exc, "meeting_whiteboards") from exc


def save_whiteboard_for_room(
    *,
    db: Any,
    user_id: str,
    room_id: str,
    title: str,
    elements: list[dict[str, Any]],
    extracted_text: str,
) -> dict[str, Any]:
    ctx = get_room_status_context(db=db, user_id=user_id, room_id=room_id)
    is_host = bool(ctx.get("is_host"))
    if ctx.get("admission_status") != "active" and not is_host:
        raise HTTPException(status_code=403, detail="Active room membership required.")

    # Enforce host whiteboard permission and capture room owner_id via RPC (or fallback)
    owner_id = user_id
    collab_ctx = None
    try:
        rpc_res = db.rpc("get_room_collaboration_context", {"p_room_id": room_id}).execute()
        if isinstance(rpc_res.data, dict) and not rpc_res.data.get("error"):
            collab_ctx = rpc_res.data
    except Exception:
        collab_ctx = None

    if collab_ctx is not None:
        settings = collab_ctx.get("collaboration_settings") or {}
        if settings.get("whiteboard_permission") == "host_only" and not is_host:
            raise HTTPException(
                status_code=403,
                detail="Whiteboard editing is currently restricted to the host.",
            )
        owner_id = str(collab_ctx.get("owner_id") or user_id)
    else:
        try:
            room_res = (
                db.table("video_rooms")
                .select("owner_id,collaboration_settings")
                .eq("id", room_id)
                .limit(1)
                .execute()
            )
            if room_res.data:
                room_row = room_res.data[0]
                settings = room_row.get("collaboration_settings") or {}
                if settings.get("whiteboard_permission") == "host_only" and not is_host:
                    raise HTTPException(
                        status_code=403,
                        detail="Whiteboard editing is currently restricted to the host.",
                    )
                owner_id = str(room_row["owner_id"])
        except PostgrestAPIError:
            owner_id = user_id

    payload = {
        "meeting_id": ctx["meeting_id"],
        "room_id": room_id,
        "owner_id": owner_id,
        "title": title.strip()[:120] or "Meeting Whiteboard",
        "elements": elements,
        "extracted_text": extracted_text[:20000],
        "updated_by": user_id,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }

    try:
        existing = (
            db.table("meeting_whiteboards")
            .select("id")
            .eq("meeting_id", ctx["meeting_id"])
            .limit(1)
            .execute()
        )
        if existing.data:
            res = (
                db.table("meeting_whiteboards")
                .update(payload)
                .eq("id", existing.data[0]["id"])
                .select("*")
                .single()
                .execute()
            )
        else:
            res = (
                db.table("meeting_whiteboards")
                .insert(payload)
                .select("*")
                .single()
                .execute()
            )
        return {"success": True, "whiteboard": res.data, "migration_needed": False}
    except PostgrestAPIError as exc:
        if _is_missing_schema_error(exc):
            return {"success": False, "whiteboard": None, "migration_needed": True}
        raise classify_postgrest_error(exc, "meeting_whiteboards") from exc


def persist_whiteboard_ai_insights(
    *,
    db: Any,
    user_id: str,
    room_id: str,
    analysis: WhiteboardAnalysisOutput,
    provider: str,
    model: str,
) -> dict[str, Any]:
    room = require_verified_host_room(db=db, user_id=user_id, room_id=room_id)
    meeting_id = room["meeting_id"]

    project_id = None
    try:
        m_res = db.table("meetings").select("project_id").eq("id", meeting_id).limit(1).execute()
        if m_res.data:
            project_id = m_res.data[0].get("project_id")
    except PostgrestAPIError:
        pass

    base_insight = {
        "owner_id": user_id,
        "meeting_id": meeting_id,
        "project_id": project_id,
        "transcript_id": None,
        "summary": analysis.summary_addition or "Whiteboard collaboration notes and decisions.",
        "key_points": analysis.important_notes,
        "decisions": [d.model_dump() for d in analysis.decisions],
        "risks": [],
        "provider": provider,
        "model": model,
    }
    ext_insight = {
        **base_insight,
        "whiteboard_notes": analysis.important_notes,
    }

    try:
        ins_res = db.table("meeting_insights").insert(ext_insight).select("*").single().execute()
        insight_row = ins_res.data
    except PostgrestAPIError as exc:
        if _is_missing_schema_error(exc):
            ins_res = (
                db.table("meeting_insights").insert(base_insight).select("*").single().execute()
            )
            insight_row = ins_res.data
        else:
            raise classify_postgrest_error(exc, "meeting_insights") from exc

    saved_items: list[dict[str, Any]] = []
    if insight_row and analysis.action_items:
        rows_to_insert = []
        seen = set()
        for item in analysis.action_items:
            fp = " ".join(
                "".join(ch if ch.isalnum() else " " for ch in item.title.lower()).split()
            )
            if not item.title.strip() or fp in seen:
                continue
            seen.add(fp)
            rows_to_insert.append(
                {
                    "owner_id": user_id,
                    "insight_id": insight_row["id"],
                    "meeting_id": meeting_id,
                    "project_id": project_id,
                    "title": item.title.strip(),
                    "description": item.description.strip(),
                    "suggested_owner": item.suggested_owner,
                    "priority": item.priority,
                    "due_date": item.due_date,
                    "status": "pending",
                    "fingerprint": fp or item.title.strip().lower(),
                }
            )
        if rows_to_insert:
            ai_res = db.table("meeting_action_items").insert(rows_to_insert).execute()
            saved_items = ai_res.data or []

    return {
        "insight": insight_row,
        "action_items": saved_items,
    }


def list_room_breakouts(
    *,
    db: Any,
    user_id: str,
    room_id: str,
) -> dict[str, Any]:
    ctx = get_room_status_context(db=db, user_id=user_id, room_id=room_id)
    if ctx.get("admission_status") != "active" and not ctx.get("is_host"):
        raise HTTPException(status_code=403, detail="Active room membership required.")

    try:
        res = (
            db.table("meeting_breakout_rooms")
            .select("*")
            .eq("parent_room_id", room_id)
            .eq("status", "open")
            .order("created_at", desc=False)
            .execute()
        )
        return {"breakout_rooms": res.data or [], "migration_needed": False}
    except PostgrestAPIError as exc:
        if _is_missing_schema_error(exc):
            return {"breakout_rooms": [], "migration_needed": True}
        raise classify_postgrest_error(exc, "meeting_breakout_rooms") from exc


async def create_room_breakouts(
    *,
    db: Any,
    user_id: str,
    room_id: str,
    rooms_spec: list[dict[str, Any]],
) -> dict[str, Any]:
    room = require_verified_host_room(db=db, user_id=user_id, room_id=room_id)
    if not rooms_spec:
        raise HTTPException(status_code=422, detail="Provide at least one breakout room.")

    _, lk_http_url, lk_key, lk_secret = load_and_validate_livekit_config()
    clock_offset = await detect_livekit_clock_offset(lk_http_url)

    created_rows: list[dict[str, Any]] = []
    for idx, spec in enumerate(rooms_spec[:12], start=1):
        name = str(spec.get("name") or f"Breakout Room {idx}").strip()[:80]
        assigned = [
            str(item)
            for item in (spec.get("assigned_identities") or [])
            if str(item).strip()
        ]
        lk_subroom = f"{room['room_name']}--bo-{secrets.token_hex(4)}"
        await ensure_livekit_room_exists(
            livekit_http_url=lk_http_url,
            api_key=lk_key,
            api_secret=lk_secret,
            room_name=lk_subroom,
            clock_offset=clock_offset,
        )
        try:
            ins = (
                db.table("meeting_breakout_rooms")
                .insert(
                    {
                        "parent_room_id": room_id,
                        "meeting_id": room["meeting_id"],
                        "owner_id": user_id,
                        "name": name,
                        "livekit_room_name": lk_subroom,
                        "status": "open",
                        "assigned_identities": assigned,
                    }
                )
                .select("*")
                .single()
                .execute()
            )
            created_rows.append(ins.data)
        except PostgrestAPIError as exc:
            if _is_missing_schema_error(exc):
                raise HTTPException(
                    status_code=503,
                    detail="Run supabase/meeting_collaboration.sql in Supabase SQL Editor to persist breakout rooms.",
                ) from exc
            raise classify_postgrest_error(exc, "meeting_breakout_rooms") from exc

    return {"success": True, "breakout_rooms": created_rows}


async def issue_breakout_token(
    *,
    db: Any,
    user_id: str,
    room_id: str,
    breakout_id: str,
) -> dict[str, Any]:
    ctx = get_room_status_context(db=db, user_id=user_id, room_id=room_id)
    is_host = bool(ctx.get("is_host"))
    if ctx.get("admission_status") != "active" and not is_host:
        raise HTTPException(status_code=403, detail="Active main room membership required.")

    try:
        bo_res = (
            db.table("meeting_breakout_rooms")
            .select("*")
            .eq("id", breakout_id)
            .eq("parent_room_id", room_id)
            .eq("status", "open")
            .limit(1)
            .execute()
        )
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "meeting_breakout_rooms") from exc

    if not bo_res.data:
        raise HTTPException(status_code=404, detail="Breakout room is closed or not found.")
    bo = bo_res.data[0]
    identity = str(ctx.get("participant_identity") or user_id)
    assigned = [str(x) for x in (bo.get("assigned_identities") or [])]

    if not is_host and identity not in assigned and str(user_id) not in assigned:
        raise HTTPException(
            status_code=403,
            detail="You have not been assigned to this breakout room.",
        )

    lk_url, lk_http_url, lk_key, lk_secret = load_and_validate_livekit_config()
    clock_offset = await detect_livekit_clock_offset(lk_http_url)
    await ensure_livekit_room_exists(
        livekit_http_url=lk_http_url,
        api_key=lk_key,
        api_secret=lk_secret,
        room_name=bo["livekit_room_name"],
        clock_offset=clock_offset,
    )
    tok = mint_participant_livekit_token(
        api_key=lk_key,
        api_secret=lk_secret,
        room_name=bo["livekit_room_name"],
        identity=identity,
        display_name=str(ctx.get("display_name") or "Participant"),
        is_host=is_host,
        participant_chat_enabled=True,
        clock_offset_seconds=clock_offset,
    )
    return {
        "breakout_id": bo["id"],
        "breakout_name": bo["name"],
        "room_name": bo["livekit_room_name"],
        "livekit_url": lk_url,
        "token": tok,
    }


async def close_all_breakout_rooms(
    *,
    db: Any,
    user_id: str,
    room_id: str,
) -> dict[str, Any]:
    require_verified_host_room(db=db, user_id=user_id, room_id=room_id)
    try:
        res = (
            db.table("meeting_breakout_rooms")
            .select("*")
            .eq("parent_room_id", room_id)
            .eq("status", "open")
            .execute()
        )
        open_rooms = res.data or []
    except PostgrestAPIError as exc:
        if _is_missing_schema_error(exc):
            return {"success": True, "closed": 0}
        raise classify_postgrest_error(exc, "meeting_breakout_rooms") from exc

    _, lk_http_url, lk_key, lk_secret = load_and_validate_livekit_config()
    clock_offset = await detect_livekit_clock_offset(lk_http_url)
    lk_client = build_livekit_api_client(
        livekit_http_url=lk_http_url,
        api_key=lk_key,
        api_secret=lk_secret,
        clock_offset_seconds=clock_offset,
    )
    try:
        for bo in open_rooms:
            try:
                await lk_client.room.delete_room(
                    livekit_api.DeleteRoomRequest(room=bo["livekit_room_name"])
                )
            except LiveKitServerError:
                pass
    finally:
        await lk_client.aclose()

    try:
        db.table("meeting_breakout_rooms").update(
            {"status": "closed", "closed_at": datetime.now(timezone.utc).isoformat()}
        ).eq("parent_room_id", room_id).eq("owner_id", user_id).eq("status", "open").execute()
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "meeting_breakout_rooms") from exc

    return {"success": True, "closed": len(open_rooms)}
