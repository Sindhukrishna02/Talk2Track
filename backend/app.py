from ai_intelligence import (
    AIProviderExecutionError,
    AIProviderNotConfiguredError,
    analyze_meeting_transcript,
    analyze_whiteboard_content,
    get_ai_status,
)
from collaboration_service import (
    check_room_lock_before_join,
    close_all_breakout_rooms,
    create_room_breakouts,
    issue_breakout_token,
    list_room_breakouts,
    load_whiteboard_for_room,
    mute_all_participants,
    persist_whiteboard_ai_insights,
    save_whiteboard_for_room,
    set_participant_permissions,
    update_room_controls,
)
from database import (
    build_supabase_http_client,
    create_service_supabase_client,
    supabase,
)
from project_assistant import (
    AssistantTurn,
    ProjectAccessError,
    answer_workspace_question,
)
from reports_service import generate_executive_report
from transcription_service import (
    MAX_AUDIO_UPLOAD_BYTES,
    AudioValidationError,
    TranscriptionExecutionError,
    TranscriptionProviderNotConfiguredError,
    extract_audio_from_mp4,
    format_segments_as_transcript,
    get_transcription_provider,
    get_voice_status,
    normalize_and_validate_audio,
    verify_meeting_ownership,
)
from video_rooms_service import (
    build_livekit_api_client,
    classify_postgrest_error,
    ensure_livekit_room_exists,
    get_room_status_context,
    join_room_via_invite,
    load_and_validate_livekit_config,
    lookup_invite_context,
    mint_participant_livekit_token,
    require_verified_host_room,
)
from contextlib import asynccontextmanager
import asyncio
import errno
import logging
import os
import re
import secrets
import socket
import ssl
import time
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse
from uuid import uuid4

import httpx
import jwt
from dotenv import load_dotenv
from livekit import api as livekit_api
from livekit.api.twirp_client import ServerError as LiveKitServerError
from postgrest.exceptions import APIError as PostgrestAPIError
from supabase import create_client
from supabase.lib.client_options import SyncClientOptions
from supabase_auth.errors import AuthApiError, AuthRetryableError

from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from egress_service import (
    EGRESS_STATUS_MAP,
    create_s3_presigned_get_url,
    download_egress_mp4_bytes,
    extract_egress_file_metadata,
    get_egress_capability_status,
    start_room_egress_recording,
    stop_room_egress_recording,
    sync_pending_egress_rows,
    sync_room_egress_status,
)
from notifications_service import (
    get_notification_capabilities,
    get_user_preferences,
    reminder_scheduler_loop,
    scan_user_due_reminders,
)
from tasks_service import (
    add_task_comment,
    assign_workspace_task,
    handle_task_event_notifications,
    list_accessible_tasks,
    list_task_comments_and_activity,
    list_workspace_assignees,
    resolve_accessible_task,
    update_accessible_task_status,
)

logger = logging.getLogger("talk2track.api")
BACKEND_ENV_FILE = Path(__file__).resolve().parent / ".env"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    stop_event = asyncio.Event()
    scheduler_task: asyncio.Task[None] | None = None
    scheduler_flag = os.getenv("ENABLE_REMINDER_SCHEDULER", "true").strip().lower()
    scheduler_enabled = scheduler_flag not in ("false", "0", "no", "off")
    if scheduler_enabled and os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip():
        scheduler_task = asyncio.create_task(reminder_scheduler_loop(stop_event))
    try:
        yield
    finally:
        stop_event.set()
        if scheduler_task is not None:
            scheduler_task.cancel()
            try:
                await scheduler_task
            except asyncio.CancelledError:
                pass


def _resolve_cors_origins() -> list[str]:
    origins = {"http://localhost:3000", "http://127.0.0.1:3000"}
    frontend_url = os.getenv("FRONTEND_URL", "").strip().rstrip("/")
    if frontend_url:
        origins.add(frontend_url)
    extra = os.getenv("ALLOWED_ORIGINS", "")
    for item in extra.split(","):
        cleaned = item.strip().rstrip("/")
        if cleaned:
            origins.add(cleaned)
    return sorted(origins)


app = FastAPI(
    title="Talk2Track API",
    description="Meeting and project intelligence platform",
    version="1.0.0",
    lifespan=lifespan,
)

