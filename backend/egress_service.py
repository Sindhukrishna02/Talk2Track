from __future__ import annotations

import hashlib
import hmac
import logging
import math
import os
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote, urlparse

import httpx
from fastapi import HTTPException
from livekit import api as livekit_api
from livekit.api.twirp_client import ServerError as LiveKitServerError
from postgrest.exceptions import APIError as PostgrestAPIError

from video_rooms_service import (
    build_livekit_api_client,
    classify_postgrest_error,
    detect_livekit_clock_offset,
    load_and_validate_livekit_config,
    require_verified_host_room,
)

logger = logging.getLogger("talk2track.egress")

EGRESS_STATUS_MAP = {
    0: "starting",
    1: "active",
    2: "ending",
    3: "complete",
    4: "failed",
    5: "failed",
    6: "failed",
}

EGRESS_RAW_STATUS_NAMES = {
    0: "EGRESS_STARTING",
    1: "EGRESS_ACTIVE",
    2: "EGRESS_ENDING",
    3: "EGRESS_COMPLETE",
    4: "EGRESS_FAILED",
    5: "EGRESS_ABORTED",
    6: "EGRESS_LIMIT_REACHED",
}


def _env(name: str) -> str:
    return (os.getenv(name) or "").strip()


EGRESS_VIDEO_PROFILES: dict[str, dict[str, int]] = {
    "low": {
        "width": 854,
        "height": 480,
        "framerate": 15,
        "video_bitrate_kbps": 500,
        "audio_bitrate_kbps": 64,
        "audio_frequency": 44100,
    },
    "standard": {
        "width": 1280,
        "height": 720,
        "framerate": 30,
        "video_bitrate_kbps": 1500,
        "audio_bitrate_kbps": 96,
        "audio_frequency": 44100,
    },
}


def _parse_int_env(name: str, default: int, *, min_value: int, max_value: int) -> int:
    raw = _env(name)
    if not raw:
        return default
    try:
        parsed = int(raw)
    except ValueError as exc:
        raise HTTPException(
            status_code=503,
            detail=f"Invalid {name}: expected an integer between {min_value} and {max_value}.",
        ) from exc
    if parsed < min_value or parsed > max_value:
        raise HTTPException(
            status_code=503,
            detail=f"Invalid {name}: must be between {min_value} and {max_value}.",
        )
    return parsed


def estimate_egress_recording_size_mb(
    *,
    video_bitrate_kbps: int,
    audio_bitrate_kbps: int,
    duration_seconds: float,
    overhead_factor: float = 1.10,
) -> float:
    """Estimate MP4 output size in MiB including conservative container/VBR headroom."""
    if duration_seconds <= 0:
        return 0.0
    total_kbps = max(1, video_bitrate_kbps + audio_bitrate_kbps)
    raw_bytes = (total_kbps * 1000.0 / 8.0) * duration_seconds * overhead_factor
    return round(raw_bytes / (1024.0 * 1024.0), 2)


def resolve_egress_encoding_profile() -> dict[str, Any]:
    """Resolve safe configurable Egress video/audio profile (defaults to 480p 15fps ~500kbps)."""
    profile_name = (_env("EGRESS_VIDEO_PROFILE") or "low").lower()
    if profile_name not in ("low", "standard", "custom"):
        raise HTTPException(
            status_code=503,
            detail="Invalid EGRESS_VIDEO_PROFILE: must be 'low', 'standard', or 'custom'.",
        )
    base = EGRESS_VIDEO_PROFILES["standard" if profile_name == "standard" else "low"]

    width = _parse_int_env("EGRESS_VIDEO_WIDTH", base["width"], min_value=320, max_value=1920)
    height = _parse_int_env("EGRESS_VIDEO_HEIGHT", base["height"], min_value=240, max_value=1080)
    framerate = _parse_int_env("EGRESS_VIDEO_FPS", base["framerate"], min_value=5, max_value=60)
    video_bitrate_kbps = _parse_int_env(
        "EGRESS_VIDEO_BITRATE_KBPS", base["video_bitrate_kbps"], min_value=150, max_value=6000
    )
    audio_bitrate_kbps = _parse_int_env(
        "EGRESS_AUDIO_BITRATE_KBPS", base["audio_bitrate_kbps"], min_value=32, max_value=320
    )
    max_file_size_mb = _parse_int_env(
        "EGRESS_MAX_FILE_SIZE_MB", 50, min_value=5, max_value=51200
    )

    estimated_mb_per_min = estimate_egress_recording_size_mb(
        video_bitrate_kbps=video_bitrate_kbps,
        audio_bitrate_kbps=audio_bitrate_kbps,
        duration_seconds=60.0,
    )
    # Target 90% of max_file_size_mb as safe ceiling against VBR spikes & container overhead.
    safe_budget_mb = max_file_size_mb * 0.90
    recommended_max_minutes = (
        max(1, math.floor(safe_budget_mb / estimated_mb_per_min))
        if estimated_mb_per_min > 0
        else 1
    )

    return {
        "profile": profile_name,
        "width": width,
        "height": height,
        "framerate": framerate,
        "video_codec": "H264_MAIN",
        "video_bitrate_kbps": video_bitrate_kbps,
        "audio_codec": "AAC",
        "audio_bitrate_kbps": audio_bitrate_kbps,
        "audio_frequency": base["audio_frequency"],
        "max_file_size_mb": max_file_size_mb,
        "estimated_mb_per_min": estimated_mb_per_min,
        "recommended_max_minutes": recommended_max_minutes,
    }


