from __future__ import annotations

import logging
import os
import time
from datetime import timedelta
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any

import httpx
import jwt
from dotenv import load_dotenv
from fastapi import HTTPException
from livekit import api as livekit_api
from livekit.api.twirp_client import ServerError as LiveKitServerError
from postgrest.exceptions import APIError as PostgrestAPIError

logger = logging.getLogger("talk2track.video")
BACKEND_ENV_FILE = Path(__file__).resolve().parent / ".env"


def is_masked_or_placeholder(value: str) -> bool:
    if not value:
        return True
    if any(ch in value for ch in ("•", "\u2022", "*")):
        return True
    lowered = value.lower()
    return lowered.startswith("your_") or lowered in {"changeme", "placeholder"}


def load_and_validate_livekit_config() -> tuple[str, str, str, str]:
    """Load LiveKit credentials from env/backend/.env and return (ws_url, http_url, key, secret)."""
    if BACKEND_ENV_FILE.exists():
        load_dotenv(dotenv_path=BACKEND_ENV_FILE, override=False)

    livekit_url = os.getenv("LIVEKIT_URL", "").strip()
    livekit_api_key = os.getenv("LIVEKIT_API_KEY", "").strip()
    livekit_api_secret = os.getenv("LIVEKIT_API_SECRET", "").strip()

    if not livekit_url or not livekit_api_key or not livekit_api_secret:
        raise HTTPException(
            status_code=503,
            detail=(
                "LiveKit configuration is missing on the backend. "
                "Set LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET in backend/.env."
            ),
        )

    if not livekit_url.startswith(("wss://", "ws://", "https://", "http://")):
        raise HTTPException(
            status_code=503,
            detail="LIVEKIT_URL in backend/.env must start with wss://, ws://, https://, or http://.",
        )

    if is_masked_or_placeholder(livekit_api_key) or is_masked_or_placeholder(
        livekit_api_secret
    ):
        raise HTTPException(
            status_code=503,
            detail=(
                "LIVEKIT_API_KEY or LIVEKIT_API_SECRET in backend/.env contains masked/placeholder "
                "characters. Paste the unmasked credentials from LiveKit Cloud and restart the backend."
            ),
        )

    livekit_http_url = (
        livekit_url.replace("wss://", "https://", 1).replace("ws://", "http://", 1)
    )
    return livekit_url, livekit_http_url, livekit_api_key, livekit_api_secret


def sign_livekit_jwt_with_clock_offset(
    raw_jwt: str,
    api_secret: str,
    clock_offset_seconds: int,
    ttl_seconds: int = 3600,
) -> str:
    """Shift nbf/exp to LiveKit server time when local system clock differs by >30s."""
    if abs(clock_offset_seconds) <= 30:
        return raw_jwt
    claims = jwt.decode(raw_jwt, options={"verify_signature": False})
    server_now = int(time.time()) + clock_offset_seconds
    claims["nbf"] = server_now - 15
    claims["exp"] = server_now + ttl_seconds
    return jwt.encode(claims, api_secret, algorithm="HS256")


async def detect_livekit_clock_offset(livekit_http_url: str) -> int:
    """Return (server_utc - local_utc) in seconds from LiveKit's HTTP Date header, or 0."""
    try:
        async with httpx.AsyncClient(timeout=4.0) as client:
            resp = await client.head(livekit_http_url)
        date_hdr = resp.headers.get("date")
        if not date_hdr:
            return 0
        server_ts = int(parsedate_to_datetime(date_hdr).timestamp())
        return server_ts - int(time.time())
    except Exception:
        return 0