# Allow configured Next.js frontend origins to communicate with this API.
app.add_middleware(
    CORSMiddleware,
    allow_origins=_resolve_cors_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# Temporary in-memory storage.
# We will replace this with Supabase persistence.
meetings = []


class MeetingCreate(BaseModel):
    title: str = Field(min_length=1, max_length=150)
    description: str = Field(default="", max_length=1000)

class VideoRoomCreate(BaseModel):
    title: str = Field(min_length=1, max_length=150)
    description: str = Field(default="", max_length=1000)
    waiting_room_enabled: bool = True
    participant_chat_enabled: bool = True


class VideoRoomJoinRequest(BaseModel):
    display_name: str = Field(default="", max_length=80)


class TranscriptAnalyzeRequest(BaseModel):
    meeting_id: str = Field(min_length=1, max_length=100)
    meeting_title: str | None = Field(default=None, max_length=200)
    project_name: str | None = Field(default=None, max_length=200)
    meeting_date: str | None = Field(default=None, max_length=64)
    transcript: str = Field(min_length=1, max_length=120000)


class AssistantChatRequest(BaseModel):
    question: str = Field(min_length=1, max_length=2000)
    project_id: str | None = Field(default=None, max_length=100)
    history: list[AssistantTurn] = Field(default_factory=list, max_length=12)


class ExecutiveReportRequest(BaseModel):
    project_id: str | None = Field(default=None, max_length=100)


def _is_connection_failure(exc: BaseException) -> bool:
    """Return True when the exception chain indicates a failed TCP/DNS/TLS connection."""
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if isinstance(
            cur,
            (
                httpx.ConnectError,
                httpx.ConnectTimeout,
                socket.gaierror,
                ssl.SSLError,
            ),
        ):
            return True
        if isinstance(cur, OSError) and cur.errno in (
            errno.ECONNREFUSED,
            errno.ENETUNREACH,
            errno.EHOSTUNREACH,
            errno.ENETDOWN,
        ):
            return True
        cur = cur.__cause__ or cur.__context__
    return isinstance(exc, AuthRetryableError) and getattr(exc, "status", None) == 0


def _sanitize_diagnostic_text(value: Any, max_len: int = 160) -> str | None:
    """Redact credentials, tokens, headers, and URLs from diagnostic text."""
    if value is None:
        return None
    try:
        text = " ".join(str(value).split())
    except Exception:
        return "<unprintable>"
    if not text:
        return None

    text = re.sub(
        r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?",
        "[REDACTED_JWT]",
        text,
    )
    text = re.sub(r"(?i)\bBearer\s+[^\s'\"},\]]+", "Bearer [REDACTED]", text)
    text = re.sub(
        r"\b(?:sb_(?:publishable|secret)_[A-Za-z0-9_-]+|sbp_[A-Za-z0-9_-]+|AIza[0-9A-Za-z_-]{16,})\b",
        "[REDACTED_KEY]",
        text,
    )
    text = re.sub(
        r"(?i)([A-Za-z0-9_-]*?(?:apikey|api_key|api-key|authorization|secret|token|password|credential|signature))(['\"]?\s*[:=]\s*['\"]?)(?:(?:Bearer|Basic)\s+)?(?:\[[^\]]+\]|[^\s,;'\"},\]]+)",
        r"\1\2[REDACTED]",
        text,
    )
    text = re.sub(r"(?i)(?:https?|wss?)://[^\s'\"]+", "[REDACTED_URL]", text)

    env_secrets: list[str] = []
    for env_name in (
        "SUPABASE_KEY",
        "SUPABASE_SERVICE_ROLE_KEY",
        "SUPABASE_URL",
        "LIVEKIT_API_SECRET",
        "LIVEKIT_API_KEY",
        "LIVEKIT_URL",
        "GEMINI_API_KEY",
        "EGRESS_S3_SECRET",
        "EGRESS_S3_ACCESS_KEY",
        "EGRESS_S3_ENDPOINT",
        "RESEND_API_KEY",
    ):
        secret_val = (os.getenv(env_name) or "").strip()
        if len(secret_val) >= 8:
            env_secrets.append(secret_val)
            try:
                parsed_host = urlparse(secret_val).hostname
            except ValueError:
                parsed_host = None
            if parsed_host and len(parsed_host) >= 8:
                env_secrets.append(parsed_host)

    for secret_val in sorted(set(env_secrets), key=len, reverse=True):
        text = text.replace(secret_val, "[REDACTED]")
    text = text.replace('"', "'")
    if len(text) > max_len:
        text = text[: max_len - 3].rstrip() + "..."
    return text or None


def _parse_http_status_from_api_code(raw_code: Any) -> int | None:
    """Return HTTP status only for 3-digit HTTP codes, excluding SQLSTATE/PostgREST codes."""
    if isinstance(raw_code, int) and not isinstance(raw_code, bool) and 100 <= raw_code <= 599:
        return raw_code
    if isinstance(raw_code, str):
        cleaned = raw_code.strip()
        if len(cleaned) == 3 and cleaned.isdigit():
            val = int(cleaned)
            if 100 <= val <= 599:
                return val
    return None


def _extract_transport_diagnostics(exc: BaseException) -> dict[str, Any]:
    """Extract safe, secret-free diagnostic fields for transport and PostgREST API errors."""
    chain: list[str] = []
    seen: set[int] = set()
    cur: BaseException | None = exc
    category = "unknown"
    err_no: int | None = None
    http_status: Any = getattr(exc, "status", None)
    if http_status is None:
        http_status = getattr(exc, "status_code", None)
    api_code: str | None = None
    api_message: str | None = None
    api_details: str | None = None
    api_hint: str | None = None

    while cur is not None and id(cur) not in seen and len(chain) < 6:
        seen.add(id(cur))
        chain.append(type(cur).__name__)

        if isinstance(cur, PostgrestAPIError):
            if category == "unknown":
                category = "postgrest_api"
            raw_code = getattr(cur, "code", None)
            if api_code is None and raw_code is not None:
                api_code = _sanitize_diagnostic_text(raw_code, max_len=48)
            if http_status is None:
                cur_status = getattr(cur, "status", None)
                if cur_status is None:
                    cur_status = getattr(cur, "status_code", None)
                if cur_status is not None:
                    http_status = cur_status
                else:
                    http_status = _parse_http_status_from_api_code(raw_code)
            if api_message is None:
                api_message = _sanitize_diagnostic_text(getattr(cur, "message", None))
            if api_details is None:
                api_details = _sanitize_diagnostic_text(getattr(cur, "details", None))
            if api_hint is None:
                api_hint = _sanitize_diagnostic_text(getattr(cur, "hint", None))

        if category in ("unknown", "connect_error"):
            if isinstance(cur, socket.gaierror):
                category = "dns"
                err_no = cur.errno
            elif isinstance(cur, ssl.SSLError):
                category = "tls"
                err_no = cur.errno
            elif isinstance(
                cur,
                (
                    httpx.ConnectTimeout,
                    httpx.ReadTimeout,
                    httpx.WriteTimeout,
                    httpx.PoolTimeout,
                    TimeoutError,
                    socket.timeout,
                ),
            ):
                category = "timeout"
            elif isinstance(cur, httpx.RemoteProtocolError):
                category = "protocol"
            elif isinstance(cur, OSError) and cur.errno is not None:
                err_no = cur.errno
                if cur.errno == errno.ECONNREFUSED:
                    category = "refused"
                elif cur.errno in (errno.ENETUNREACH, errno.EHOSTUNREACH, errno.ENETDOWN):
                    category = "network_unreachable"
            elif category == "unknown" and isinstance(cur, httpx.ConnectError):
                category = "connect_error"
            elif category == "unknown" and isinstance(cur, AuthRetryableError):
                status_val = getattr(cur, "status", None)
                if isinstance(status_val, int) and status_val >= 500:
                    category = "upstream_http"

        cur = cur.__cause__ or cur.__context__

    dns_info = ""
    raw_url = (os.getenv("SUPABASE_URL") or "").strip()
    try:
        host = urlparse(raw_url).hostname if raw_url else None
    except ValueError:
        host = None
    if host:
        try:
            infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
            v4_count = sum(1 for item in infos if item[0] == socket.AF_INET)
            v6_count = sum(1 for item in infos if item[0] == socket.AF_INET6)
            dns_info = f"dns_v4={v4_count},dns_v6={v6_count}"
        except OSError as dns_exc:
            dns_info = f"dns_err={type(dns_exc).__name__}(errno={dns_exc.errno})"

    return {
        "category": category,
        "chain": "->".join(chain),
        "errno": err_no,
        "status": http_status,
        "api_code": api_code,
        "api_message": api_message,
        "api_details": api_details,
        "api_hint": api_hint,
        "dns_info": dns_info,
    }


def _classify_transport_error(exc: BaseException) -> str:
    """Produce a safe, secret-free diagnostic summary for transport/API errors."""
    diag = _extract_transport_diagnostics(exc)
    parts = [
        f"category={diag['category']}",
        f"chain={diag['chain']}",
        f"errno={diag['errno']}",
        f"status={diag['status']}",
    ]
    if diag["api_code"] is not None:
        parts.append(f"api_code={diag['api_code']}")
    if diag["api_message"] is not None:
        parts.append(f'api_message="{diag["api_message"]}"')
    if diag["api_details"] is not None:
        parts.append(f'api_details="{diag["api_details"]}"')
    if diag["api_hint"] is not None:
        parts.append(f'api_hint="{diag["api_hint"]}"')
    if diag["dns_info"]:
        parts.append(diag["dns_info"])
    return " ".join(parts)


def _verify_supabase_jwt(token: str):
    if supabase is None:
        raise HTTPException(
            status_code=503,
            detail="Supabase credentials are missing on the backend.",
        )

    try:
        return supabase.auth.get_user(token)
    except AuthApiError as exc:
        raise HTTPException(
            status_code=401,
            detail="Your session has expired or is invalid. Please sign in again.",
        ) from exc
    except (AuthRetryableError, httpx.HTTPError, RuntimeError) as exc:
        use_ipv4_fallback = _is_connection_failure(exc)
        logger.warning(
            "Transient error verifying Supabase session (%s); retrying with %s HTTP/1.1 client (%s)",
            type(exc).__name__,
            "IPv4" if use_ipv4_fallback else "fresh",
            _classify_transport_error(exc),
        )
        supabase_url = (os.getenv("SUPABASE_URL") or "").strip().rstrip("/")
        supabase_key = (os.getenv("SUPABASE_KEY") or "").strip()
        if supabase_url and supabase_key:
            retry_http = build_supabase_http_client(force_ipv4=use_ipv4_fallback)
            try:
                fresh_client = create_client(
                    supabase_url,
                    supabase_key,
                    options=SyncClientOptions(httpx_client=retry_http),
                )
                return fresh_client.auth.get_user(token)
            except AuthApiError as retry_auth_exc:
                raise HTTPException(
                    status_code=401,
                    detail="Your session has expired or is invalid. Please sign in again.",
                ) from retry_auth_exc
            except (AuthRetryableError, httpx.HTTPError, RuntimeError) as retry_net_exc:
                logger.warning(
                    "Supabase auth verification retry failed (%s; %s)",
                    type(retry_net_exc).__name__,
                    _classify_transport_error(retry_net_exc),
                )
                raise HTTPException(
                    status_code=503,
                    detail="Temporary error reaching Supabase authentication service. Please try again.",
                ) from retry_net_exc
            except Exception as retry_exc:
                logger.warning(
                    "Unexpected Supabase auth verification retry error (%s)",
                    type(retry_exc).__name__,
                )
                raise HTTPException(
                    status_code=401,
                    detail="Unable to verify user session with Supabase.",
                ) from retry_exc
            finally:
                retry_http.close()

        raise HTTPException(
            status_code=503,
            detail="Temporary error reaching Supabase authentication service. Please try again.",
        ) from exc


def _require_authenticated_user(authorization: str | None) -> tuple[str, str, dict[str, Any]]:
    if supabase is None:
        raise HTTPException(
            status_code=503,
            detail="Supabase credentials are missing on the backend.",
        )

    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(
            status_code=401,
            detail="Missing or invalid Authorization Bearer token.",
        )

    token = authorization[7:].strip()
    if not token:
        raise HTTPException(
            status_code=401,
            detail="Authentication token is empty.",
        )

    try:
        user_response = _verify_supabase_jwt(token)
        if not user_response or not user_response.user:
            raise HTTPException(status_code=401, detail="Invalid or expired user session.")
        user = user_response.user
        return token, user.id, {
            "email": getattr(user, "email", None),
            "full_name": (getattr(user, "user_metadata", None) or {}).get("full_name"),
        }
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("Unexpected error in _require_authenticated_user (%s)", type(exc).__name__)
        raise HTTPException(
            status_code=401,
            detail="Unable to verify user session with Supabase.",
        ) from exc
def _get_user_supabase_client(access_token: str):
    supabase_url = (os.getenv("SUPABASE_URL") or "").strip().rstrip("/")
    supabase_key = (os.getenv("SUPABASE_KEY") or "").strip()

    if not supabase_url or not supabase_key:
        raise HTTPException(
            status_code=503,
            detail="Supabase configuration is missing.",
        )

    http_client = build_supabase_http_client()
    try:
        client = create_client(
            supabase_url,
            supabase_key,
            options=SyncClientOptions(
                httpx_client=http_client,
                headers={"Authorization": f"Bearer {access_token}"},
            ),
        )
        client.postgrest.auth(access_token)
        return client
    except Exception as exc:
        http_client.close()
        raise HTTPException(
            status_code=503,
            detail="Unable to initialize authenticated database access.",
        ) from exc
    


@app.get("/")
def root():
    return {
        "message": "Welcome to Talk2Track API",
        "status": "running",
        "version": "1.0.0",
    }


@app.get("/api/health")
def health_check():
    return {
        "status": "healthy",
        "service": "Talk2Track Backend",
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


@app.get("/api")
def api_info():
    return {
        "application": "Talk2Track",
        "tagline": "From Meeting Conversations to Project Intelligence",
        "features": [
            "Meeting Management",
            "AI Meeting Intelligence",
            "Project Tracking",
            "Action Items",
        ],
    }


@app.post("/api/meetings", status_code=201)
def create_meeting(
    meeting: MeetingCreate,
    authorization: str | None = Header(default=None),
):
    _, user_id, _ = _require_authenticated_user(authorization)
    title = meeting.title.strip()

    if not title:
        raise HTTPException(
            status_code=422,
            detail="Meeting title cannot be empty.",
        )

    new_meeting = {
        "id": str(uuid4()),
        "owner_id": user_id,
        "title": title,
        "description": meeting.description,
        "status": "scheduled",
        "created_at": datetime.now(timezone.utc).isoformat(),
    }

    meetings.append(new_meeting)

    return {
        "message": "Meeting created successfully",
        "meeting": new_meeting,
    }


@app.get("/api/meetings")
def get_meetings(authorization: str | None = Header(default=None)):
    _, user_id, _ = _require_authenticated_user(authorization)
    user_meetings = [m for m in meetings if m.get("owner_id") == user_id]
    return {
        "total": len(user_meetings),
        "meetings": user_meetings,
    }
@app.get("/api/supabase-health")
def supabase_health():
    if supabase is None:
        raise HTTPException(
            status_code=503,
            detail="Supabase credentials are missing."
        )

    try:
        supabase.table("profiles").select("id").limit(1).execute()

        return {
            "status": "connected",
            "service": "Talk2Track Supabase Database"
        }

    except Exception as error:
        reported_error: BaseException = error
        if _is_connection_failure(error):
            logger.warning(
                "Supabase health check connection failed (%s); trying IPv4 HTTP/1.1 fallback",
                _classify_transport_error(error),
            )
            supabase_url = (os.getenv("SUPABASE_URL") or "").strip().rstrip("/")
            supabase_key = (os.getenv("SUPABASE_KEY") or "").strip()
            if supabase_url and supabase_key:
                fallback_http = build_supabase_http_client(force_ipv4=True)
                try:
                    fallback_client = create_client(
                        supabase_url,
                        supabase_key,
                        options=SyncClientOptions(httpx_client=fallback_http),
                    )
                    fallback_client.table("profiles").select("id").limit(1).execute()
                    logger.warning(
                        "Supabase health check recovered via IPv4 HTTP/1.1 fallback"
                    )
                    return {
                        "status": "connected",
                        "service": "Talk2Track Supabase Database",
                    }
                except Exception as fallback_error:
                    reported_error = fallback_error
                    logger.warning(
                        "Supabase health check failed after IPv4 fallback: %s (%s)",
                        type(fallback_error).__name__,
                        _classify_transport_error(fallback_error),
                    )
                finally:
                    fallback_http.close()
        else:
            logger.warning(
                "Supabase health check failed: %s (%s)",
                type(error).__name__,
                _classify_transport_error(error),
            )

        diag = _extract_transport_diagnostics(reported_error)
        return JSONResponse(
            status_code=503,
            content={
                "detail": "Supabase connection check failed.",
                "diagnostics": {
                    "category": diag["category"],
                    "api_code": diag["api_code"],
                    "status": diag["status"],
                    "api_message": diag["api_message"],
                    "api_details": diag["api_details"],
                    "api_hint": diag["api_hint"],
                },
            },
        )


@app.get("/api/ai/status")
def ai_status():
    return get_ai_status()


@app.post("/api/ai/analyze-transcript")
async def analyze_transcript_endpoint(
    payload: TranscriptAnalyzeRequest,
    authorization: str | None = Header(default=None),
):
    _require_authenticated_user(authorization)

    cleaned_transcript = payload.transcript.strip()
    word_count = len(cleaned_transcript.split())
    if len(cleaned_transcript) < 20 or word_count < 3:
        raise HTTPException(
            status_code=422,
            detail="Transcript is too short. Please provide at least a few sentences of meeting discussion.",
        )

    try:
        analysis, provider_cfg = await analyze_meeting_transcript(
            transcript=cleaned_transcript,
            meeting_title=payload.meeting_title,
            project_name=payload.project_name,
            meeting_date=payload.meeting_date,
        )
    except AIProviderNotConfiguredError as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "ai_provider_not_configured",
                "message": str(exc),
            },
        ) from exc
    except AIProviderExecutionError as exc:
        raise HTTPException(
            status_code=502,
            detail={
                "code": "ai_provider_error",
                "message": str(exc),
            },
        ) from exc

    return {
        "provider": provider_cfg.provider,
        "model": provider_cfg.model,
        "word_count": word_count,
        "analysis": analysis.model_dump(),
    }