def _build_encoding_options(profile: dict[str, Any]) -> livekit_api.EncodingOptions:
    return livekit_api.EncodingOptions(
        width=int(profile["width"]),
        height=int(profile["height"]),
        framerate=int(profile["framerate"]),
        video_codec=livekit_api.VideoCodec.H264_MAIN,
        video_bitrate=int(profile["video_bitrate_kbps"]),
        audio_codec=livekit_api.AudioCodec.AAC,
        audio_bitrate=int(profile["audio_bitrate_kbps"]),
        audio_frequency=int(profile["audio_frequency"]),
    )


def validate_s3_endpoint(endpoint: str) -> str:
    """Validate optional custom S3/Supabase/R2 endpoint and preserve allowed base path."""
    cleaned = endpoint.strip().rstrip("/")
    if not cleaned:
        return ""
    parsed = urlparse(cleaned)
    if parsed.scheme != "https" or not parsed.netloc:
        raise HTTPException(
            status_code=503,
            detail=(
                "Invalid EGRESS_S3_ENDPOINT: must be a valid HTTPS URL "
                "(e.g. https://<PROJECT_REF>.storage.supabase.co/storage/v1/s3)."
            ),
        )
    normalized_path = parsed.path.rstrip("/")
    if normalized_path not in ("", "/storage/v1/s3") or parsed.query or parsed.fragment:
        raise HTTPException(
            status_code=503,
            detail=(
                "Invalid EGRESS_S3_ENDPOINT: unsupported path, query, or fragment "
                "(allowed paths: root or /storage/v1/s3 for Supabase Storage S3)."
            ),
        )
    return f"https://{parsed.netloc}{normalized_path}"


def normalize_s3_object_key(
    object_key: str,
    bucket: str,
    endpoint_base_path: str = "",
) -> str:
    """Extract a clean bucket-relative object key from raw keys or Supabase/R2/S3 URLs."""
    raw = (object_key or "").strip()
    if not raw:
        return ""

    s3_prefix = f"s3://{bucket}/"
    if raw.startswith(s3_prefix):
        return raw[len(s3_prefix) :].lstrip("/")

    if raw.startswith(("s3://", "https://", "http://")):
        parsed = urlparse(raw)
        path = parsed.path.lstrip("/")
        base_prefix = endpoint_base_path.strip("/")
        if base_prefix and path.startswith(f"{base_prefix}/"):
            path = path[len(base_prefix) + 1 :].lstrip("/")
        elif path.startswith("storage/v1/s3/"):
            path = path[len("storage/v1/s3/") :].lstrip("/")
        if bucket and path.startswith(f"{bucket}/"):
            return path[len(bucket) + 1 :].lstrip("/")
        return path

    return raw.lstrip("/")


def _is_supabase_s3_endpoint(endpoint: str) -> bool:
    if not endpoint:
        return False
    host = (urlparse(endpoint).netloc or "").lower()
    return host.endswith(".supabase.co")


def _resolve_egress_storage_config(*, validate_endpoint: bool = False) -> dict[str, Any] | None:
    """Inspect environment variables for LiveKit Egress object storage configuration."""
    provider = _env("EGRESS_STORAGE_PROVIDER").lower()

    s3_bucket = _env("EGRESS_S3_BUCKET")
    s3_key = _env("EGRESS_S3_ACCESS_KEY")
    s3_secret = _env("EGRESS_S3_SECRET")
    raw_region = _env("EGRESS_S3_REGION")
    s3_region = raw_region or "us-east-1"
    raw_endpoint = _env("EGRESS_S3_ENDPOINT")
    s3_force_path = _env("EGRESS_S3_FORCE_PATH_STYLE").lower() in ("1", "true", "yes")

    if provider in ("", "s3") and s3_bucket and s3_key and s3_secret:
        s3_endpoint = (
            validate_s3_endpoint(raw_endpoint)
            if validate_endpoint
            else raw_endpoint.strip().rstrip("/")
        )
        if validate_endpoint:
            if s3_bucket == "meeting-recordings":
                raise HTTPException(
                    status_code=503,
                    detail=(
                        "Invalid EGRESS_S3_BUCKET: 'meeting-recordings' is reserved for audio uploads. "
                        "Use a separate private video bucket such as 'video-recordings'."
                    ),
                )
            if _is_supabase_s3_endpoint(s3_endpoint):
                if not s3_force_path:
                    raise HTTPException(
                        status_code=503,
                        detail=(
                            "Supabase Storage S3 requires EGRESS_S3_FORCE_PATH_STYLE=true "
                            "for path-style URLs and SigV4 signing."
                        ),
                    )
                if not raw_region:
                    raise HTTPException(
                        status_code=503,
                        detail=(
                            "Supabase Storage S3 requires EGRESS_S3_REGION matching your "
                            "Supabase project region (e.g. ap-southeast-2)."
                        ),
                    )
        return {
            "provider": "s3",
            "bucket": s3_bucket,
            "region": s3_region,
            "endpoint": s3_endpoint,
            "access_key": s3_key,
            "secret": s3_secret,
            "force_path_style": s3_force_path,
        }

    gcp_bucket = _env("EGRESS_GCP_BUCKET")
    gcp_creds = _env("EGRESS_GCP_CREDENTIALS")
    if provider in ("", "gcp") and gcp_bucket and gcp_creds:
        return {
            "provider": "gcp",
            "bucket": gcp_bucket,
            "credentials": gcp_creds,
        }

    az_container = _env("EGRESS_AZURE_CONTAINER")
    az_name = _env("EGRESS_AZURE_ACCOUNT_NAME")
    az_key = _env("EGRESS_AZURE_ACCOUNT_KEY")
    if provider in ("", "azure") and az_container and az_name and az_key:
        return {
            "provider": "azure",
            "container": az_container,
            "account_name": az_name,
            "account_key": az_key,
        }

    return None