def mint_participant_livekit_token(
    *,
    api_key: str,
    api_secret: str,
    room_name: str,
    identity: str,
    display_name: str,
    is_host: bool,
    participant_chat_enabled: bool,
    clock_offset_seconds: int,
    ttl_seconds: int = 7200,
) -> str:
    """Mint a short-lived LiveKit token with strict host vs participant permissions."""
    grants = livekit_api.VideoGrants(
        room_join=True,
        room=room_name,
        room_admin=bool(is_host),
        can_publish=True,
        can_subscribe=True,
        can_publish_data=True if is_host else bool(participant_chat_enabled),
    )
    raw = (
        livekit_api.AccessToken(api_key, api_secret)
        .with_identity(identity)
        .with_name(display_name)
        .with_grants(grants)
        .with_ttl(timedelta(seconds=ttl_seconds))
        .to_jwt()
    )
    return sign_livekit_jwt_with_clock_offset(
        raw,
        api_secret,
        clock_offset_seconds,
        ttl_seconds=ttl_seconds,
    )


def build_livekit_api_client(
    *,
    livekit_http_url: str,
    api_key: str,
    api_secret: str,
    clock_offset_seconds: int,
) -> livekit_api.LiveKitAPI:
    async def _server_token_provider(claims: Any) -> str:
        tok = livekit_api.AccessToken(api_key, api_secret)
        if getattr(claims, "video", None):
            tok.with_grants(claims.video)
        if getattr(claims, "sip", None):
            tok.with_sip_grants(claims.sip)
        return sign_livekit_jwt_with_clock_offset(
            tok.to_jwt(),
            api_secret,
            clock_offset_seconds,
            ttl_seconds=300,
        )

    return livekit_api.LiveKitAPI(
        url=livekit_http_url,
        token_provider=_server_token_provider,
    )


def classify_postgrest_error(exc: PostgrestAPIError, target: str) -> HTTPException:
    code = str(getattr(exc, "code", "") or "").upper()
    message = str(getattr(exc, "message", "") or "Database operation failed.")
    if code == "42501":
        migration_doc = (
            "supabase/multi_user_task_assignment.sql"
            if target == "tasks"
            else "supabase/video_conferencing.sql"
        )
        return HTTPException(
            status_code=403,
            detail=(
                f"Database permission denied (42501) on '{target}'. "
                f"Apply {migration_doc} in Supabase SQL Editor and verify RLS policies."
            ),
        )
    if code in ("42P01", "PGRST205", "PGRST202"):
        return HTTPException(
            status_code=503,
            detail=(
                f"Required database object '{target}' is missing ({code}). "
                "Run supabase/video_conferencing.sql in Supabase SQL Editor."
            ),
        )
    if code in ("23502", "23503", "23505", "22P02"):
        return HTTPException(
            status_code=422,
            detail=f"Database constraint error ({code}) on '{target}': {message}",
        )
    return HTTPException(
        status_code=502,
        detail=f"Supabase error ({code or 'unknown'}) on '{target}': {message}",
    )


def _is_missing_rpc_error(exc: PostgrestAPIError) -> bool:
    code = str(getattr(exc, "code", "") or "").upper()
    msg = str(getattr(exc, "message", "") or "").lower()
    return code == "PGRST202" or "could not find the function" in msg