@app.get("/api/voice/status")
def voice_status():
    return get_voice_status()


@app.post("/api/voice/transcribe")
async def transcribe_audio_endpoint(
    file: UploadFile = File(...),
    meeting_id: str = Form(..., min_length=1, max_length=100),
    language: str = Form(default="en-US", max_length=32),
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)

    cleaned_meeting_id = meeting_id.strip()
    if not cleaned_meeting_id:
        raise HTTPException(status_code=422, detail="meeting_id is required.")

    try:
        meeting_row = await verify_meeting_ownership(
            access_token=token,
            user_id=user_id,
            meeting_id=cleaned_meeting_id,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except TranscriptionProviderNotConfiguredError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc

    # Read up to MAX_AUDIO_UPLOAD_BYTES + 1 to enforce size limit without unbounded memory use.
    audio_bytes = await file.read(MAX_AUDIO_UPLOAD_BYTES + 1)
    try:
        mime_type = normalize_and_validate_audio(
            filename=file.filename,
            content_type=file.content_type,
            size_bytes=len(audio_bytes),
        )
    except AudioValidationError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    finally:
        await file.close()

    try:
        provider = get_transcription_provider()
        result = await provider.transcribe_audio(
            audio_bytes=audio_bytes,
            mime_type=mime_type,
            language=(language or "en-US").strip() or "en-US",
            meeting_title=str(meeting_row.get("title") or "") or None,
        )
        return result.model_dump()
    except TranscriptionProviderNotConfiguredError as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "transcription_provider_not_configured",
                "message": str(exc),
            },
        ) from exc
    except TranscriptionExecutionError as exc:
        raise HTTPException(
            status_code=502,
            detail={
                "code": "transcription_provider_error",
                "message": str(exc),
            },
        ) from exc


@app.post("/api/reports/executive-summary")
async def executive_report_endpoint(
    payload: ExecutiveReportRequest,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)

    try:
        return await generate_executive_report(
            access_token=token,
            user_id=user_id,
            project_id=payload.project_id,
        )
    except AIProviderNotConfiguredError as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "ai_provider_not_configured",
                "message": str(exc),
            },
        ) from exc
    except AIProviderExecutionError as exc:
        raise HTTPException(
            status_code=502,
            detail={
                "code": "ai_provider_error",
                "message": str(exc),
            },
        ) from exc


@app.post("/api/assistant/chat")
async def assistant_chat_endpoint(
    payload: AssistantChatRequest,
    authorization: str | None = Header(default=None),
):
    token, user_id, user_meta = _require_authenticated_user(authorization)

    cleaned_question = payload.question.strip()
    if not cleaned_question:
        raise HTTPException(
            status_code=422,
            detail="Question cannot be empty.",
        )

    try:
        return await answer_workspace_question(
            access_token=token,
            user_id=user_id,
            user_email=user_meta.get("email"),
            user_name=user_meta.get("full_name"),
            question=cleaned_question,
            project_id=payload.project_id,
            history=payload.history,
        )
    except ProjectAccessError as exc:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "project_access_denied",
                "message": str(exc),
            },
        ) from exc
    except AIProviderNotConfiguredError as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "ai_provider_not_configured",
                "message": str(exc),
            },
        ) from exc
    except AIProviderExecutionError as exc:
        raise HTTPException(
            status_code=502,
            detail={
                "code": "ai_provider_error",
                "message": str(exc),
            },
        ) from exc

def _is_masked_or_placeholder(value: str) -> bool:
    if not value:
        return True
    if any(ch in value for ch in ("•", "\u2022", "*")):
        return True
    lowered = value.lower()
    return lowered.startswith("your_") or lowered in {"changeme", "placeholder"}


def _sign_livekit_jwt_with_clock_offset(
    raw_jwt: str,
    api_secret: str,
    clock_offset_seconds: int,
    ttl_seconds: int = 3600,
) -> str:
    """Shift nbf/exp to server time when the local machine clock is ahead of LiveKit Cloud."""
    if abs(clock_offset_seconds) <= 30:
        return raw_jwt
    claims = jwt.decode(raw_jwt, options={"verify_signature": False})
    server_now = int(time.time()) + clock_offset_seconds
    claims["nbf"] = server_now - 15
    claims["exp"] = server_now + ttl_seconds
    return jwt.encode(claims, api_secret, algorithm="HS256")


async def _detect_livekit_clock_offset(livekit_http_url: str) -> int:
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


def _classify_postgrest_error(exc: PostgrestAPIError, table: str) -> HTTPException:
    code = str(getattr(exc, "code", "") or "").upper()
    message = str(getattr(exc, "message", "") or "Database operation failed.")
    if code == "42501":
        return HTTPException(
            status_code=403,
            detail=(
                f"Database permission denied (42501) while writing to '{table}'. "
                "Verify Supabase RLS policies and authenticated table grants."
            ),
        )
    if code in ("42P01", "PGRST205"):
        return HTTPException(
            status_code=503,
            detail=(
                f"Required table '{table}' is missing in Supabase ({code}). "
                "Apply the video conferencing SQL migration in Supabase SQL Editor."
            ),
        )
    if code in ("23502", "23503", "23505", "22P02"):
        return HTTPException(
            status_code=422,
            detail=f"Database constraint error ({code}) on '{table}': {message}",
        )
    return HTTPException(
        status_code=502,
        detail=f"Supabase error ({code or 'unknown'}) on '{table}': {message}",
    )


