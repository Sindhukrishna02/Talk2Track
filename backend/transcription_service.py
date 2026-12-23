from __future__ import annotations

import asyncio
import base64
import os
import shutil
import tempfile
from abc import ABC, abstractmethod
from pathlib import Path
from typing import Any

import httpx
from pydantic import BaseModel, Field

from ai_intelligence import (
    AIProviderExecutionError,
    ResolvedProviderConfig,
    _extract_json_payload,
    resolve_ai_provider,
)
from project_assistant import _fetch_postgrest_table

MAX_AUDIO_UPLOAD_BYTES = 50 * 1024 * 1024  # 50 MB
INLINE_AUDIO_THRESHOLD_BYTES = 10 * 1024 * 1024  # 10 MB

# Supported formats verified against Gemini audio input MIME types.
SUPPORTED_AUDIO_EXTENSIONS: dict[str, str] = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".webm": "audio/webm",
    ".ogg": "audio/ogg",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
}

ALLOWED_AUDIO_MIME_ALIASES: dict[str, str] = {
    "audio/mp3": "audio/mpeg",
    "audio/mpeg": "audio/mpeg",
    "audio/mpga": "audio/mpeg",
    "audio/wav": "audio/wav",
    "audio/x-wav": "audio/wav",
    "audio/wave": "audio/wav",
    "audio/m4a": "audio/mp4",
    "audio/x-m4a": "audio/mp4",
    "audio/mp4": "audio/mp4",
    "audio/webm": "audio/webm",
    "video/webm": "audio/webm",
    "audio/ogg": "audio/ogg",
    "application/ogg": "audio/ogg",
    "audio/opus": "audio/ogg",
    "audio/aac": "audio/aac",
    "audio/x-aac": "audio/aac",
    "audio/flac": "audio/flac",
    "audio/x-flac": "audio/flac",
}


class AudioValidationError(ValueError):
    """Raised when an uploaded audio file fails format or size checks."""

    def __init__(self, message: str, status_code: int = 422) -> None:
        super().__init__(message)
        self.status_code = status_code


class TranscriptionProviderNotConfiguredError(RuntimeError):
    """Raised when no audio transcription provider key is configured."""


class TranscriptionExecutionError(RuntimeError):
    """Raised when the transcription provider fails or returns invalid output."""


class TranscriptSegment(BaseModel):
    start_time: str | None = Field(default=None, max_length=32)
    end_time: str | None = Field(default=None, max_length=32)
    speaker: str | None = Field(default=None, max_length=80)
    text: str = Field(min_length=1, max_length=4000)


class AudioTranscriptionResult(BaseModel):
    provider: str
    model: str
    language: str
    full_text: str
    word_count: int
    speaker_identification_supported: bool = False
    segments: list[TranscriptSegment] = Field(default_factory=list)


class _RawTranscriptionPayload(BaseModel):
    full_text: str = Field(default="", max_length=120000)
    segments: list[TranscriptSegment] = Field(default_factory=list)
    speaker_identification_supported: bool = False


TRANSCRIPTION_SYSTEM_PROMPT = """You are Talk2Track Audio Transcription Engine.
Transcribe the spoken audio accurately into structured text grounded strictly in what is heard.

CRITICAL RULES:
- Transcribe verbatim what is spoken. Never invent, extrapolate, or hallucinate words, names, or decisions.
- If the audio is silent or contains no recognizable speech, return {"full_text": "", "speaker_identification_supported": false, "segments": []}.
- Format timestamps as MM:SS (or HH:MM:SS for recordings over 1 hour) when segmenting speech chronologically.
- Speaker labels: If multiple distinct voices are clearly distinguishable, use neutral labels like "Speaker 1", "Speaker 2" (only use a real name if the speaker explicitly introduces themselves in the audio); otherwise set "speaker" to null and "speaker_identification_supported" to false.
- Return ONLY valid JSON matching:
{
  "full_text": "Complete chronological transcript text.",
  "speaker_identification_supported": true,
  "segments": [
    {
      "start_time": "00:00",
      "end_time": "00:18",
      "speaker": "Speaker 1 or null",
      "text": "Exact spoken words for this segment."
    }
  ]
}"""