def lookup_invite_context(
    *,
    db: Any,
    user_id: str,
    invite_code: str,
) -> dict[str, Any]:
    """Look up room & meeting metadata for an invitation code via safe RPC or owner fallback."""
    cleaned_code = invite_code.strip()
    if not cleaned_code:
        raise HTTPException(status_code=422, detail="Invitation code is required.")

    try:
        rpc_res = db.rpc(
            "lookup_video_room_invite", {"p_invite_code": cleaned_code}
        ).execute()
        if rpc_res.data is None:
            raise HTTPException(
                status_code=404,
                detail="Invitation link is invalid or the meeting no longer exists.",
            )
        row = rpc_res.data
        return {
            "room_id": row["room_id"],
            "meeting_id": row["meeting_id"],
            "room_name": row["room_name"],
            "invite_code": row["invite_code"],
            "title": row["meeting_title"],
            "description": row.get("meeting_description") or "",
            "scheduled_at": row.get("scheduled_at"),
            "room_status": row["room_status"],
            "meeting_status": row["meeting_status"],
            "waiting_room_enabled": bool(row["waiting_room_enabled"]),
            "participant_chat_enabled": bool(row["participant_chat_enabled"]),
            "host_display_name": row.get("host_display_name") or "Host",
            "host_identity": str(row.get("owner_id") or ""),
            "is_host": bool(row.get("is_host")),
            "participant_id": row.get("participant_id"),
            "participant_role": row.get("participant_role"),
            "admission_status": row.get("admission_status"),
            "display_name": row.get("participant_display_name"),
        }
    except HTTPException:
        raise
    except PostgrestAPIError as exc:
        if not _is_missing_rpc_error(exc):
            raise classify_postgrest_error(exc, "lookup_video_room_invite") from exc

    # Fallback when RPC is not installed yet (works for room owner or permissive RLS).
    try:
        room_res = (
            db.table("video_rooms")
            .select(
                "id,meeting_id,owner_id,room_name,invite_code,status,waiting_room_enabled,participant_chat_enabled"
            )
            .eq("invite_code", cleaned_code)
            .limit(1)
            .execute()
        )
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "video_rooms") from exc

    rooms = room_res.data or []
    if not rooms:
        raise HTTPException(
            status_code=404,
            detail=(
                "Invitation link not found or cross-user invite RPC is not installed yet. "
                "If joining another user's meeting, apply supabase/video_conferencing.sql in Supabase SQL Editor."
            ),
        )
    room = rooms[0]

    meeting_title = "Video Meeting"
    meeting_desc = ""
    scheduled_at = None
    meeting_status = "scheduled"
    try:
        m_res = (
            db.table("meetings")
            .select("id,title,description,scheduled_at,status")
            .eq("id", room["meeting_id"])
            .limit(1)
            .execute()
        )
        if m_res.data:
            m = m_res.data[0]
            meeting_title = m.get("title") or meeting_title
            meeting_desc = m.get("description") or ""
            scheduled_at = m.get("scheduled_at")
            meeting_status = m.get("status") or meeting_status
    except PostgrestAPIError:
        pass

    participant_row = None
    host_name = "Host"
    try:
        p_res = (
            db.table("video_room_participants")
            .select("id,display_name,role,admission_status")
            .eq("room_id", room["id"])
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
        if p_res.data:
            participant_row = p_res.data[0]

        h_res = (
            db.table("video_room_participants")
            .select("display_name")
            .eq("room_id", room["id"])
            .eq("role", "host")
            .limit(1)
            .execute()
        )
        if h_res.data:
            host_name = h_res.data[0].get("display_name") or "Host"
    except PostgrestAPIError:
        pass

    is_host = str(room.get("owner_id")) == str(user_id)
    return {
        "room_id": room["id"],
        "meeting_id": room["meeting_id"],
        "room_name": room["room_name"],
        "invite_code": room["invite_code"],
        "title": meeting_title,
        "description": meeting_desc,
        "scheduled_at": scheduled_at,
        "room_status": room["status"],
        "meeting_status": meeting_status,
        "waiting_room_enabled": bool(room.get("waiting_room_enabled", True)),
        "participant_chat_enabled": bool(room.get("participant_chat_enabled", True)),
        "host_display_name": host_name,
        "host_identity": str(room.get("owner_id") or ""),
        "is_host": is_host,
        "participant_id": participant_row.get("id") if participant_row else None,
        "participant_role": participant_row.get("role") if participant_row else None,
        "admission_status": participant_row.get("admission_status")
        if participant_row
        else ("active" if is_host else None),
        "display_name": participant_row.get("display_name")
        if participant_row
        else None,
    }


def join_room_via_invite(
    *,
    db: Any,
    user_id: str,
    invite_code: str,
    display_name: str,
) -> dict[str, Any]:
    """Register or resume caller in video_room_participants with backend-verified role."""
    cleaned_code = invite_code.strip()
    clean_name = display_name.strip()[:80] or "Participant"

    try:
        rpc_res = db.rpc(
            "join_video_room_by_invite",
            {"p_invite_code": cleaned_code, "p_display_name": clean_name},
        ).execute()
        data = rpc_res.data
        if isinstance(data, dict):
            err = data.get("error")
            if err == "not_found":
                raise HTTPException(
                    status_code=404,
                    detail="Invitation link is invalid or the meeting no longer exists.",
                )
            if err == "ended":
                raise HTTPException(
                    status_code=410,
                    detail="This meeting has ended or been cancelled.",
                )
            if err in ("rejected", "removed"):
                raise HTTPException(
                    status_code=403,
                    detail=(
                        "Your request to join this meeting was declined by the host."
                        if err == "rejected"
                        else "You were removed from this meeting by the host."
                    ),
                )
            return data
    except HTTPException:
        raise
    except PostgrestAPIError as exc:
        if not _is_missing_rpc_error(exc):
            raise classify_postgrest_error(exc, "join_video_room_by_invite") from exc

    # Direct fallback if RPC is not installed yet
    ctx = lookup_invite_context(db=db, user_id=user_id, invite_code=cleaned_code)
    if ctx["room_status"] in ("ended", "cancelled") or ctx["meeting_status"] in (
        "completed",
        "cancelled",
    ):
        raise HTTPException(
            status_code=410, detail="This meeting has ended or been cancelled."
        )

    is_host = bool(ctx["is_host"])
    existing_status = ctx.get("admission_status")
    if not is_host and existing_status in ("rejected", "removed"):
        raise HTTPException(
            status_code=403,
            detail="You do not have permission to enter this meeting.",
        )

    role = "host" if is_host else "participant"
    if is_host:
        target_status = "active"
    elif existing_status in ("active", "waiting"):
        target_status = existing_status
    else:
        target_status = "waiting" if ctx["waiting_room_enabled"] else "active"

    try:
        existing_res = (
            db.table("video_room_participants")
            .select("id,display_name,role,admission_status")
            .eq("room_id", ctx["room_id"])
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
        if existing_res.data:
            part_id = existing_res.data[0]["id"]
            if is_host:
                db.table("video_room_participants").update(
                    {"display_name": clean_name, "role": "host", "admission_status": "active"}
                ).eq("id", part_id).execute()
        else:
            ins_res = (
                db.table("video_room_participants")
                .insert(
                    {
                        "room_id": ctx["room_id"],
                        "user_id": user_id,
                        "participant_identity": user_id,
                        "display_name": clean_name,
                        "role": role,
                        "admission_status": target_status,
                    }
                )
                .select("id")
                .single()
                .execute()
            )
            part_id = ins_res.data["id"]
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "video_room_participants") from exc

    return {
        "room_id": ctx["room_id"],
        "meeting_id": ctx["meeting_id"],
        "room_name": ctx["room_name"],
        "meeting_title": ctx["title"],
        "room_status": ctx["room_status"],
        "waiting_room_enabled": ctx["waiting_room_enabled"],
        "participant_chat_enabled": ctx["participant_chat_enabled"],
        "participant_id": part_id,
        "participant_identity": user_id,
        "display_name": clean_name,
        "role": role,
        "admission_status": target_status,
    }


def get_room_status_context(
    *,
    db: Any,
    user_id: str,
    room_id: str,
) -> dict[str, Any]:
    """Fetch current room & participant status for polling / token issuance."""
    try:
        rpc_res = db.rpc(
            "get_video_room_status_for_user", {"p_room_id": room_id}
        ).execute()
        data = rpc_res.data
        if data is None:
            raise HTTPException(status_code=404, detail="Video room not found.")
        if isinstance(data, dict) and data.get("error") == "forbidden":
            raise HTTPException(
                status_code=403, detail="You are not a participant in this room."
            )
        if isinstance(data, dict):
            return data
    except HTTPException:
        raise
    except PostgrestAPIError as exc:
        if not _is_missing_rpc_error(exc):
            raise classify_postgrest_error(exc, "get_video_room_status_for_user") from exc

    # Direct fallback
    try:
        room_res = (
            db.table("video_rooms")
            .select(
                "id,meeting_id,owner_id,room_name,status,waiting_room_enabled,participant_chat_enabled"
            )
            .eq("id", room_id)
            .limit(1)
            .execute()
        )
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "video_rooms") from exc

    if not room_res.data:
        raise HTTPException(status_code=404, detail="Video room not found.")
    room = room_res.data[0]
    is_host = str(room["owner_id"]) == str(user_id)

    part_res = (
        db.table("video_room_participants")
        .select("id,display_name,role,admission_status,participant_identity")
        .eq("room_id", room_id)
        .eq("user_id", user_id)
        .limit(1)
        .execute()
    )
    if not part_res.data and not is_host:
        raise HTTPException(
            status_code=403, detail="You are not a participant in this room."
        )
    part = part_res.data[0] if part_res.data else {}

    meeting_status = "scheduled"
    meeting_title = "Video Meeting"
    try:
        m_res = (
            db.table("meetings")
            .select("title,status")
            .eq("id", room["meeting_id"])
            .limit(1)
            .execute()
        )
        if m_res.data:
            meeting_title = m_res.data[0].get("title") or meeting_title
            meeting_status = m_res.data[0].get("status") or meeting_status
    except PostgrestAPIError:
        pass

    return {
        "room_id": room["id"],
        "meeting_id": room["meeting_id"],
        "room_name": room["room_name"],
        "meeting_title": meeting_title,
        "room_status": room["status"],
        "meeting_status": meeting_status,
        "waiting_room_enabled": bool(room.get("waiting_room_enabled", True)),
        "participant_chat_enabled": bool(room.get("participant_chat_enabled", True)),
        "is_host": is_host,
        "role": "host" if is_host else part.get("role", "participant"),
        "admission_status": "active" if is_host else part.get("admission_status"),
        "display_name": part.get("display_name") or "Participant",
        "participant_identity": part.get("participant_identity") or user_id,
    }