@app.post("/api/video-rooms")
async def create_video_room_endpoint(
    payload: VideoRoomCreate,
    request: Request,
    authorization: str | None = Header(default=None),
):
    token, user_id, user_meta = _require_authenticated_user(authorization)

    title = payload.title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="Meeting title cannot be empty.")

    if BACKEND_ENV_FILE.exists():
        load_dotenv(dotenv_path=BACKEND_ENV_FILE, override=True)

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

    if _is_masked_or_placeholder(livekit_api_key) or _is_masked_or_placeholder(
        livekit_api_secret
    ):
        raise HTTPException(
            status_code=503,
            detail=(
                "LIVEKIT_API_KEY or LIVEKIT_API_SECRET in backend/.env contains masked/placeholder "
                "characters (such as '•'). Copy the unmasked credentials from LiveKit Cloud and restart the backend."
            ),
        )

    db = _get_user_supabase_client(token)

    meeting_id: str | None = None
    room_id: str | None = None
    participant_created = False
    livekit_room_created = False
    livekit_client: livekit_api.LiveKitAPI | None = None

    invite_code = secrets.token_urlsafe(24)
    room_name = f"t2t-{uuid4().hex}"

    display_name = (
        user_meta.get("full_name")
        or (user_meta.get("email") or "").split("@")[0]
        or "Host"
    )

    configured_frontend = os.getenv("FRONTEND_URL", "").strip().rstrip("/")
    origin_hdr = (request.headers.get("origin") or "").strip().rstrip("/")
    allowed_origins = {"http://localhost:3000", "http://127.0.0.1:3000"}
    frontend_url = (
        configured_frontend
        or (origin_hdr if origin_hdr in allowed_origins else "http://localhost:3000")
    )

    invite_url = f"{frontend_url}/join/{invite_code}"
    meeting_link = f"/join/{invite_code}"

    livekit_http_url = (
        livekit_url
        .replace("wss://", "https://", 1)
        .replace("ws://", "http://", 1)
    )

    try:
        # 1. Create the main meeting record.
        try:
            meeting_response = (
                db.table("meetings")
                .insert({
                    "owner_id": user_id,
                    "title": title,
                    "description": payload.description.strip(),
                    "scheduled_at": datetime.now(timezone.utc).isoformat(),
                    "status": "scheduled",
                    "meeting_link": meeting_link,
                })
                .select("id")
                .single()
                .execute()
            )
        except PostgrestAPIError as exc:
            logger.exception("Supabase error inserting meeting for user %s", user_id)
            raise _classify_postgrest_error(exc, "meetings") from exc

        if not meeting_response.data or "id" not in meeting_response.data:
            raise HTTPException(
                status_code=502,
                detail="Supabase did not return an id when creating the meeting record.",
            )
        meeting_id = meeting_response.data["id"]

        # 2. Create the video-room record.
        try:
            room_response = (
                db.table("video_rooms")
                .insert({
                    "meeting_id": meeting_id,
                    "owner_id": user_id,
                    "room_name": room_name,
                    "invite_code": invite_code,
                    "status": "scheduled",
                    "waiting_room_enabled": payload.waiting_room_enabled,
                    "participant_chat_enabled": payload.participant_chat_enabled,
                })
                .select("id")
                .single()
                .execute()
            )
        except PostgrestAPIError as exc:
            logger.exception("Supabase error inserting video_rooms for user %s", user_id)
            raise _classify_postgrest_error(exc, "video_rooms") from exc

        if not room_response.data or "id" not in room_response.data:
            raise HTTPException(
                status_code=502,
                detail="Supabase did not return an id when creating the video room record.",
            )
        room_id = room_response.data["id"]

        # 3. Register the creator as the active host.
        try:
            db.table("video_room_participants").insert({
                "room_id": room_id,
                "user_id": user_id,
                "participant_identity": user_id,
                "display_name": display_name,
                "role": "host",
                "admission_status": "active",
            }).execute()
            participant_created = True
        except PostgrestAPIError as exc:
            logger.exception(
                "Supabase error inserting host participant for room %s", room_id
            )
            raise _classify_postgrest_error(exc, "video_room_participants") from exc

        # 4. Detect any clock skew against LiveKit Cloud and mint tokens safely.
        clock_offset = await _detect_livekit_clock_offset(livekit_http_url)

        raw_host_token = (
            livekit_api.AccessToken(
                livekit_api_key,
                livekit_api_secret,
            )
            .with_identity(user_id)
            .with_name(display_name)
            .with_grants(
                livekit_api.VideoGrants(
                    room_join=True,
                    room=room_name,
                    room_admin=True,
                    can_publish=True,
                    can_subscribe=True,
                    can_publish_data=True,
                )
            )
            .with_ttl(timedelta(hours=1))
            .to_jwt()
        )
        host_token = _sign_livekit_jwt_with_clock_offset(
            raw_host_token,
            livekit_api_secret,
            clock_offset,
            ttl_seconds=3600,
        )

        async def _server_token_provider(claims: Any) -> str:
            tok = livekit_api.AccessToken(livekit_api_key, livekit_api_secret)
            if getattr(claims, "video", None):
                tok.with_grants(claims.video)
            if getattr(claims, "sip", None):
                tok.with_sip_grants(claims.sip)
            return _sign_livekit_jwt_with_clock_offset(
                tok.to_jwt(),
                livekit_api_secret,
                clock_offset,
                ttl_seconds=300,
            )

        # 5. Create the actual LiveKit room.
        livekit_client = livekit_api.LiveKitAPI(
            url=livekit_http_url,
            token_provider=_server_token_provider,
        )

        try:
            await livekit_client.room.create_room(
                livekit_api.CreateRoomRequest(name=room_name)
            )
            livekit_room_created = True
        except LiveKitServerError as exc:
            logger.error(
                "LiveKit room creation failed: status=%s code=%s message=%s",
                exc.status,
                exc.code,
                exc.message,
            )
            if exc.status == 401:
                raise HTTPException(
                    status_code=502,
                    detail=(
                        "LiveKit rejected authentication (HTTP 401: invalid token). "
                        "Verify that LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET in backend/.env "
                        "match your LiveKit Cloud project."
                    ),
                ) from exc
            raise HTTPException(
                status_code=502,
                detail=(
                    f"LiveKit room creation failed (HTTP {exc.status}): "
                    f"{exc.message or exc.code or 'unknown error'}."
                ),
            ) from exc

        return {
            "success": True,
            "message": "Video meeting created successfully.",
            "meeting_id": meeting_id,
            "room_id": room_id,
            "room_name": room_name,
            "invite_code": invite_code,
            "invite_url": invite_url,
            "livekit_url": livekit_url,
            "token": host_token,
            "role": "host",
        }

    except HTTPException:
        # Roll back any created Supabase/LiveKit resources before propagating HTTPException.
        await _rollback_video_room(
            db=db,
            user_id=user_id,
            meeting_id=meeting_id,
            room_id=room_id,
            participant_created=participant_created,
            livekit_client=livekit_client,
            room_name=room_name,
            livekit_room_created=livekit_room_created,
        )
        raise

    except Exception as exc:
        logger.exception("Unexpected error creating video meeting for user %s", user_id)
        await _rollback_video_room(
            db=db,
            user_id=user_id,
            meeting_id=meeting_id,
            room_id=room_id,
            participant_created=participant_created,
            livekit_client=livekit_client,
            room_name=room_name,
            livekit_room_created=livekit_room_created,
        )
        raise HTTPException(
            status_code=502,
            detail=f"Unable to create the video meeting ({type(exc).__name__}).",
        ) from exc

    finally:
        if livekit_client is not None:
            try:
                await livekit_client.aclose()
            except Exception:
                pass


async def _rollback_video_room(
    *,
    db: Any,
    user_id: str,
    meeting_id: str | None,
    room_id: str | None,
    participant_created: bool,
    livekit_client: livekit_api.LiveKitAPI | None,
    room_name: str,
    livekit_room_created: bool,
) -> None:
    """Clean up partially created records in reverse dependency order."""
    if livekit_room_created and livekit_client is not None:
        try:
            await livekit_client.room.delete_room(
                livekit_api.DeleteRoomRequest(room=room_name)
            )
        except Exception:
            logger.warning("Failed to roll back LiveKit room %s", room_name)

    try:
        if participant_created and room_id:
            db.table("video_room_participants").delete().eq(
                "room_id", room_id
            ).eq("user_id", user_id).execute()

        if room_id:
            db.table("video_rooms").delete().eq("id", room_id).eq(
                "owner_id", user_id
            ).execute()

        if meeting_id:
            db.table("meetings").delete().eq("id", meeting_id).eq(
                "owner_id", user_id
            ).execute()
    except Exception:
        logger.exception("Failed to roll back Supabase records for meeting %s", meeting_id)