def get_egress_capability_status() -> dict[str, Any]:
    """Return non-sensitive LiveKit Egress configuration status."""
    try:
        load_and_validate_livekit_config()
        livekit_ready = True
    except HTTPException:
        livekit_ready = False

    config_error: str | None = None
    try:
        storage = _resolve_egress_storage_config(validate_endpoint=True)
    except HTTPException as exc:
        storage = None
        config_error = str(exc.detail)

    encoding_profile: dict[str, Any] | None = None
    try:
        encoding_profile = resolve_egress_encoding_profile()
    except HTTPException as exc:
        if not config_error:
            config_error = str(exc.detail)

    configured = livekit_ready and storage is not None and config_error is None
    missing: list[str] = []
    if not livekit_ready:
        missing.append("LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET")
    if storage is None and config_error is None:
        provider = _env("EGRESS_STORAGE_PROVIDER").lower()
        if provider == "s3" or any(
            _env(name)
            for name in (
                "EGRESS_S3_BUCKET",
                "EGRESS_S3_REGION",
                "EGRESS_S3_ENDPOINT",
                "EGRESS_S3_ACCESS_KEY",
                "EGRESS_S3_SECRET",
            )
        ):
            for name in ("EGRESS_S3_BUCKET", "EGRESS_S3_ACCESS_KEY", "EGRESS_S3_SECRET"):
                if not _env(name):
                    missing.append(name)
            raw_ep = _env("EGRESS_S3_ENDPOINT")
            if _is_supabase_s3_endpoint(raw_ep):
                if not _env("EGRESS_S3_REGION"):
                    missing.append("EGRESS_S3_REGION")
                if _env("EGRESS_S3_FORCE_PATH_STYLE").lower() not in ("1", "true", "yes"):
                    missing.append("EGRESS_S3_FORCE_PATH_STYLE=true")
        else:
            missing.append(
                "EGRESS_S3_BUCKET + EGRESS_S3_ACCESS_KEY + EGRESS_S3_SECRET (or GCP/Azure equivalents)"
            )
    if config_error:
        missing.append(config_error)

    if config_error:
        message = config_error
    elif configured and storage:
        message = f"LiveKit Egress ready ({storage['provider']} object storage)."
    else:
        message = (
            "LiveKit Egress requires object storage credentials in backend/.env "
            "before server-side video recording can start."
        )

    return {
        "configured": configured,
        "livekit_ready": livekit_ready,
        "storage_configured": storage is not None,
        "storage_provider": storage["provider"] if storage else None,
        "missing_env": missing,
        "message": message,
        "encoding_profile": encoding_profile,
    }


def _build_encoded_file_output(
    *,
    storage: dict[str, Any],
    filepath: str,
) -> livekit_api.EncodedFileOutput:
    provider = storage["provider"]
    if provider == "s3":
        return livekit_api.EncodedFileOutput(
            file_type=livekit_api.EncodedFileType.MP4,
            filepath=filepath,
            s3=livekit_api.S3Upload(
                access_key=storage["access_key"],
                secret=storage["secret"],
                region=storage["region"],
                endpoint=storage["endpoint"],
                bucket=storage["bucket"],
                force_path_style=storage["force_path_style"],
            ),
        )
    if provider == "gcp":
        return livekit_api.EncodedFileOutput(
            file_type=livekit_api.EncodedFileType.MP4,
            filepath=filepath,
            gcp=livekit_api.GCPUpload(
                credentials=storage["credentials"],
                bucket=storage["bucket"],
            ),
        )
    return livekit_api.EncodedFileOutput(
        file_type=livekit_api.EncodedFileType.MP4,
        filepath=filepath,
        azure=livekit_api.AzureBlobUpload(
            account_name=storage["account_name"],
            account_key=storage["account_key"],
            container_name=storage["container"],
        ),
    )