def normalize_and_validate_audio(
    *,
    filename: str | None,
    content_type: str | None,
    size_bytes: int,
) -> str:
    """Validate audio file size and format against supported Gemini audio formats."""
    if size_bytes <= 0:
        raise AudioValidationError("Uploaded audio file is empty.", status_code=422)

    if size_bytes > MAX_AUDIO_UPLOAD_BYTES:
        max_mb = MAX_AUDIO_UPLOAD_BYTES // (1024 * 1024)
        raise AudioValidationError(
            f"Audio file exceeds the {max_mb} MB limit.",
            status_code=413,
        )

    ext = Path(filename or "").suffix.lower()
    raw_mime = (content_type or "").split(";")[0].strip().lower()

    if ext and ext in SUPPORTED_AUDIO_EXTENSIONS:
        if raw_mime and raw_mime not in ("application/octet-stream", ""):
            if raw_mime not in ALLOWED_AUDIO_MIME_ALIASES:
                raise AudioValidationError(
                    f"Unsupported audio MIME type '{raw_mime}'. Supported formats: {', '.join(SUPPORTED_AUDIO_EXTENSIONS.keys())}.",
                    status_code=415,
                )
            return ALLOWED_AUDIO_MIME_ALIASES[raw_mime]
        return SUPPORTED_AUDIO_EXTENSIONS[ext]

    if raw_mime and raw_mime in ALLOWED_AUDIO_MIME_ALIASES:
        return ALLOWED_AUDIO_MIME_ALIASES[raw_mime]

    raise AudioValidationError(
        f"Unsupported audio format '{ext or raw_mime or 'unknown'}'. Supported formats: {', '.join(SUPPORTED_AUDIO_EXTENSIONS.keys())}.",
        status_code=415,
    )


def _resolve_gemini_audio_config() -> ResolvedProviderConfig:
    cfg = resolve_ai_provider()
    if cfg and cfg.provider == "gemini":
        return cfg

    # If AI_PROVIDER was set to another provider, check if Gemini key is still configured
    # without introducing any new paid service or key requirement.
    gemini_key = (
        os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY") or ""
    ).strip()
    if gemini_key:
        model = (os.getenv("GEMINI_MODEL") or "gemini-3.5-flash-lite").strip()
        return ResolvedProviderConfig(provider="gemini", model=model, api_key=gemini_key)

    raise TranscriptionProviderNotConfiguredError(
        "Audio transcription requires a Gemini API key (GEMINI_API_KEY or GOOGLE_API_KEY) configured in backend/.env."
    )


def get_voice_status() -> dict[str, Any]:
    """Return non-sensitive audio transcription capability metadata."""
    try:
        cfg = _resolve_gemini_audio_config()
        configured = True
        provider = cfg.provider
        model = cfg.model
        message = f"Audio transcription ready via {cfg.provider} ({cfg.model})."
    except TranscriptionProviderNotConfiguredError as exc:
        configured = False
        provider = None
        model = None
        message = str(exc)

    return {
        "configured": configured,
        "provider": provider,
        "model": model,
        "supported_extensions": list(SUPPORTED_AUDIO_EXTENSIONS.keys()),
        "supported_mime_types": sorted(set(ALLOWED_AUDIO_MIME_ALIASES.values())),
        "max_file_size_bytes": MAX_AUDIO_UPLOAD_BYTES,
        "max_file_size_mb": MAX_AUDIO_UPLOAD_BYTES // (1024 * 1024),
        "message": message,
    }


async def verify_meeting_ownership(
    *,
    access_token: str,
    user_id: str,
    meeting_id: str,
) -> dict[str, Any]:
    """Verify the authenticated user owns the target meeting via Supabase RLS."""
    supabase_url = (os.getenv("SUPABASE_URL") or "").strip()
    supabase_key = (os.getenv("SUPABASE_KEY") or "").strip()
    if not supabase_url or not supabase_key:
        raise TranscriptionProviderNotConfiguredError(
            "Supabase credentials are missing on the backend."
        )

    async with httpx.AsyncClient(timeout=15.0) as client:
        rows = await _fetch_postgrest_table(
            client,
            supabase_url,
            supabase_key,
            access_token,
            "meetings",
            {
                "select": "id,owner_id,project_id,title,scheduled_at",
                "id": f"eq.{meeting_id}",
                "owner_id": f"eq.{user_id}",
                "limit": "1",
            },
        )

    if not rows:
        raise PermissionError("Meeting not found or access denied.")
    return rows[0]