def require_verified_host_room(
    *,
    db: Any,
    user_id: str,
    room_id: str,
) -> dict[str, Any]:
    """Verify caller is the owner/host of the specified video room."""
    try:
        res = (
            db.table("video_rooms")
            .select("id,meeting_id,owner_id,room_name,status,waiting_room_enabled,participant_chat_enabled")
            .eq("id", room_id)
            .limit(1)
            .execute()
        )
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "video_rooms") from exc

    if not res.data:
        raise HTTPException(
            status_code=403,
            detail="Host authorization required or video room not found.",
        )

    room = res.data[0]
    if str(room.get("owner_id")) != str(user_id):
        raise HTTPException(
            status_code=403,
            detail="Only the verified meeting host can perform this action.",
        )
    return room


async def ensure_livekit_room_exists(
    *,
    livekit_http_url: str,
    api_key: str,
    api_secret: str,
    room_name: str,
    clock_offset: int,
) -> None:
    """Create the LiveKit room if it is not currently active on LiveKit Cloud."""
    client = build_livekit_api_client(
        livekit_http_url=livekit_http_url,
        api_key=api_key,
        api_secret=api_secret,
        clock_offset_seconds=clock_offset,
    )
    try:
        await client.room.create_room(livekit_api.CreateRoomRequest(name=room_name))
    except LiveKitServerError as exc:
        logger.error(
            "LiveKit create_room failed: status=%s code=%s message=%s",
            exc.status,
            exc.code,
            exc.message,
        )
        if exc.status == 401:
            raise HTTPException(
                status_code=502,
                detail="LiveKit rejected authentication (HTTP 401). Verify LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET.",
            ) from exc
        raise HTTPException(
            status_code=502,
            detail=f"LiveKit room error (HTTP {exc.status}): {exc.message or exc.code}.",
        ) from exc
    finally:
        await client.aclose()