def create_s3_presigned_get_url(
    *,
    object_key: str,
    expires_seconds: int = 300,
) -> str | None:
    """Generate a short-lived SigV4 pre-signed GET URL for Supabase/S3/R2 without extra deps."""
    storage = _resolve_egress_storage_config(validate_endpoint=True)
    if not storage or storage["provider"] != "s3":
        return None

    bucket = storage["bucket"]
    region = storage["region"]
    access_key = storage["access_key"]
    secret_key = storage["secret"]
    endpoint = storage["endpoint"]
    force_path = storage["force_path_style"]

    parsed_ep = urlparse(endpoint) if endpoint else None
    base_path = parsed_ep.path.rstrip("/") if parsed_ep else ""

    clean_key = normalize_s3_object_key(object_key, bucket, base_path)
    if not clean_key:
        raise HTTPException(status_code=404, detail="Recording object key is empty.")

    if parsed_ep:
        scheme = parsed_ep.scheme
        host_part = parsed_ep.netloc
        if force_path:
            host = host_part
            canonical_uri = f"{base_path}/" + quote(f"{bucket}/{clean_key}", safe="/")
        else:
            host = f"{bucket}.{host_part}"
            canonical_uri = f"{base_path}/" + quote(clean_key, safe="/")
    else:
        scheme = "https"
        host = f"{bucket}.s3.{region}.amazonaws.com"
        canonical_uri = "/" + quote(clean_key, safe="/")

    now = datetime.now(timezone.utc)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = now.strftime("%Y%m%d")
    credential_scope = f"{date_stamp}/{region}/s3/aws4_request"
    query_params = [
        ("X-Amz-Algorithm", "AWS4-HMAC-SHA256"),
        ("X-Amz-Credential", f"{access_key}/{credential_scope}"),
        ("X-Amz-Date", amz_date),
        ("X-Amz-Expires", str(expires_seconds)),
        ("X-Amz-SignedHeaders", "host"),
    ]
    canonical_qs = "&".join(
        f"{quote(k, safe='')}={quote(v, safe='')}" for k, v in sorted(query_params)
    )
    canonical_headers = f"host:{host}\n"
    canonical_request = (
        f"GET\n{canonical_uri}\n{canonical_qs}\n{canonical_headers}\nhost\nUNSIGNED-PAYLOAD"
    )
    string_to_sign = (
        f"AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n"
        + hashlib.sha256(canonical_request.encode("utf-8")).hexdigest()
    )

    def _sign(key_bytes: bytes, msg: str) -> bytes:
        return hmac.new(key_bytes, msg.encode("utf-8"), hashlib.sha256).digest()

    k_date = _sign(f"AWS4{secret_key}".encode("utf-8"), date_stamp)
    k_region = _sign(k_date, region)
    k_service = _sign(k_region, "s3")
    k_signing = _sign(k_service, "aws4_request")
    signature = hmac.new(
        k_signing, string_to_sign.encode("utf-8"), hashlib.sha256
    ).hexdigest()

    return f"{scheme}://{host}{canonical_uri}?{canonical_qs}&X-Amz-Signature={signature}"


async def download_egress_mp4_bytes(
    *,
    db: Any,
    user_id: str,
    egress_row_id: str,
    max_bytes: int = 100 * 1024 * 1024,
) -> tuple[dict[str, Any], bytes]:
    """Authenticate ownership and download a completed private Egress MP4 recording."""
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
        raise HTTPException(
            status_code=409,
            detail=(
                f"Recording status is '{row.get('status')}'. "
                "Only completed video recordings can be transcribed."
            ),
        )

    location = str(row.get("file_location") or "").strip()
    if not location:
        raise HTTPException(
            status_code=404, detail="Recording storage location is not available."
        )

    presigned_url = create_s3_presigned_get_url(
        object_key=location, expires_seconds=180
    )
    if not presigned_url:
        raise HTTPException(
            status_code=503,
            detail="Private recording download requires S3-compatible Egress storage.",
        )

    try:
        async with httpx.AsyncClient(timeout=120.0) as client:
            async with client.stream("GET", presigned_url) as resp:
                if resp.status_code == 404:
                    raise HTTPException(
                        status_code=404,
                        detail="Recorded MP4 file was not found in private storage.",
                    )
                if resp.status_code >= 400:
                    raise HTTPException(
                        status_code=502,
                        detail=f"Private storage returned HTTP {resp.status_code} while reading recording.",
                    )
                chunks: list[bytes] = []
                total = 0
                async for chunk in resp.aiter_bytes():
                    total += len(chunk)
                    if total > max_bytes:
                        max_mb = max_bytes // (1024 * 1024)
                        raise HTTPException(
                            status_code=413,
                            detail=f"Video recording exceeds the {max_mb} MB backend processing limit.",
                        )
                    chunks.append(chunk)
                mp4_bytes = b"".join(chunks)
    except HTTPException:
        raise
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=502,
            detail="Network error downloading video recording from private storage.",
        ) from exc

    if not mp4_bytes:
        raise HTTPException(
            status_code=422, detail="Downloaded video recording file is empty."
        )

    return row, mp4_bytes