@app.get("/api/video-rooms/invite/{invite_code}")
async def get_video_room_invite_endpoint(
    invite_code: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return lookup_invite_context(db=db, user_id=user_id, invite_code=invite_code)


@app.post("/api/video-rooms/invite/{invite_code}/join")
async def join_video_room_endpoint(
    invite_code: str,
    payload: VideoRoomJoinRequest,
    authorization: str | None = Header(default=None),
):
    token, user_id, user_meta = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)

    fallback_name = (
        user_meta.get("full_name")
        or (user_meta.get("email") or "").split("@")[0]
        or "Participant"
    )
    requested_name = payload.display_name.strip() or fallback_name

    check_room_lock_before_join(db=db, invite_code=invite_code, user_id=user_id)

    joined = join_room_via_invite(
        db=db,
        user_id=user_id,
        invite_code=invite_code,
        display_name=requested_name,
    )

    admission_status = joined.get("admission_status")
    role = joined.get("role") or "participant"
    is_host = role == "host"

    if admission_status != "active":
        return {
            "joined": False,
            "room_id": joined["room_id"],
            "meeting_id": joined["meeting_id"],
            "room_name": joined["room_name"],
            "meeting_title": joined.get("meeting_title") or "Video Meeting",
            "room_status": joined.get("room_status") or "scheduled",
            "waiting_room_enabled": bool(joined.get("waiting_room_enabled", True)),
            "participant_chat_enabled": bool(
                joined.get("participant_chat_enabled", True)
            ),
            "participant_id": joined.get("participant_id"),
            "participant_identity": joined.get("participant_identity") or user_id,
            "display_name": joined.get("display_name") or requested_name,
            "role": role,
            "admission_status": admission_status or "waiting",
            "livekit_url": None,
            "token": None,
        }

    livekit_url, livekit_http_url, lk_key, lk_secret = load_and_validate_livekit_config()
    clock_offset = await _detect_livekit_clock_offset(livekit_http_url)

    await ensure_livekit_room_exists(
        livekit_http_url=livekit_http_url,
        api_key=lk_key,
        api_secret=lk_secret,
        room_name=joined["room_name"],
        clock_offset=clock_offset,
    )

    lk_token = mint_participant_livekit_token(
        api_key=lk_key,
        api_secret=lk_secret,
        room_name=joined["room_name"],
        identity=str(joined.get("participant_identity") or user_id),
        display_name=str(joined.get("display_name") or requested_name),
        is_host=is_host,
        participant_chat_enabled=bool(joined.get("participant_chat_enabled", True)),
        clock_offset_seconds=clock_offset,
    )

    return {
        "joined": True,
        "room_id": joined["room_id"],
        "meeting_id": joined["meeting_id"],
        "room_name": joined["room_name"],
        "meeting_title": joined.get("meeting_title") or "Video Meeting",
        "room_status": joined.get("room_status") or "scheduled",
        "waiting_room_enabled": bool(joined.get("waiting_room_enabled", True)),
        "participant_chat_enabled": bool(joined.get("participant_chat_enabled", True)),
        "participant_id": joined.get("participant_id"),
        "participant_identity": joined.get("participant_identity") or user_id,
        "display_name": joined.get("display_name") or requested_name,
        "role": role,
        "admission_status": "active",
        "livekit_url": livekit_url,
        "token": lk_token,
    }


@app.get("/api/video-rooms/{room_id}/status")
async def video_room_status_endpoint(
    room_id: str,
    issue_token: bool = False,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    ctx = get_room_status_context(db=db, user_id=user_id, room_id=room_id)

    ended = ctx["room_status"] in ("ended", "cancelled") or ctx["meeting_status"] in (
        "completed",
        "cancelled",
    )
    lk_token = None
    lk_url = None

    if issue_token and not ended and ctx.get("admission_status") == "active":
        lk_url, lk_http_url, lk_key, lk_secret = load_and_validate_livekit_config()
        clock_offset = await _detect_livekit_clock_offset(lk_http_url)
        await ensure_livekit_room_exists(
            livekit_http_url=lk_http_url,
            api_key=lk_key,
            api_secret=lk_secret,
            room_name=ctx["room_name"],
            clock_offset=clock_offset,
        )
        lk_token = mint_participant_livekit_token(
            api_key=lk_key,
            api_secret=lk_secret,
            room_name=ctx["room_name"],
            identity=str(ctx.get("participant_identity") or user_id),
            display_name=str(ctx.get("display_name") or "Participant"),
            is_host=bool(ctx.get("is_host")),
            participant_chat_enabled=bool(ctx.get("participant_chat_enabled", True)),
            clock_offset_seconds=clock_offset,
        )

    return {
        **ctx,
        "ended": ended,
        "livekit_url": lk_url,
        "token": lk_token,
    }


@app.get("/api/video-rooms/{room_id}/participants")
async def list_video_room_participants_endpoint(
    room_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    room = require_verified_host_room(db=db, user_id=user_id, room_id=room_id)

    try:
        res = (
            db.table("video_room_participants")
            .select(
                "id,room_id,user_id,participant_identity,display_name,role,admission_status"
            )
            .eq("room_id", room_id)
            .execute()
        )
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "video_room_participants") from exc

    rows = res.data or []
    return {
        "room_id": room_id,
        "room_status": room["status"],
        "waiting": [r for r in rows if r.get("admission_status") == "waiting"],
        "active": [r for r in rows if r.get("admission_status") == "active"],
        "rejected": [r for r in rows if r.get("admission_status") == "rejected"],
        "removed": [r for r in rows if r.get("admission_status") == "removed"],
    }


def _host_update_participant_status(
    *,
    db: Any,
    user_id: str,
    room_id: str,
    participant_id: str,
    new_status: str,
) -> tuple[dict[str, Any], dict[str, Any]]:
    room = require_verified_host_room(db=db, user_id=user_id, room_id=room_id)
    try:
        target_res = (
            db.table("video_room_participants")
            .select("id,user_id,participant_identity,display_name,role,admission_status")
            .eq("id", participant_id)
            .eq("room_id", room_id)
            .limit(1)
            .execute()
        )
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "video_room_participants") from exc

    if not target_res.data:
        raise HTTPException(status_code=404, detail="Participant not found in this room.")

    target = target_res.data[0]
    if target.get("role") == "host" or str(target.get("user_id")) == str(user_id):
        raise HTTPException(
            status_code=400, detail="Host status cannot be changed with this action."
        )

    try:
        db.table("video_room_participants").update(
            {"admission_status": new_status}
        ).eq("id", participant_id).eq("room_id", room_id).execute()
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "video_room_participants") from exc

    return room, {**target, "admission_status": new_status}