class BaseTranscriptionProvider(ABC):
    """Provider abstraction for audio transcription backends."""

    @abstractmethod
    async def transcribe_audio(
        self,
        *,
        audio_bytes: bytes,
        mime_type: str,
        language: str,
        meeting_title: str | None = None,
    ) -> AudioTranscriptionResult:
        """Transcribe uploaded audio bytes into structured segments."""


class GeminiTranscriptionProvider(BaseTranscriptionProvider):
    """Audio transcription powered by the configured Gemini multimodal API."""

    def __init__(self, cfg: ResolvedProviderConfig) -> None:
        self.cfg = cfg

    async def _upload_via_files_api(
        self,
        client: httpx.AsyncClient,
        *,
        audio_bytes: bytes,
        mime_type: str,
    ) -> tuple[str, str]:
        """Upload large audio via Gemini resumable Files API and return (file_uri, file_name)."""
        start_resp = await client.post(
            "https://generativelanguage.googleapis.com/upload/v1beta/files",
            headers={
                "x-goog-api-key": self.cfg.api_key,
                "X-Goog-Upload-Protocol": "resumable",
                "X-Goog-Upload-Command": "start",
                "X-Goog-Upload-Header-Content-Length": str(len(audio_bytes)),
                "X-Goog-Upload-Header-Content-Type": mime_type,
                "Content-Type": "application/json",
            },
            json={"file": {"display_name": "meeting-audio"}},
        )
        if start_resp.status_code >= 400:
            raise TranscriptionExecutionError(
                f"Gemini Files upload initialization failed (HTTP {start_resp.status_code})."
            )

        upload_url = start_resp.headers.get("x-goog-upload-url")
        if not upload_url:
            raise TranscriptionExecutionError(
                "Gemini Files API did not return an upload URL."
            )

        finish_resp = await client.post(
            upload_url,
            headers={
                "Content-Length": str(len(audio_bytes)),
                "X-Goog-Upload-Offset": "0",
                "X-Goog-Upload-Command": "upload, finalize",
            },
            content=audio_bytes,
        )
        if finish_resp.status_code >= 400:
            raise TranscriptionExecutionError(
                f"Gemini audio file upload failed (HTTP {finish_resp.status_code})."
            )

        info = finish_resp.json().get("file") or {}
        file_uri = str(info.get("uri") or "")
        file_name = str(info.get("name") or "")
        if not file_uri:
            raise TranscriptionExecutionError(
                "Gemini Files API did not return a file URI."
            )

        # Wait briefly if file state is PROCESSING.
        state = str(info.get("state") or "ACTIVE")
        attempts = 0
        while state == "PROCESSING" and attempts < 10 and file_name:
            await asyncio.sleep(1.0)
            attempts += 1
            poll_resp = await client.get(
                f"https://generativelanguage.googleapis.com/v1beta/{file_name}",
                headers={"x-goog-api-key": self.cfg.api_key},
            )
            if poll_resp.status_code == 200:
                state = str(poll_resp.json().get("state") or "ACTIVE")
                if state == "FAILED":
                    raise TranscriptionExecutionError(
                        "Gemini failed to process the uploaded audio file."
                    )

        return file_uri, file_name

    async def _delete_gemini_file(
        self, client: httpx.AsyncClient, file_name: str
    ) -> None:
        if not file_name:
            return
        try:
            await client.delete(
                f"https://generativelanguage.googleapis.com/v1beta/{file_name}",
                headers={"x-goog-api-key": self.cfg.api_key},
            )
        except httpx.HTTPError:
            pass

    async def transcribe_audio(
        self,
        *,
        audio_bytes: bytes,
        mime_type: str,
        language: str,
        meeting_title: str | None = None,
    ) -> AudioTranscriptionResult:
        model_id = self.cfg.model.removeprefix("models/").strip()
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_id}:generateContent"

        context_lines = [f"Expected primary language: {language}"]
        if meeting_title:
            context_lines.append(f"Meeting title context: {meeting_title.strip()}")
        prompt_text = (
            "\n".join(context_lines)
            + "\nTranscribe this meeting recording accurately with timestamps."
        )

        generation_config: dict[str, Any] = {
            "temperature": 0.1,
            "responseMimeType": "application/json",
        }
        if model_id.startswith("gemini-3"):
            generation_config["thinkingConfig"] = {"thinkingLevel": "LOW"}

        uploaded_file_name = ""
        try:
            async with httpx.AsyncClient(timeout=180.0) as client:
                if len(audio_bytes) <= INLINE_AUDIO_THRESHOLD_BYTES:
                    b64_audio = base64.b64encode(audio_bytes).decode("ascii")
                    media_part: dict[str, Any] = {
                        "inlineData": {"mimeType": mime_type, "data": b64_audio}
                    }
                else:
                    file_uri, uploaded_file_name = await self._upload_via_files_api(
                        client, audio_bytes=audio_bytes, mime_type=mime_type
                    )
                    media_part = {
                        "fileData": {"mimeType": mime_type, "fileUri": file_uri}
                    }

                resp: httpx.Response | None = None
                for attempt in range(3):
                    resp = await client.post(
                        url,
                        headers={
                            "x-goog-api-key": self.cfg.api_key,
                            "Content-Type": "application/json",
                        },
                        json={
                            "systemInstruction": {
                                "parts": [{"text": TRANSCRIPTION_SYSTEM_PROMPT}]
                            },
                            "contents": [
                                {
                                    "role": "user",
                                    "parts": [{"text": prompt_text}, media_part],
                                }
                            ],
                            "generationConfig": generation_config,
                        },
                    )
                    if resp.status_code not in (429, 503) or attempt == 2:
                        break
                    await asyncio.sleep(1.5 * (attempt + 1))

                assert resp is not None
                if resp.status_code >= 400:
                    detail_msg = ""
                    try:
                        err_body = resp.json()
                        if isinstance(err_body, dict) and isinstance(
                            err_body.get("error"), dict
                        ):
                            detail_msg = str(
                                err_body["error"].get("message") or ""
                            ).strip()
                    except Exception:
                        detail_msg = ""
                    suffix = f": {detail_msg}" if detail_msg else ""
                    raise TranscriptionExecutionError(
                        f"Gemini transcription returned HTTP {resp.status_code}{suffix}"
                    )

                data = resp.json()
                if uploaded_file_name:
                    await self._delete_gemini_file(client, uploaded_file_name)
                    uploaded_file_name = ""
        except httpx.HTTPError as exc:
            raise TranscriptionExecutionError(
                "Network error communicating with Gemini transcription service."
            ) from exc
        finally:
            if uploaded_file_name:
                async with httpx.AsyncClient(timeout=15.0) as cleanup_client:
                    await self._delete_gemini_file(cleanup_client, uploaded_file_name)

        try:
            parts = data["candidates"][0]["content"]["parts"]
            text_chunks = [
                part["text"]
                for part in parts
                if isinstance(part, dict)
                and not part.get("thought")
                and isinstance(part.get("text"), str)
            ]
            if not text_chunks:
                text_chunks = [
                    part["text"]
                    for part in parts
                    if isinstance(part, dict) and isinstance(part.get("text"), str)
                ]
            raw_text = "\n".join(text_chunks)
        except (KeyError, IndexError, TypeError) as exc:
            raise TranscriptionExecutionError(
                "Unexpected response structure from Gemini transcription service."
            ) from exc

        try:
            parsed_dict = _extract_json_payload(raw_text)
            parsed = _RawTranscriptionPayload.model_validate(parsed_dict)
        except (AIProviderExecutionError, Exception) as exc:
            raise TranscriptionExecutionError(
                "Transcription provider response failed validation."
            ) from exc

        full_text = parsed.full_text.strip()
        if not full_text and parsed.segments:
            full_text = "\n".join(
                f"{f'[{seg.start_time}] ' if seg.start_time else ''}"
                f"{f'{seg.speaker}: ' if seg.speaker else ''}"
                f"{seg.text.strip()}"
                for seg in parsed.segments
            ).strip()

        word_count = len(full_text.split()) if full_text else 0
        has_speakers = parsed.speaker_identification_supported and any(
            bool(seg.speaker) for seg in parsed.segments
        )

        return AudioTranscriptionResult(
            provider=self.cfg.provider,
            model=self.cfg.model,
            language=language,
            full_text=full_text,
            word_count=word_count,
            speaker_identification_supported=has_speakers,
            segments=parsed.segments,
        )