def _write_audit_log(
    *,
    db: Any,
    actor_id: str,
    action: str,
    resource_type: str,
    resource_id: str | None,
    metadata: dict[str, Any] | None = None,
) -> None:
    try:
        db.table("audit_logs").insert(
            {
                "actor_id": actor_id,
                "action": action,
                "resource_type": resource_type,
                "resource_id": resource_id,
                "metadata": metadata or {},
            }
        ).execute()
    except Exception:
        # Audit table is additive; do not fail core operation if migration hasn't run yet.
        pass


async def start_room_egress_recording(
    *,
    db: Any,
    user_id: str,
    room_id: str,
    consent_acknowledged: bool,
) -> dict[str, Any]:
    if not consent_acknowledged:
        raise HTTPException(
            status_code=422,
            detail="Explicit participant consent acknowledgement is required before starting recording.",
        )

    room = require_verified_host_room(db=db, user_id=user_id, room_id=room_id)
    if room.get("status") in ("ended", "cancelled"):
        raise HTTPException(
            status_code=410, detail="Cannot record a meeting that has already ended."
        )

    storage = _resolve_egress_storage_config(validate_endpoint=True)
    if storage is None:
        raise HTTPException(
            status_code=503,
            detail=(
                "LiveKit Egress object storage is not configured on the backend. "
                "Configure EGRESS_S3_BUCKET, EGRESS_S3_ACCESS_KEY, and EGRESS_S3_SECRET "
                "(or GCP/Azure storage) in backend/.env to enable cloud meeting recording."
            ),
        )

    encoding_profile = resolve_egress_encoding_profile()
    encoding_options = _build_encoding_options(encoding_profile)

    _, lk_http_url, lk_key, lk_secret = load_and_validate_livekit_config()
    clock_offset = await detect_livekit_clock_offset(lk_http_url)
    lk_client = build_livekit_api_client(
        livekit_http_url=lk_http_url,
        api_key=lk_key,
        api_secret=lk_secret,
        clock_offset_seconds=clock_offset,
    )

    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    filepath = f"recordings/{user_id}/{room['meeting_id']}/{room['room_name']}-{stamp}.mp4"
    file_output = _build_encoded_file_output(storage=storage, filepath=filepath)

    try:
        try:
            egress_info = await lk_client.egress.start_room_composite_egress(
                livekit_api.RoomCompositeEgressRequest(
                    room_name=room["room_name"],
                    layout="grid",
                    advanced=encoding_options,
                    file_outputs=[file_output],
                )
            )
        except LiveKitServerError as exc:
            logger.error(
                "LiveKit Egress start failed: status=%s msg=%s", exc.status, exc.message
            )
            raise HTTPException(
                status_code=502,
                detail=f"LiveKit Egress failed to start (HTTP {exc.status}): {exc.message or exc.code}.",
            ) from exc

        egress_id = getattr(egress_info, "egress_id", "") or ""
        status_label = EGRESS_STATUS_MAP.get(int(getattr(egress_info, "status", 0)), "starting")

        try:
            res = (
                db.table("meeting_egresses")
                .insert(
                    {
                        "owner_id": user_id,
                        "meeting_id": room["meeting_id"],
                        "room_id": room_id,
                        "room_name": room["room_name"],
                        "egress_id": egress_id,
                        "status": status_label,
                        "consent_acknowledged": True,
                        "storage_provider": storage["provider"],
                        "file_location": filepath,
                    }
                )
                .select("*")
                .single()
                .execute()
            )
            record = res.data
        except PostgrestAPIError as exc:
            if egress_id:
                try:
                    await lk_client.egress.stop_egress(
                        livekit_api.StopEgressRequest(egress_id=egress_id)
                    )
                except Exception:
                    logger.warning(
                        "Failed to roll back LiveKit Egress job %s after database error",
                        egress_id,
                    )
            raise classify_postgrest_error(exc, "meeting_egresses") from exc
    finally:
        await lk_client.aclose()

    _write_audit_log(
        db=db,
        actor_id=user_id,
        action="recording_started",
        resource_type="meeting_egress",
        resource_id=egress_id,
        metadata={
            "room_id": room_id,
            "meeting_id": room["meeting_id"],
            "video_profile": encoding_profile["profile"],
            "resolution": f"{encoding_profile['width']}x{encoding_profile['height']}@{encoding_profile['framerate']}",
            "video_bitrate_kbps": encoding_profile["video_bitrate_kbps"],
        },
    )

    return {"success": True, "recording": record}