@app.post("/api/video-rooms/{room_id}/participants/{participant_id}/admit")
async def admit_video_participant_endpoint(
    room_id: str,
    participant_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    _, updated = _host_update_participant_status(
        db=db,
        user_id=user_id,
        room_id=room_id,
        participant_id=participant_id,
        new_status="active",
    )
    return {"success": True, "participant": updated}


@app.post("/api/video-rooms/{room_id}/participants/{participant_id}/reject")
async def reject_video_participant_endpoint(
    room_id: str,
    participant_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    _, updated = _host_update_participant_status(
        db=db,
        user_id=user_id,
        room_id=room_id,
        participant_id=participant_id,
        new_status="rejected",
    )
    return {"success": True, "participant": updated}


@app.post("/api/video-rooms/{room_id}/participants/{participant_id}/remove")
async def remove_video_participant_endpoint(
    room_id: str,
    participant_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    room, updated = _host_update_participant_status(
        db=db,
        user_id=user_id,
        room_id=room_id,
        participant_id=participant_id,
        new_status="removed",
    )

    _, lk_http_url, lk_key, lk_secret = load_and_validate_livekit_config()
    clock_offset = await _detect_livekit_clock_offset(lk_http_url)
    lk_client = build_livekit_api_client(
        livekit_http_url=lk_http_url,
        api_key=lk_key,
        api_secret=lk_secret,
        clock_offset_seconds=clock_offset,
    )
    try:
        await lk_client.room.remove_participant(
            livekit_api.RoomParticipantIdentity(
                room=room["room_name"],
                identity=str(updated.get("participant_identity") or updated["user_id"]),
            )
        )
    except LiveKitServerError as exc:
        # 404 means the participant already disconnected from LiveKit.
        if exc.status != 404:
            logger.warning(
                "LiveKit remove_participant returned status=%s: %s",
                exc.status,
                exc.message,
            )
    finally:
        await lk_client.aclose()

    return {"success": True, "participant": updated}


@app.post("/api/video-rooms/{room_id}/participants/{participant_identity}/mute")
async def mute_video_participant_endpoint(
    room_id: str,
    participant_identity: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    room = require_verified_host_room(db=db, user_id=user_id, room_id=room_id)

    if participant_identity == user_id:
        raise HTTPException(
            status_code=400, detail="Use your own microphone control to mute yourself."
        )

    _, lk_http_url, lk_key, lk_secret = load_and_validate_livekit_config()
    clock_offset = await _detect_livekit_clock_offset(lk_http_url)
    lk_client = build_livekit_api_client(
        livekit_http_url=lk_http_url,
        api_key=lk_key,
        api_secret=lk_secret,
        clock_offset_seconds=clock_offset,
    )
    muted_tracks = 0
    try:
        list_res = await lk_client.room.list_participants(
            livekit_api.ListParticipantsRequest(room=room["room_name"])
        )
        target_p = next(
            (p for p in list_res.participants if p.identity == participant_identity),
            None,
        )
        if target_p is None:
            raise HTTPException(
                status_code=404,
                detail="Participant is not currently connected to the LiveKit room.",
            )
        for track in target_p.tracks:
            if track.type == livekit_api.TrackType.AUDIO and not track.muted:
                await lk_client.room.mute_published_track(
                    livekit_api.MuteRoomTrackRequest(
                        room=room["room_name"],
                        identity=participant_identity,
                        track_sid=track.sid,
                        muted=True,
                    )
                )
                muted_tracks += 1
    except HTTPException:
        raise
    except LiveKitServerError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"LiveKit mute failed (HTTP {exc.status}): {exc.message or exc.code}.",
        ) from exc
    finally:
        await lk_client.aclose()

    return {"success": True, "muted_tracks": muted_tracks}


@app.post("/api/video-rooms/{room_id}/end")
async def end_video_room_endpoint(
    room_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    room = require_verified_host_room(db=db, user_id=user_id, room_id=room_id)

    try:
        db.table("video_rooms").update({"status": "ended"}).eq("id", room_id).eq(
            "owner_id", user_id
        ).execute()
        db.table("meetings").update({"status": "completed"}).eq(
            "id", room["meeting_id"]
        ).eq("owner_id", user_id).execute()
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "video_rooms") from exc

    _, lk_http_url, lk_key, lk_secret = load_and_validate_livekit_config()
    clock_offset = await _detect_livekit_clock_offset(lk_http_url)
    lk_client = build_livekit_api_client(
        livekit_http_url=lk_http_url,
        api_key=lk_key,
        api_secret=lk_secret,
        clock_offset_seconds=clock_offset,
    )
    try:
        await lk_client.room.delete_room(
            livekit_api.DeleteRoomRequest(room=room["room_name"])
        )
    except LiveKitServerError as exc:
        if exc.status != 404:
            logger.warning(
                "LiveKit delete_room returned status=%s: %s", exc.status, exc.message
            )
    finally:
        await lk_client.aclose()

    return {"success": True, "room_id": room_id, "status": "ended"}


class RecordingStartRequest(BaseModel):
    consent_acknowledged: bool = False


class EgressTranscribeRequest(BaseModel):
    language: str = Field(default="en-US", max_length=24)
    auto_analyze: bool = True


class TaskCommentCreate(BaseModel):
    content: str = Field(min_length=1, max_length=2000)


class TaskEventNotifyRequest(BaseModel):
    previous_task: dict[str, Any] | None = None


class WorkspaceTaskCreateRequest(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=2000)
    priority: str = Field(default="medium", max_length=20)
    status: str = Field(default="todo", max_length=32)
    due_date: str | None = Field(default=None, max_length=40)
    project_id: str | None = Field(default=None, max_length=100)
    source_meeting_id: str | None = Field(default=None, max_length=100)
    room_id: str | None = Field(default=None, max_length=100)
    assigned_to: str | None = Field(default=None, max_length=100)
    assignee_name: str | None = Field(default=None, max_length=160)


class TaskStatusUpdateRequest(BaseModel):
    status: str = Field(min_length=1, max_length=32)


class NotificationPreferencesUpdate(BaseModel):
    in_app_enabled: bool = True
    email_enabled: bool = True
    reminder_hours_before: int = Field(default=24, ge=1, le=168)
    overdue_alerts_enabled: bool = True
    timezone: str = Field(default="UTC", min_length=1, max_length=80)


@app.get("/api/system/capabilities")
def system_capabilities():
    return {
        "ai": get_ai_status(),
        "voice": get_voice_status(),
        "egress": get_egress_capability_status(),
        "notifications": get_notification_capabilities(),
    }


@app.get("/api/recordings/capabilities")
def recording_capabilities():
    return get_egress_capability_status()


@app.get("/api/video-rooms/{room_id}/recording/status")
async def room_recording_status_endpoint(
    room_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return await sync_room_egress_status(db=db, user_id=user_id, room_id=room_id)


@app.post("/api/video-rooms/{room_id}/recording/start")
async def start_room_recording_endpoint(
    room_id: str,
    payload: RecordingStartRequest,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return await start_room_egress_recording(
        db=db,
        user_id=user_id,
        room_id=room_id,
        consent_acknowledged=payload.consent_acknowledged,
    )


@app.post("/api/video-rooms/{room_id}/recording/stop")
async def stop_room_recording_endpoint(
    room_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return await stop_room_egress_recording(db=db, user_id=user_id, room_id=room_id)


@app.get("/api/recordings")
async def list_recordings_endpoint(authorization: str | None = Header(default=None)):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)

    egress_rows: list[dict[str, Any]] = []
    uploaded_rows: list[dict[str, Any]] = []
    missing_tables: list[str] = []

    try:
        eg_res = (
            db.table("meeting_egresses")
            .select("*")
            .eq("owner_id", user_id)
            .order("created_at", desc=True)
            .execute()
        )
        egress_rows = await sync_pending_egress_rows(
            db=db,
            user_id=user_id,
            rows=eg_res.data or [],
        )
    except PostgrestAPIError as exc:
        if str(getattr(exc, "code", "")).upper() in ("42P01", "PGRST205"):
            missing_tables.append("meeting_egresses")
        else:
            raise classify_postgrest_error(exc, "meeting_egresses") from exc

    try:
        up_res = (
            db.table("meeting_recordings")
            .select("*")
            .eq("owner_id", user_id)
            .order("created_at", desc=True)
            .execute()
        )
        uploaded_rows = up_res.data or []
    except PostgrestAPIError as exc:
        if str(getattr(exc, "code", "")).upper() in ("42P01", "PGRST205"):
            missing_tables.append("meeting_recordings")
        else:
            raise classify_postgrest_error(exc, "meeting_recordings") from exc

    return {
        "egress_recordings": egress_rows,
        "uploaded_recordings": uploaded_rows,
        "capability": get_egress_capability_status(),
        "missing_tables": missing_tables,
    }


@app.get("/api/recordings/{egress_row_id}/download")
async def download_egress_recording_endpoint(
    egress_row_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    try:
        res = (
            db.table("meeting_egresses")
            .select("*")
            .eq("id", egress_row_id)
            .eq("owner_id", user_id)
            .limit(1)
            .execute()
        )
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "meeting_egresses") from exc

    if not res.data:
        raise HTTPException(status_code=404, detail="Recording not found.")
    row = res.data[0]
    if row.get("status") != "complete":
        detail = row.get("error_message") or (
            f"Recording is currently '{row.get('status')}' and has no downloadable file yet."
        )
        raise HTTPException(status_code=409, detail=detail)
    location = row.get("file_location")
    if not location:
        raise HTTPException(status_code=404, detail="Recording file location not available yet.")

    presigned = create_s3_presigned_get_url(object_key=location, expires_seconds=300)
    if not presigned:
        raise HTTPException(
            status_code=503,
            detail="Presigned download URL generation is available for S3-compatible Egress storage.",
        )
    return {"url": presigned, "expires_in_seconds": 300}


@app.post("/api/recordings/{egress_row_id}/transcribe")
async def transcribe_egress_recording_endpoint(
    egress_row_id: str,
    payload: EgressTranscribeRequest | None = None,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    req_body = payload or EgressTranscribeRequest()
    language = (req_body.language or "en-US").strip() or "en-US"

    egress_row, mp4_bytes = await download_egress_mp4_bytes(
        db=db,
        user_id=user_id,
        egress_row_id=egress_row_id,
    )
    meeting_id = str(egress_row.get("meeting_id") or "")
    try:
        meeting_row = await verify_meeting_ownership(
            access_token=token,
            user_id=user_id,
            meeting_id=meeting_id,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc

    try:
        audio_bytes, audio_mime = await extract_audio_from_mp4(mp4_bytes)
        provider = get_transcription_provider()
        tx_result = await provider.transcribe_audio(
            audio_bytes=audio_bytes,
            mime_type=audio_mime,
            language=language,
            meeting_title=str(meeting_row.get("title") or "") or None,
        )
    except AudioValidationError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    except TranscriptionProviderNotConfiguredError as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "transcription_provider_not_configured",
                "message": str(exc),
            },
        ) from exc
    except TranscriptionExecutionError as exc:
        raise HTTPException(
            status_code=502,
            detail={
                "code": "transcription_provider_error",
                "message": str(exc),
            },
        ) from exc

    formatted_text = format_segments_as_transcript(
        tx_result.segments,
        tx_result.full_text,
    )
    word_count = len(formatted_text.split()) if formatted_text else 0
    is_silent = word_count == 0
    mp4_name = Path(str(egress_row.get("file_location") or "meeting.mp4")).name

    transcript_record: dict[str, Any] | None = None
    insight_record: dict[str, Any] | None = None
    saved_action_items: list[dict[str, Any]] = []

    if not is_silent:
        project_id = meeting_row.get("project_id")
        try:
            tr_res = (
                db.table("meeting_transcripts")
                .insert(
                    {
                        "owner_id": user_id,
                        "meeting_id": meeting_id,
                        "project_id": project_id,
                        "source_type": "upload",
                        "file_name": mp4_name,
                        "content": formatted_text,
                        "word_count": word_count,
                    }
                )
                .select("*")
                .single()
                .execute()
            )
            transcript_record = tr_res.data
        except PostgrestAPIError as exc:
            raise classify_postgrest_error(exc, "meeting_transcripts") from exc

        if req_body.auto_analyze and word_count >= 3 and transcript_record:
            try:
                analysis, used_cfg = await analyze_meeting_transcript(
                    transcript=formatted_text,
                    meeting_title=str(meeting_row.get("title") or "") or None,
                    meeting_date=str(meeting_row.get("scheduled_at") or "") or None,
                )
            except AIProviderNotConfiguredError as exc:
                raise HTTPException(
                    status_code=503,
                    detail={"code": "ai_provider_not_configured", "message": str(exc)},
                ) from exc
            except AIProviderExecutionError as exc:
                raise HTTPException(
                    status_code=502,
                    detail={"code": "ai_provider_error", "message": str(exc)},
                ) from exc

            base_insight = {
                "owner_id": user_id,
                "meeting_id": meeting_id,
                "project_id": project_id,
                "transcript_id": transcript_record["id"],
                "summary": analysis.summary,
                "key_points": analysis.key_points,
                "decisions": [d.model_dump() for d in analysis.decisions],
                "risks": [r.model_dump() for r in analysis.risks],
                "provider": used_cfg.provider,
                "model": used_cfg.model,
            }
            ext_insight = {
                **base_insight,
                "detailed_summary": analysis.detailed_summary,
                "topics": analysis.topics,
                "questions": analysis.unresolved_questions,
                "follow_up_recommendations": analysis.follow_up_recommendations,
            }
            try:
                in_res = (
                    db.table("meeting_insights")
                    .insert(ext_insight)
                    .select("*")
                    .single()
                    .execute()
                )
                insight_record = in_res.data
            except PostgrestAPIError as exc:
                if str(getattr(exc, "code", "")).upper() in ("PGRST204", "42703"):
                    in_res = (
                        db.table("meeting_insights")
                        .insert(base_insight)
                        .select("*")
                        .single()
                        .execute()
                    )
                    insight_record = in_res.data
                else:
                    raise classify_postgrest_error(exc, "meeting_insights") from exc

            if insight_record and analysis.action_items:
                seen_fps: set[str] = set()
                rows_to_insert: list[dict[str, Any]] = []
                for item in analysis.action_items:
                    title_clean = item.title.strip()
                    fp = " ".join(
                        "".join(ch if ch.isalnum() else " " for ch in title_clean.lower()).split()
                    ) or title_clean.lower()
                    if not title_clean or fp in seen_fps:
                        continue
                    seen_fps.add(fp)
                    rows_to_insert.append(
                        {
                            "owner_id": user_id,
                            "insight_id": insight_record["id"],
                            "meeting_id": meeting_id,
                            "project_id": project_id,
                            "title": title_clean,
                            "description": (item.description or "").strip(),
                            "suggested_owner": item.suggested_owner.strip()
                            if item.suggested_owner
                            else None,
                            "priority": item.priority,
                            "due_date": item.due_date,
                            "status": "pending",
                            "fingerprint": fp,
                        }
                    )
                if rows_to_insert:
                    ai_res = (
                        db.table("meeting_action_items").insert(rows_to_insert).execute()
                    )
                    saved_action_items = ai_res.data or []

    return {
        "egress_row_id": egress_row_id,
        "egress_id": egress_row.get("egress_id"),
        "meeting_id": meeting_id,
        "file_name": mp4_name,
        "provider": tx_result.provider,
        "model": tx_result.model,
        "language": tx_result.language,
        "full_text": formatted_text,
        "word_count": word_count,
        "is_silent": is_silent,
        "speaker_identification_supported": tx_result.speaker_identification_supported,
        "segments": [s.model_dump() for s in tx_result.segments],
        "transcript_record": transcript_record,
        "insight_record": insight_record,
        "action_items": saved_action_items,
    }


@app.post("/api/livekit/webhook")
async def livekit_webhook_endpoint(request: Request):
    _, _, lk_key, lk_secret = load_and_validate_livekit_config()
    raw_body = (await request.body()).decode("utf-8")
    auth_header = request.headers.get("Authorization") or ""

    receiver = livekit_api.WebhookReceiver(
        livekit_api.TokenVerifier(lk_key, lk_secret)
    )
    try:
        event = receiver.receive(raw_body, auth_header)
    except Exception as exc:
        raise HTTPException(status_code=401, detail="Invalid LiveKit webhook signature.") from exc

    service_key = os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip()
    supabase_url = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
    if service_key and supabase_url and getattr(event, "egress_info", None):
        eg = event.egress_info
        egress_id = getattr(eg, "egress_id", "")
        if egress_id:
            admin_http = build_supabase_http_client()
            try:
                admin_db = create_client(
                    supabase_url,
                    service_key,
                    options=SyncClientOptions(httpx_client=admin_http),
                )
                mapped = EGRESS_STATUS_MAP.get(int(getattr(eg, "status", 0)), "active")
                patch: dict[str, Any] = {"status": mapped}
                if getattr(eg, "error", ""):
                    patch["error_message"] = eg.error
                if mapped in ("complete", "failed"):
                    patch["ended_at"] = datetime.now(timezone.utc).isoformat()
                chosen_loc, size_val, dur_secs = extract_egress_file_metadata(eg)
                if chosen_loc:
                    patch["file_location"] = chosen_loc
                if size_val is not None:
                    patch["file_size_bytes"] = size_val
                if dur_secs is not None:
                    patch["duration_seconds"] = dur_secs
                admin_db.table("meeting_egresses").update(patch).eq(
                    "egress_id", egress_id
                ).execute()
            except Exception:
                logger.warning("Unable to persist LiveKit Egress webhook update")
            finally:
                admin_http.close()

    return {"received": True, "event": getattr(event, "event", "unknown")}


@app.get("/api/workspace/assignees")
async def workspace_assignees_endpoint(
    room_id: str | None = None,
    meeting_id: str | None = None,
    authorization: str | None = Header(default=None),
):
    token, user_id, user_meta = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    admin_db, admin_http = create_service_supabase_client()
    try:
        assignees = list_workspace_assignees(
            db=db,
            admin_db=admin_db,
            user_id=user_id,
            user_meta=user_meta,
            room_id=room_id,
            meeting_id=meeting_id,
        )
        return {"assignees": assignees}
    finally:
        if admin_http is not None:
            admin_http.close()


@app.get("/api/tasks/accessible")
async def list_accessible_tasks_endpoint(authorization: str | None = Header(default=None)):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    admin_db, admin_http = create_service_supabase_client()
    try:
        items = list_accessible_tasks(db=db, admin_db=admin_db, user_id=user_id)
        return {"tasks": items}
    finally:
        if admin_http is not None:
            admin_http.close()


@app.post("/api/tasks/assign", status_code=201)
async def assign_workspace_task_endpoint(
    payload: WorkspaceTaskCreateRequest,
    authorization: str | None = Header(default=None),
):
    token, user_id, user_meta = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    admin_db, admin_http = create_service_supabase_client()
    actor_name = (
        user_meta.get("full_name")
        or (user_meta.get("email") or "").split("@")[0]
        or "User"
    )
    try:
        created = await assign_workspace_task(
            db=db,
            admin_db=admin_db,
            user_id=user_id,
            user_email=user_meta.get("email"),
            actor_name=actor_name,
            title=payload.title,
            description=payload.description,
            priority=payload.priority,
            status=payload.status,
            due_date=payload.due_date,
            project_id=payload.project_id,
            source_meeting_id=payload.source_meeting_id,
            room_id=payload.room_id,
            assigned_to=payload.assigned_to,
            assignee_name=payload.assignee_name,
        )
        return {"success": True, "task": created}
    finally:
        if admin_http is not None:
            admin_http.close()


@app.patch("/api/tasks/{task_id}/status")
async def update_task_status_endpoint(
    task_id: str,
    payload: TaskStatusUpdateRequest,
    authorization: str | None = Header(default=None),
):
    token, user_id, user_meta = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    admin_db, admin_http = create_service_supabase_client()
    actor_name = (
        user_meta.get("full_name")
        or (user_meta.get("email") or "").split("@")[0]
        or "User"
    )
    try:
        updated = await update_accessible_task_status(
            db=db,
            admin_db=admin_db,
            task_id=task_id,
            user_id=user_id,
            user_email=user_meta.get("email"),
            actor_name=actor_name,
            status=payload.status,
        )
        return {"success": True, "task": updated}
    finally:
        if admin_http is not None:
            admin_http.close()


@app.get("/api/tasks/{task_id}/details")
async def task_details_endpoint(
    task_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    admin_db, admin_http = create_service_supabase_client()
    try:
        task_row = resolve_accessible_task(
            db=db,
            task_id=task_id,
            user_id=user_id,
        )
        details = list_task_comments_and_activity(db=db, task_id=task_row["id"])
        return {"task": task_row, **details}
    finally:
        if admin_http is not None:
            admin_http.close()


@app.post("/api/tasks/{task_id}/comments")
async def add_task_comment_endpoint(
    task_id: str,
    payload: TaskCommentCreate,
    authorization: str | None = Header(default=None),
):
    token, user_id, user_meta = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    admin_db, admin_http = create_service_supabase_client()
    actor_name = (
        user_meta.get("full_name")
        or (user_meta.get("email") or "").split("@")[0]
        or "User"
    )
    try:
        task_row = resolve_accessible_task(
            db=db,
            task_id=task_id,
            user_id=user_id,
        )
        comment = add_task_comment(
            db=db,
            task_id=task_row["id"],
            user_id=user_id,
            author_name=actor_name,
            content=payload.content,
        )
        return {"success": True, "comment": comment}
    finally:
        if admin_http is not None:
            admin_http.close()


@app.post("/api/tasks/{task_id}/notify-event")
async def task_notify_event_endpoint(
    task_id: str,
    payload: TaskEventNotifyRequest,
    authorization: str | None = Header(default=None),
):
    token, user_id, user_meta = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    admin_db, admin_http = create_service_supabase_client()
    try:
        task_row = resolve_accessible_task(
            db=db,
            admin_db=admin_db,
            task_id=task_id,
            user_id=user_id,
        )
        actor_name = (
            user_meta.get("full_name")
            or (user_meta.get("email") or "").split("@")[0]
            or "User"
        )
        await handle_task_event_notifications(
            db=db,
            user_id=user_id,
            user_email=user_meta.get("email"),
            actor_name=actor_name,
            task=task_row,
            previous_task=payload.previous_task,
        )
        return {"success": True}
    finally:
        if admin_http is not None:
            admin_http.close()


@app.get("/api/notifications/status")
async def notifications_status_endpoint(authorization: str | None = Header(default=None)):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    unread_count = 0
    migration_needed = False
    try:
        res = (
            db.table("notifications")
            .select("id")
            .eq("user_id", user_id)
            .eq("is_read", False)
            .execute()
        )
        unread_count = len(res.data or [])
    except PostgrestAPIError as exc:
        if str(getattr(exc, "code", "")).upper() in ("42P01", "PGRST205"):
            migration_needed = True
        else:
            raise classify_postgrest_error(exc, "notifications") from exc

    return {
        "unread_count": unread_count,
        "migration_needed": migration_needed,
        "capabilities": get_notification_capabilities(),
    }


@app.get("/api/notifications")
async def list_notifications_endpoint(authorization: str | None = Header(default=None)):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    try:
        res = (
            db.table("notifications")
            .select("*")
            .eq("user_id", user_id)
            .order("created_at", desc=True)
            .limit(50)
            .execute()
        )
        rows = res.data or []
        return {"notifications": rows, "migration_needed": False}
    except PostgrestAPIError as exc:
        if str(getattr(exc, "code", "")).upper() in ("42P01", "PGRST205"):
            return {"notifications": [], "migration_needed": True}
        raise classify_postgrest_error(exc, "notifications") from exc


@app.post("/api/notifications/{notification_id}/read")
async def mark_notification_read_endpoint(
    notification_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    try:
        db.table("notifications").update(
            {"is_read": True, "read_at": datetime.now(timezone.utc).isoformat()}
        ).eq("id", notification_id).eq("user_id", user_id).execute()
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "notifications") from exc
    return {"success": True}


@app.post("/api/notifications/read-all")
async def mark_all_notifications_read_endpoint(
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    try:
        db.table("notifications").update(
            {"is_read": True, "read_at": datetime.now(timezone.utc).isoformat()}
        ).eq("user_id", user_id).eq("is_read", False).execute()
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "notifications") from exc
    return {"success": True}


@app.get("/api/notification-preferences")
async def get_notification_preferences_endpoint(
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return get_user_preferences(db, user_id)


@app.put("/api/notification-preferences")
async def update_notification_preferences_endpoint(
    payload: NotificationPreferencesUpdate,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    row = {
        "user_id": user_id,
        "in_app_enabled": payload.in_app_enabled,
        "email_enabled": payload.email_enabled,
        "reminder_hours_before": payload.reminder_hours_before,
        "overdue_alerts_enabled": payload.overdue_alerts_enabled,
        "timezone": payload.timezone.strip() or "UTC",
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    try:
        res = (
            db.table("notification_preferences")
            .upsert(row, on_conflict="user_id")
            .select("*")
            .single()
            .execute()
        )
        return res.data
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "notification_preferences") from exc


@app.post("/api/notifications/run-reminders")
async def run_reminders_endpoint(authorization: str | None = Header(default=None)):
    token, user_id, user_meta = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    stats = await scan_user_due_reminders(
        db=db,
        user_id=user_id,
        user_email=user_meta.get("email"),
    )
    return {"success": True, **stats}


# --- Real-Time Meeting Collaboration Endpoints ---


class RoomControlsUpdateRequest(BaseModel):
    is_locked: bool | None = None
    waiting_room_enabled: bool | None = None
    participant_chat_enabled: bool | None = None
    whiteboard_permission: str | None = None
    annotation_permission: str | None = None


class ParticipantPermissionsRequest(BaseModel):
    can_publish: bool = True
    can_publish_data: bool = True


class WhiteboardSaveRequest(BaseModel):
    title: str = "Meeting Whiteboard"
    elements: list[dict[str, Any]] = Field(default_factory=list)
    extracted_text: str = ""


class WhiteboardAIExtractRequest(BaseModel):
    whiteboard_text: str
    save_to_insights: bool = True


class BreakoutRoomItemSpec(BaseModel):
    name: str
    assigned_identities: list[str] = Field(default_factory=list)


class BreakoutRoomsCreateRequest(BaseModel):
    rooms: list[BreakoutRoomItemSpec]


@app.post("/api/video-rooms/{room_id}/settings")
async def update_video_room_settings_endpoint(
    room_id: str,
    payload: RoomControlsUpdateRequest,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return await update_room_controls(
        db=db,
        user_id=user_id,
        room_id=room_id,
        is_locked=payload.is_locked,
        waiting_room_enabled=payload.waiting_room_enabled,
        participant_chat_enabled=payload.participant_chat_enabled,
        whiteboard_permission=payload.whiteboard_permission,
        annotation_permission=payload.annotation_permission,
    )


@app.post("/api/video-rooms/{room_id}/mute-all")
async def mute_all_video_participants_endpoint(
    room_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return await mute_all_participants(db=db, user_id=user_id, room_id=room_id)


@app.post("/api/video-rooms/{room_id}/participants/{participant_identity}/permissions")
async def set_video_participant_permissions_endpoint(
    room_id: str,
    participant_identity: str,
    payload: ParticipantPermissionsRequest,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return await set_participant_permissions(
        db=db,
        user_id=user_id,
        room_id=room_id,
        participant_identity=participant_identity,
        can_publish=payload.can_publish,
        can_publish_data=payload.can_publish_data,
    )


@app.get("/api/video-rooms/{room_id}/whiteboard")
async def get_video_room_whiteboard_endpoint(
    room_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return load_whiteboard_for_room(db=db, user_id=user_id, room_id=room_id)


@app.put("/api/video-rooms/{room_id}/whiteboard")
async def save_video_room_whiteboard_endpoint(
    room_id: str,
    payload: WhiteboardSaveRequest,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return save_whiteboard_for_room(
        db=db,
        user_id=user_id,
        room_id=room_id,
        title=payload.title,
        elements=payload.elements,
        extracted_text=payload.extracted_text,
    )


@app.post("/api/video-rooms/{room_id}/whiteboard/ai-extract")
async def extract_whiteboard_ai_endpoint(
    room_id: str,
    payload: WhiteboardAIExtractRequest,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    room = require_verified_host_room(db=db, user_id=user_id, room_id=room_id)

    meeting_title = None
    try:
        m_res = (
            db.table("meetings")
            .select("title")
            .eq("id", room["meeting_id"])
            .limit(1)
            .execute()
        )
        if m_res.data:
            meeting_title = m_res.data[0].get("title")
    except PostgrestAPIError:
        pass

    try:
        analysis, cfg = await analyze_whiteboard_content(
            whiteboard_text=payload.whiteboard_text,
            meeting_title=meeting_title,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except AIProviderNotConfiguredError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except AIProviderExecutionError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    saved_bundle = None
    if payload.save_to_insights:
        saved_bundle = persist_whiteboard_ai_insights(
            db=db,
            user_id=user_id,
            room_id=room_id,
            analysis=analysis,
            provider=cfg.provider,
            model=cfg.model,
        )

    return {
        "success": True,
        "provider": cfg.provider,
        "model": cfg.model,
        "analysis": analysis.model_dump(),
        "saved": saved_bundle,
    }


@app.get("/api/video-rooms/{room_id}/breakout-rooms")
async def list_breakout_rooms_endpoint(
    room_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return list_room_breakouts(db=db, user_id=user_id, room_id=room_id)


@app.post("/api/video-rooms/{room_id}/breakout-rooms")
async def create_breakout_rooms_endpoint(
    room_id: str,
    payload: BreakoutRoomsCreateRequest,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return await create_room_breakouts(
        db=db,
        user_id=user_id,
        room_id=room_id,
        rooms_spec=[r.model_dump() for r in payload.rooms],
    )


@app.post("/api/video-rooms/{room_id}/breakout-rooms/{breakout_id}/token")
async def join_breakout_room_token_endpoint(
    room_id: str,
    breakout_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return await issue_breakout_token(
        db=db, user_id=user_id, room_id=room_id, breakout_id=breakout_id
    )


@app.post("/api/video-rooms/{room_id}/breakout-rooms/close-all")
async def close_all_breakout_rooms_endpoint(
    room_id: str,
    authorization: str | None = Header(default=None),
):
    token, user_id, _ = _require_authenticated_user(authorization)
    db = _get_user_supabase_client(token)
    return await close_all_breakout_rooms(db=db, user_id=user_id, room_id=room_id)