def resolve_ffmpeg_binary() -> str:
    """Locate ffmpeg binary for MP4 audio extraction without exposing secrets."""
    configured = (os.getenv("FFMPEG_PATH") or "").strip()
    if configured:
        return configured
    found = shutil.which("ffmpeg")
    if found:
        return found
    raise TranscriptionProviderNotConfiguredError(
        "FFmpeg is required on the backend PATH (or set FFMPEG_PATH) to extract audio from MP4 video recordings."
    )


async def extract_audio_from_mp4(
    mp4_bytes: bytes,
    *,
    ffmpeg_bin: str | None = None,
    max_audio_bytes: int = MAX_AUDIO_UPLOAD_BYTES,
    timeout_seconds: float = 120.0,
) -> tuple[bytes, str]:
    """Safely extract mono 16kHz MP3 audio from MP4 bytes inside an auto-cleaned temp directory."""
    if not mp4_bytes:
        raise AudioValidationError("Video recording payload is empty.", status_code=422)

    ffmpeg_cmd = ffmpeg_bin or resolve_ffmpeg_binary()

    with tempfile.TemporaryDirectory(prefix="t2t_mp4_audio_") as tmp_dir:
        tmp_path = Path(tmp_dir)
        input_mp4 = tmp_path / "recording.mp4"
        output_mp3 = tmp_path / "audio.mp3"
        input_mp4.write_bytes(mp4_bytes)

        proc = await asyncio.create_subprocess_exec(
            ffmpeg_cmd,
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            str(input_mp4),
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "64k",
            str(output_mp3),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            _, stderr_bytes = await asyncio.wait_for(
                proc.communicate(), timeout=timeout_seconds
            )
        except asyncio.TimeoutError as exc:
            proc.kill()
            await proc.wait()
            raise TranscriptionExecutionError(
                "Timed out while extracting audio from the video recording."
            ) from exc

        stderr_text = (stderr_bytes or b"").decode("utf-8", errors="ignore").lower()
        if proc.returncode != 0:
            if (
                "does not contain any stream" in stderr_text
                or "matches no streams" in stderr_text
                or "output file #0 does not contain any stream" in stderr_text
            ):
                raise AudioValidationError(
                    "This video recording does not contain a spoken audio track.",
                    status_code=422,
                )
            raise TranscriptionExecutionError(
                "Unable to extract an audio track from the recorded MP4 file."
            )

        if not output_mp3.exists() or output_mp3.stat().st_size == 0:
            raise AudioValidationError(
                "No extractable audio stream was found in this video recording.",
                status_code=422,
            )

        audio_bytes = output_mp3.read_bytes()

    if len(audio_bytes) > max_audio_bytes:
        max_mb = max_audio_bytes // (1024 * 1024)
        raise AudioValidationError(
            f"Extracted audio exceeds the {max_mb} MB transcription limit.",
            status_code=413,
        )

    return audio_bytes, "audio/mpeg"


def format_segments_as_transcript(
    segments: list[TranscriptSegment],
    fallback_full_text: str = "",
) -> str:
    """Format timestamped/speaker-labeled segments into chronological transcript lines."""
    lines: list[str] = []
    for seg in segments:
        text = seg.text.strip()
        if not text:
            continue
        ts_prefix = ""
        if seg.start_time:
            end_part = f"–{seg.end_time}" if seg.end_time else ""
            ts_prefix = f"[{seg.start_time}{end_part}] "
        speaker_prefix = f"{seg.speaker.strip()}: " if seg.speaker and seg.speaker.strip() else ""
        lines.append(f"{ts_prefix}{speaker_prefix}{text}")

    if lines:
        return "\n".join(lines).strip()
    return fallback_full_text.strip()


def get_transcription_provider() -> BaseTranscriptionProvider:
    cfg = _resolve_gemini_audio_config()
    return GeminiTranscriptionProvider(cfg)