def _format_egress_failure_detail(
    status_int: int,
    egress_info: Any | None = None,
    fallback_msg: str | None = None,
) -> str:
    raw_name = EGRESS_RAW_STATUS_NAMES.get(status_int, f"STATUS_{status_int}")
    err_text = (
        str(getattr(egress_info, "error", "") or "").strip()
        if egress_info is not None
        else ""
    ) or str(fallback_msg or "").strip()
    if err_text:
        return f"Recording failed ({raw_name}): {err_text}"
    return f"Recording ended with status {raw_name} and cannot be stopped."


def _is_livekit_stop_race_error(exc: LiveKitServerError) -> bool:
    msg = (getattr(exc, "message", "") or "").lower()
    return exc.status == 412 or any(
        token in msg
        for token in (
            "cannot be stopped",
            "egress_complete",
            "egress_failed",
            "egress_aborted",
            "egress_limit_reached",
        )
    )


def _ns_timestamp_to_iso(ns_value: int | None) -> str | None:
    if not ns_value or ns_value <= 1_000_000_000_000_000_000:
        return None
    return datetime.fromtimestamp(ns_value / 1_000_000_000, tz=timezone.utc).isoformat()


def extract_egress_file_metadata(
    egress_info: Any,
) -> tuple[str | None, int | None, int | None]:
    """Extract (location, size_bytes, duration_seconds) from file_results or singular file."""
    file_results = getattr(egress_info, "file_results", None) or []
    candidate = file_results[0] if file_results else getattr(egress_info, "file", None)
    if candidate is None:
        return None, None, None

    filename = getattr(candidate, "filename", None) or None
    location = getattr(candidate, "location", None) or None
    size_val = int(getattr(candidate, "size", 0) or 0) or None
    dur_ns = int(getattr(candidate, "duration", 0) or 0)
    duration_seconds = max(1, int(dur_ns // 1_000_000_000)) if dur_ns > 0 else None

    chosen_loc = filename or location
    if not (chosen_loc or size_val or duration_seconds):
        return None, None, None
    return chosen_loc, size_val, duration_seconds


def _build_egress_sync_patch(
    *,
    egress_info: Any,
    existing_row: dict[str, Any],
    default_status: str | None = None,
    include_ending_timestamp: bool = False,
) -> dict[str, Any]:
    mapped = EGRESS_STATUS_MAP.get(
        int(getattr(egress_info, "status", 0)),
        default_status or existing_row.get("status") or "ending",
    )
    info_error = getattr(egress_info, "error", "") or None
    patch: dict[str, Any] = {"status": mapped}
    if info_error:
        patch["error_message"] = info_error

    if include_ending_timestamp and mapped == "ending" and not existing_row.get("ended_at"):
        patch["ended_at"] = datetime.now(timezone.utc).isoformat()

    if mapped in ("complete", "failed"):
        started_ns = int(getattr(egress_info, "started_at", 0) or 0)
        ended_ns = int(getattr(egress_info, "ended_at", 0) or 0)
        if not existing_row.get("ended_at") or existing_row.get("status") != mapped:
            patch["ended_at"] = (
                _ns_timestamp_to_iso(ended_ns) or datetime.now(timezone.utc).isoformat()
            )
        chosen_loc, size_val, dur_secs = extract_egress_file_metadata(egress_info)
        if chosen_loc:
            patch["file_location"] = chosen_loc
        elif existing_row.get("file_location"):
            patch["file_location"] = existing_row.get("file_location")
        if size_val is not None:
            patch["file_size_bytes"] = size_val
        if dur_secs is not None:
            patch["duration_seconds"] = dur_secs
        elif ended_ns > started_ns > 0 and not existing_row.get("duration_seconds"):
            patch["duration_seconds"] = max(
                1, int((ended_ns - started_ns) // 1_000_000_000)
            )
    return patch


def _persist_egress_row_patch(
    *,
    db: Any,
    user_id: str,
    row: dict[str, Any],
    patch: dict[str, Any],
) -> dict[str, Any]:
    try:
        upd = (
            db.table("meeting_egresses")
            .update(patch)
            .eq("id", row["id"])
            .eq("owner_id", user_id)
            .execute()
        )
        if isinstance(upd.data, list) and upd.data:
            return upd.data[0]
        if isinstance(upd.data, dict):
            return upd.data
        return {**row, **patch}
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "meeting_egresses") from exc


async def _fetch_livekit_egress_info(lk_client: Any, egress_id: str) -> Any | None:
    if not egress_id:
        return None
    try:
        resp = await lk_client.egress.list_egress(
            livekit_api.ListEgressRequest(egress_id=egress_id)
        )
        items = getattr(resp, "items", None) or []
        for item in items:
            if getattr(item, "egress_id", None) == egress_id:
                return item
        return None
    except Exception as exc:
        logger.warning(
            "Unable to query LiveKit Egress state for %s: %s",
            egress_id,
            type(exc).__name__,
        )
        return None


def _handle_stop_egress_info_result(
    *,
    db: Any,
    user_id: str,
    room: dict[str, Any],
    room_id: str,
    row: dict[str, Any],
    egress_info: Any,
    already_stopped: bool,
) -> dict[str, Any]:
    egress_id = row["egress_id"]
    status_int = int(getattr(egress_info, "status", 2))
    patch = _build_egress_sync_patch(
        egress_info=egress_info,
        existing_row=row,
        default_status="ending",
        include_ending_timestamp=True,
    )
    updated = _persist_egress_row_patch(db=db, user_id=user_id, row=row, patch=patch)

    if status_int in (4, 5, 6):
        raise HTTPException(
            status_code=502,
            detail=_format_egress_failure_detail(
                status_int, egress_info, row.get("error_message")
            ),
        )

    _write_audit_log(
        db=db,
        actor_id=user_id,
        action="recording_stopped",
        resource_type="meeting_egress",
        resource_id=egress_id,
        metadata={
            "room_id": room_id,
            "meeting_id": room["meeting_id"],
            "status": updated.get("status"),
            "already_stopped": already_stopped,
        },
    )

    if status_int == 3 or updated.get("status") == "complete":
        return {
            "success": True,
            "already_stopped": already_stopped,
            "status": "complete",
            "message": "Recording had already completed and is saved.",
            "recording": updated,
        }

    return {
        "success": True,
        "already_stopped": already_stopped,
        "status": updated.get("status", "ending"),
        "message": (
            "Recording is already finalizing."
            if already_stopped
            else "Recording stopped by host."
        ),
        "recording": updated,
    }


async def stop_room_egress_recording(
    *,
    db: Any,
    user_id: str,
    room_id: str,
) -> dict[str, Any]:
    room = require_verified_host_room(db=db, user_id=user_id, room_id=room_id)

    try:
        active_res = (
            db.table("meeting_egresses")
            .select("*")
            .eq("room_id", room_id)
            .eq("owner_id", user_id)
            .in_("status", ["starting", "active"])
            .order("created_at", desc=True)
            .limit(1)
            .execute()
        )
    except PostgrestAPIError as exc:
        raise classify_postgrest_error(exc, "meeting_egresses") from exc

    row = active_res.data[0] if active_res.data else None
    if row is None:
        try:
            latest_res = (
                db.table("meeting_egresses")
                .select("*")
                .eq("room_id", room_id)
                .eq("owner_id", user_id)
                .order("created_at", desc=True)
                .limit(1)
                .execute()
            )
        except PostgrestAPIError as exc:
            raise classify_postgrest_error(exc, "meeting_egresses") from exc

        if not latest_res.data:
            raise HTTPException(
                status_code=404, detail="No active recording found for this room."
            )
        latest = latest_res.data[0]
        latest_status = str(latest.get("status") or "")
        if latest_status == "complete":
            synced_rows = await sync_pending_egress_rows(
                db=db,
                user_id=user_id,
                rows=[latest],
                room_name=room["room_name"],
            )
            return {
                "success": True,
                "already_stopped": True,
                "status": "complete",
                "message": "Recording had already completed and is saved.",
                "recording": synced_rows[0] if synced_rows else latest,
            }
        if latest_status == "failed":
            raise HTTPException(
                status_code=502,
                detail=_format_egress_failure_detail(
                    4, None, latest.get("error_message")
                ),
            )
        # Status is "ending": inspect LiveKit once to return latest synchronized state cleanly.
        row = latest

    egress_id = row["egress_id"]
    _, lk_http_url, lk_key, lk_secret = load_and_validate_livekit_config()
    clock_offset = await detect_livekit_clock_offset(lk_http_url)
    lk_client = build_livekit_api_client(
        livekit_http_url=lk_http_url,
        api_key=lk_key,
        api_secret=lk_secret,
        clock_offset_seconds=clock_offset,
    )

    try:
        # Step 1: Query latest LiveKit Egress state before issuing stop_egress.
        live_info = await _fetch_livekit_egress_info(lk_client, egress_id)
        if live_info is not None:
            live_status = int(getattr(live_info, "status", 1))
            if live_status in (2, 3, 4, 5, 6):
                return _handle_stop_egress_info_result(
                    db=db,
                    user_id=user_id,
                    room=room,
                    room_id=room_id,
                    row=row,
                    egress_info=live_info,
                    already_stopped=True,
                )

        if row.get("status") == "ending":
            # DB already says ending and LiveKit had no terminal update yet.
            return {
                "success": True,
                "already_stopped": True,
                "status": "ending",
                "message": "Recording is already finalizing.",
                "recording": row,
            }

        # Step 2: Egress is active/starting (or list lookup unavailable) -> send stop_egress.
        try:
            stop_info = await lk_client.egress.stop_egress(
                livekit_api.StopEgressRequest(egress_id=egress_id)
            )
            return _handle_stop_egress_info_result(
                db=db,
                user_id=user_id,
                room=room,
                room_id=room_id,
                row=row,
                egress_info=stop_info,
                already_stopped=False,
            )
        except LiveKitServerError as exc:
            # Step 3: Handle HTTP 412 if Egress completed or failed between pre-check and stop_egress.
            if _is_livekit_stop_race_error(exc):
                race_info = await _fetch_livekit_egress_info(lk_client, egress_id)
                if race_info is not None:
                    return _handle_stop_egress_info_result(
                        db=db,
                        user_id=user_id,
                        room=room,
                        room_id=room_id,
                        row=row,
                        egress_info=race_info,
                        already_stopped=True,
                    )

                msg_upper = (getattr(exc, "message", "") or "").upper()
                if "EGRESS_FAILED" in msg_upper or "EGRESS_ABORTED" in msg_upper or "EGRESS_LIMIT_REACHED" in msg_upper:
                    updated = _persist_egress_row_patch(
                        db=db,
                        user_id=user_id,
                        row=row,
                        patch={
                            "status": "failed",
                            "error_message": exc.message or exc.code,
                            "ended_at": datetime.now(timezone.utc).isoformat(),
                        },
                    )
                    raise HTTPException(
                        status_code=502,
                        detail=f"Failed to stop LiveKit Egress (HTTP {exc.status}): {exc.message or exc.code}.",
                    ) from exc

                if "EGRESS_COMPLETE" in msg_upper:
                    updated = _persist_egress_row_patch(
                        db=db,
                        user_id=user_id,
                        row=row,
                        patch={
                            "status": "complete",
                            "ended_at": row.get("ended_at")
                            or datetime.now(timezone.utc).isoformat(),
                        },
                    )
                    _write_audit_log(
                        db=db,
                        actor_id=user_id,
                        action="recording_stopped",
                        resource_type="meeting_egress",
                        resource_id=egress_id,
                        metadata={
                            "room_id": room_id,
                            "meeting_id": room["meeting_id"],
                            "status": "complete",
                            "already_stopped": True,
                        },
                    )
                    return {
                        "success": True,
                        "already_stopped": True,
                        "status": "complete",
                        "message": "Recording had already completed and is saved.",
                        "recording": updated,
                    }

            raise HTTPException(
                status_code=502,
                detail=f"Failed to stop LiveKit Egress (HTTP {exc.status}): {exc.message or exc.code}.",
            ) from exc
    finally:
        await lk_client.aclose()


async def sync_pending_egress_rows(
    *,
    db: Any,
    user_id: str,
    rows: list[dict[str, Any]],
    room_name: str | None = None,
) -> list[dict[str, Any]]:
    """Sync active/ending rows and backfill missing metadata on completed Egress rows."""
    pending_rows = [
        r
        for r in rows
        if r.get("status") in ("starting", "active", "ending")
        or (r.get("status") == "complete" and not r.get("file_size_bytes"))
    ]
    if not pending_rows:
        return rows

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
            req = (
                livekit_api.ListEgressRequest(room_name=room_name)
                if room_name
                else livekit_api.ListEgressRequest()
            )
            lk_list = await lk_client.egress.list_egress(req)
            by_id = {e.egress_id: e for e in getattr(lk_list, "items", []) or []}
            for r in pending_rows:
                info = by_id.get(r["egress_id"])
                if not info:
                    continue
                mapped = EGRESS_STATUS_MAP.get(int(getattr(info, "status", 0)), r["status"])
                patch = _build_egress_sync_patch(
                    egress_info=info,
                    existing_row=r,
                    default_status=r["status"],
                    include_ending_timestamp=False,
                )

                changed = (
                    patch["status"] != r.get("status")
                    or patch.get("error_message") != r.get("error_message")
                    or (
                        patch.get("file_size_bytes") is not None
                        and patch.get("file_size_bytes") != r.get("file_size_bytes")
                    )
                    or (
                        patch.get("file_location") is not None
                        and patch.get("file_location") != r.get("file_location")
                    )
                    or (
                        patch.get("duration_seconds") is not None
                        and patch.get("duration_seconds") != r.get("duration_seconds")
                    )
                    or (mapped in ("complete", "failed") and r.get("status") != mapped)
                )
                if changed:
                    db.table("meeting_egresses").update(patch).eq("id", r["id"]).eq(
                        "owner_id", user_id
                    ).execute()
                    r.update(patch)
        finally:
            await lk_client.aclose()
    except Exception as exc:
        logger.warning("Unable to sync LiveKit Egress statuses: %s", type(exc).__name__)

    return rows


async def sync_room_egress_status(
    *,
    db: Any,
    user_id: str,
    room_id: str,
) -> dict[str, Any]:
    room = require_verified_host_room(db=db, user_id=user_id, room_id=room_id)
    try:
        res = (
            db.table("meeting_egresses")
            .select("*")
            .eq("room_id", room_id)
            .eq("owner_id", user_id)
            .order("created_at", desc=True)
            .limit(5)
            .execute()
        )
    except PostgrestAPIError as exc:
        if str(getattr(exc, "code", "")).upper() in ("42P01", "PGRST205"):
            return {"recordings": [], "capability": get_egress_capability_status()}
        raise classify_postgrest_error(exc, "meeting_egresses") from exc

    rows = await sync_pending_egress_rows(
        db=db,
        user_id=user_id,
        rows=res.data or [],
        room_name=room["room_name"],
    )
    return {"recordings": rows, "capability": get_egress_capability_status()}
