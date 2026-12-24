from __future__ import annotations

import asyncio
import json
import os
import re
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any, Literal

import httpx
from dotenv import load_dotenv
from google import genai
from google.genai import errors as genai_errors
from google.genai import types as genai_types
from google.genai._gaos.errors.genaierror import GenAiError
from pydantic import BaseModel, Field, field_validator

try:
    import httpx2
except ImportError:  # pragma: no cover - installed with google-genai
    httpx2 = None  # type: ignore[assignment]

BACKEND_ENV_PATH = Path(__file__).resolve().parent / ".env"
_LAST_ENV_MTIME: float | None = None


SUPPORTED_PROVIDERS = ("openai", "gemini", "anthropic")
DEFAULT_MODELS = {
    "openai": "gpt-4o-mini",
    "gemini": "gemini-3.5-flash-lite",
    "anthropic": "claude-3-5-haiku-latest",
}

SYSTEM_PROMPT = """You are Talk2Track AI Meeting Intelligence.
Analyze the provided meeting transcript and extract structured intelligence strictly grounded in the text.

CRITICAL GROUNDING RULES:
- Never invent, extrapolate, or assume meeting decisions, commitments, owners, deadlines, or risks.
- Only include a decision if it was clearly agreed upon or decided in the transcript. If none, return [].
- Only include an action item if someone explicitly committed to or was assigned a task/follow-up. If none, return [].
- For each action item, only set `suggested_owner` if a person/role is clearly named for that task in the transcript; otherwise use null.
- For each action item, only set `due_date` (strictly YYYY-MM-DD) if an explicit calendar date is stated or directly resolves from the transcript; otherwise use null.
- For `priority`, use one of: "low", "medium", "high", "urgent" based on explicit urgency/impact in the transcript (default "medium").
- Only include risks, blockers, or unresolved questions actually raised in the transcript.

Return ONLY valid JSON with this exact structure:
{
  "summary": "Concise 2-4 sentence executive summary of the meeting.",
  "detailed_summary": "Thorough paragraph summarizing context, discussions, outcomes, and next steps.",
  "topics": ["Main discussion topic 1", "Main discussion topic 2"],
  "key_points": ["Key discussion point 1", "Key discussion point 2"],
  "decisions": [
    { "decision": "Exact decision agreed", "owner": "Name or null", "context": "Brief supporting context or null" }
  ],
  "action_items": [
    {
      "title": "Short actionable task title",
      "description": "Specific context from the transcript",
      "suggested_owner": "Person name or null",
      "priority": "low|medium|high|urgent",
      "due_date": "YYYY-MM-DD or null"
    }
  ],
  "unresolved_questions": ["Open question left unresolved or []"],
  "risks": [
    {
      "risk": "Risk, blocker, or unresolved question",
      "kind": "risk|blocker|question",
      "severity": "low|medium|high",
      "owner": "Person name or null"
    }
  ],
  "follow_up_recommendations": ["Grounded follow-up recommendation 1"]
}"""


class DecisionItem(BaseModel):
    decision: str = Field(min_length=1, max_length=500)
    owner: str | None = Field(default=None, max_length=120)
    context: str | None = Field(default=None, max_length=500)


class ActionItemExtraction(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=1000)
    suggested_owner: str | None = Field(default=None, max_length=120)
    priority: Literal["low", "medium", "high", "urgent"] = "medium"
    due_date: str | None = None

    @field_validator("priority", mode="before")
    @classmethod
    def normalize_priority(cls, value: object) -> str:
        if isinstance(value, str):
            normalized = value.strip().lower()
            if normalized in ("low", "medium", "high", "urgent"):
                return normalized
        return "medium"

    @field_validator("due_date", mode="before")
    @classmethod
    def validate_due_date(cls, value: object) -> str | None:
        if not isinstance(value, str):
            return None
        candidate = value.strip()
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", candidate):
            return None
        try:
            date.fromisoformat(candidate)
            return candidate
        except ValueError:
            return None


class RiskItem(BaseModel):
    risk: str = Field(min_length=1, max_length=500)
    kind: Literal["risk", "blocker", "question"] = "risk"
    severity: Literal["low", "medium", "high"] = "medium"
    owner: str | None = Field(default=None, max_length=120)

    @field_validator("kind", mode="before")
    @classmethod
    def normalize_kind(cls, value: object) -> str:
        if isinstance(value, str):
            normalized = value.strip().lower()
            if normalized in ("risk", "blocker", "question"):
                return normalized
        return "risk"

    @field_validator("severity", mode="before")
    @classmethod
    def normalize_severity(cls, value: object) -> str:
        if isinstance(value, str):
            normalized = value.strip().lower()
            if normalized in ("low", "medium", "high"):
                return normalized
        return "medium"


class MeetingAnalysisOutput(BaseModel):
    summary: str = Field(min_length=1, max_length=2500)
    detailed_summary: str = Field(default="", max_length=6000)
    topics: list[str] = Field(default_factory=list)
    key_points: list[str] = Field(default_factory=list)
    decisions: list[DecisionItem] = Field(default_factory=list)
    action_items: list[ActionItemExtraction] = Field(default_factory=list)
    unresolved_questions: list[str] = Field(default_factory=list)
    risks: list[RiskItem] = Field(default_factory=list)
    follow_up_recommendations: list[str] = Field(default_factory=list)


WHITEBOARD_SYSTEM_PROMPT = """You are Talk2Track AI Whiteboard Intelligence.
Analyze the provided text notes, sticky notes, and shape labels extracted from a live meeting whiteboard.

CRITICAL GROUNDING RULES:
- Extract ONLY notes, decisions, and action items explicitly present on the whiteboard.
- Never invent or fabricate names, dates, decisions, or tasks not written on the board.
- If no clear decision is written, return [].
- If no actionable task is written, return [].
- Keep `summary_addition` to 1-3 concise factual sentences summarizing what was written on the whiteboard.

Return ONLY valid JSON with this exact structure:
{
  "important_notes": ["Concise note 1"],
  "decisions": [
    { "decision": "Exact decision written", "owner": "Name or null", "context": "Brief whiteboard context or null" }
  ],
  "action_items": [
    {
      "title": "Actionable task title",
      "description": "Context from whiteboard sticky/text",
      "suggested_owner": "Name or null",
      "priority": "low|medium|high|urgent",
      "due_date": "YYYY-MM-DD or null"
    }
  ],
  "summary_addition": "Concise summary paragraph integrating whiteboard content."
}"""


class WhiteboardAnalysisOutput(BaseModel):
    important_notes: list[str] = Field(default_factory=list)
    decisions: list[DecisionItem] = Field(default_factory=list)
    action_items: list[ActionItemExtraction] = Field(default_factory=list)
    summary_addition: str = Field(default="", max_length=2500)


class AIProviderNotConfiguredError(RuntimeError):
    """Raised when no AI provider API key is configured on the backend."""


class AIProviderExecutionError(RuntimeError):
    """Raised when the configured AI provider fails or returns invalid output."""


@dataclass(frozen=True)
class ResolvedProviderConfig:
    provider: str
    model: str
    api_key: str


def _env_value(name: str) -> str:
    return (os.getenv(name) or "").strip()


def resolve_ai_provider() -> ResolvedProviderConfig | None:
    """Inspect backend environment variables for a configured AI provider."""
    global _LAST_ENV_MTIME
    if BACKEND_ENV_PATH.exists():
        mtime = BACKEND_ENV_PATH.stat().st_mtime
        if _LAST_ENV_MTIME != mtime:
            load_dotenv(dotenv_path=BACKEND_ENV_PATH, override=True)
            _LAST_ENV_MTIME = mtime

    explicit = _env_value("AI_PROVIDER").lower()
    candidates = [explicit] if explicit in SUPPORTED_PROVIDERS else list(SUPPORTED_PROVIDERS)

    for provider in candidates:
        if provider == "openai":
            key = _env_value("OPENAI_API_KEY")
            if key:
                return ResolvedProviderConfig(
                    provider="openai",
                    model=_env_value("OPENAI_MODEL") or DEFAULT_MODELS["openai"],
                    api_key=key,
                )
        elif provider == "gemini":
            key = _env_value("GEMINI_API_KEY") or _env_value("GOOGLE_API_KEY")
            if key:
                return ResolvedProviderConfig(
                    provider="gemini",
                    model=_env_value("GEMINI_MODEL") or DEFAULT_MODELS["gemini"],
                    api_key=key,
                )
        elif provider == "anthropic":
            key = _env_value("ANTHROPIC_API_KEY")
            if key:
                return ResolvedProviderConfig(
                    provider="anthropic",
                    model=_env_value("ANTHROPIC_MODEL") or DEFAULT_MODELS["anthropic"],
                    api_key=key,
                )

    return None


def get_ai_status() -> dict[str, object]:
    """Return non-sensitive AI configuration metadata."""
    resolved = resolve_ai_provider()
    if resolved is None:
        return {
            "configured": False,
            "provider": None,
            "model": None,
            "supported_providers": list(SUPPORTED_PROVIDERS),
            "required_env_options": [
                "OPENAI_API_KEY",
                "GEMINI_API_KEY (or GOOGLE_API_KEY)",
                "ANTHROPIC_API_KEY",
            ],
            "message": (
                "No AI provider API key is configured on the FastAPI backend. "
                "Add OPENAI_API_KEY, GEMINI_API_KEY, or ANTHROPIC_API_KEY to backend/.env and restart the backend."
            ),
        }

    return {
        "configured": True,
        "provider": resolved.provider,
        "model": resolved.model,
        "supported_providers": list(SUPPORTED_PROVIDERS),
        "required_env_options": [],
        "message": f"AI Meeting Intelligence ready ({resolved.provider} · {resolved.model}).",
    }


def _extract_json_payload(raw_text: str) -> dict[str, object]:
    cleaned = raw_text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start == -1 or end == -1 or end <= start:
        raise AIProviderExecutionError("AI provider did not return a JSON object.")
    try:
        parsed = json.loads(cleaned[start : end + 1])
    except json.JSONDecodeError as exc:
        raise AIProviderExecutionError("AI provider returned malformed JSON.") from exc
    if not isinstance(parsed, dict):
        raise AIProviderExecutionError("AI provider JSON payload must be an object.")
    return parsed


def _build_user_prompt(
    transcript: str,
    meeting_title: str | None = None,
    project_name: str | None = None,
    meeting_date: str | None = None,
) -> str:
    context_lines = []
    if meeting_title:
        context_lines.append(f"Meeting title: {meeting_title.strip()}")
    if project_name:
        context_lines.append(f"Project: {project_name.strip()}")
    if meeting_date:
        context_lines.append(f"Meeting date: {meeting_date.strip()}")
    context_header = "\n".join(context_lines)
    if context_header:
        return f"{context_header}\n\nTranscript:\n{transcript}"
    return f"Transcript:\n{transcript}"


async def _call_openai(cfg: ResolvedProviderConfig, user_prompt: str) -> str:
    async with httpx.AsyncClient(timeout=60.0) as client:
        resp = await client.post(
            "https://api.openai.com/v1/chat/completions",
            headers={
                "Authorization": f"Bearer {cfg.api_key}",
                "Content-Type": "application/json",
            },
            json={
                "model": cfg.model,
                "temperature": 0.1,
                "response_format": {"type": "json_object"},
                "messages": [
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {"role": "user", "content": user_prompt},
                ],
            },
        )
    if resp.status_code >= 400:
        raise AIProviderExecutionError(f"OpenAI API returned HTTP {resp.status_code}.")
    data = resp.json()
    try:
        return str(data["choices"][0]["message"]["content"])
    except (KeyError, IndexError, TypeError) as exc:
        raise AIProviderExecutionError("Unexpected response structure from OpenAI API.") from exc


def normalize_gemini_model_id(model: str | None) -> str:
    cleaned = (model or "").strip().removeprefix("models/").strip()
    return cleaned or DEFAULT_MODELS["gemini"]


def create_gemini_client(*, api_key: str, timeout_ms: int = 60_000) -> genai.Client:
    """Initialize the official Google Gen AI SDK client with explicit request timeout."""
    return genai.Client(
        api_key=api_key,
        http_options=genai_types.HttpOptions(timeout=timeout_ms),
    )


def gemini_network_exceptions() -> tuple[type[BaseException], ...]:
    if httpx2 is not None:
        return (httpx.HTTPError, httpx2.HTTPError, OSError, TimeoutError)
    return (httpx.HTTPError, OSError, TimeoutError)


def extract_gemini_error_details(exc: BaseException) -> tuple[int | None, str]:
    """Extract safe HTTP status code and detail message from google-genai errors."""
    status_code: Any = None
    message = ""
    if isinstance(exc, GenAiError):
        status_code = getattr(exc, "status_code", None)
        data = getattr(exc, "data", None)
        err_obj = getattr(data, "error", None) if data is not None else None
        message = (
            str(getattr(err_obj, "message", "") or "").strip()
            or str(getattr(exc, "message", "") or "").strip()
            or str(exc).strip()
        )
    elif isinstance(exc, genai_errors.APIError):
        status_code = getattr(exc, "code", None)
        message = (
            str(getattr(exc, "message", "") or "").strip() or str(exc).strip()
        )
    else:
        message = str(exc).strip()

    parsed_code = status_code if isinstance(status_code, int) else None
    return parsed_code, message


def extract_gemini_interaction_text(interaction: Any) -> str:
    """Extract response text from a Google Gen AI Interaction or its model_output steps."""
    status_val = str(getattr(interaction, "status", "") or "").strip().lower()
    if status_val == "failed":
        errs = getattr(interaction, "errors", None) or []
        err_msg = ""
        if isinstance(errs, list) and errs:
            first = errs[0]
            err_msg = str(
                getattr(first, "message", None) or (first.get("message") if isinstance(first, dict) else "") or ""
            ).strip()
        suffix = f": {err_msg}" if err_msg else ""
        raise ValueError(f"Gemini interaction failed{suffix}")

    output_text = getattr(interaction, "output_text", None)
    if isinstance(output_text, str) and output_text.strip():
        return output_text

    chunks: list[str] = []
    for step in getattr(interaction, "steps", None) or []:
        if getattr(step, "type", None) != "model_output":
            continue
        for part in getattr(step, "content", None) or []:
            if getattr(part, "type", None) == "text":
                text_val = getattr(part, "text", None)
                if isinstance(text_val, str) and text_val.strip():
                    chunks.append(text_val)
    if chunks:
        return "\n".join(chunks)
    raise ValueError("No text output returned from Gemini interaction.")


async def call_gemini_json(
    cfg: ResolvedProviderConfig,
    *,
    system_prompt: str,
    user_prompt: str,
    thinking_level: str = "LOW",
) -> str:
    """Call Gemini Interactions API via Google Gen AI SDK and extract JSON text."""
    model_id = normalize_gemini_model_id(cfg.model)
    normalized_thinking = (thinking_level or "low").strip().lower()
    if normalized_thinking not in ("minimal", "low", "medium", "high", "xhigh"):
        normalized_thinking = "low"

    create_kwargs: dict[str, Any] = {
        "model": model_id,
        "system_instruction": system_prompt,
        "input": user_prompt,
        "response_format": {"type": "text", "mime_type": "application/json"},
        "store": False,
    }
    if model_id.startswith("gemini-3"):
        create_kwargs["generation_config"] = {"thinking_level": normalized_thinking}

    client = create_gemini_client(api_key=cfg.api_key, timeout_ms=60_000)
    interaction: Any = None
    try:
        async with client.aio as aclient:
            for attempt in range(3):
                try:
                    interaction = await aclient.interactions.create(**create_kwargs)
                    break
                except (genai_errors.APIError, GenAiError) as exc:
                    status_code, detail_msg = extract_gemini_error_details(exc)
                    if status_code in (429, 503) and attempt < 2:
                        await asyncio.sleep(1.0 * (attempt + 1))
                        continue
                    suffix = f": {detail_msg}" if detail_msg else ""
                    status_label = status_code if status_code is not None else "error"
                    raise AIProviderExecutionError(
                        f"Gemini API returned HTTP {status_label}{suffix}"
                    ) from exc
    except AIProviderExecutionError:
        raise
    except gemini_network_exceptions() as exc:
        raise AIProviderExecutionError(
            "Network error communicating with Gemini AI provider."
        ) from exc

    try:
        return extract_gemini_interaction_text(interaction)
    except (KeyError, IndexError, TypeError, ValueError) as exc:
        raise AIProviderExecutionError("Unexpected response structure from Gemini API.") from exc


async def _call_gemini(cfg: ResolvedProviderConfig, user_prompt: str) -> str:
    return await call_gemini_json(
        cfg,
        system_prompt=SYSTEM_PROMPT,
        user_prompt=user_prompt,
        thinking_level="LOW",
    )


async def _call_anthropic(cfg: ResolvedProviderConfig, user_prompt: str) -> str:
    async with httpx.AsyncClient(timeout=60.0) as client:
        resp = await client.post(
            "https://api.anthropic.com/v1/messages",
            headers={
                "x-api-key": cfg.api_key,
                "anthropic-version": "2023-06-01",
                "Content-Type": "application/json",
            },
            json={
                "model": cfg.model,
                "max_tokens": 2048,
                "temperature": 0.1,
                "system": SYSTEM_PROMPT,
                "messages": [{"role": "user", "content": user_prompt}],
            },
        )
    if resp.status_code >= 400:
        raise AIProviderExecutionError(f"Anthropic API returned HTTP {resp.status_code}.")
    data = resp.json()
    try:
        return str(data["content"][0]["text"])
    except (KeyError, IndexError, TypeError) as exc:
        raise AIProviderExecutionError("Unexpected response structure from Anthropic API.") from exc


async def analyze_meeting_transcript(
    *,
    transcript: str,
    meeting_title: str | None = None,
    project_name: str | None = None,
    meeting_date: str | None = None,
) -> tuple[MeetingAnalysisOutput, ResolvedProviderConfig]:
    """Analyze a meeting transcript using the configured backend AI provider."""
    cfg = resolve_ai_provider()
    if cfg is None:
        raise AIProviderNotConfiguredError(
            "No AI provider API key is configured on the FastAPI backend. "
            "Set OPENAI_API_KEY, GEMINI_API_KEY, or ANTHROPIC_API_KEY in backend/.env and restart the backend."
        )

    user_prompt = _build_user_prompt(
        transcript=transcript,
        meeting_title=meeting_title,
        project_name=project_name,
        meeting_date=meeting_date,
    )

    try:
        if cfg.provider == "openai":
            raw = await _call_openai(cfg, user_prompt)
        elif cfg.provider == "gemini":
            raw = await _call_gemini(cfg, user_prompt)
        elif cfg.provider == "anthropic":
            raw = await _call_anthropic(cfg, user_prompt)
        else:
            raise AIProviderNotConfiguredError(f"Unsupported AI provider: {cfg.provider}")
    except httpx.HTTPError as exc:
        raise AIProviderExecutionError("Network error communicating with AI provider.") from exc

    payload = _extract_json_payload(raw)
    try:
        analysis = MeetingAnalysisOutput.model_validate(payload)
    except Exception as exc:
        raise AIProviderExecutionError("AI provider output failed schema validation.") from exc

    return analysis, cfg


async def analyze_whiteboard_content(
    *,
    whiteboard_text: str,
    meeting_title: str | None = None,
) -> tuple[WhiteboardAnalysisOutput, ResolvedProviderConfig]:
    """Extract notes, decisions, and action items strictly grounded in whiteboard text."""
    cfg = resolve_ai_provider()
    if cfg is None:
        raise AIProviderNotConfiguredError(
            "No AI provider API key is configured on the FastAPI backend."
        )

    cleaned = whiteboard_text.strip()
    if len(cleaned) < 4:
        raise ValueError("Whiteboard contains insufficient text to analyze.")

    prompt = (
        f"Meeting title: {meeting_title or 'Video Meeting'}\n"
        f"Whiteboard text, sticky notes, and shape labels:\n---\n{cleaned}\n---"
    )

    try:
        if cfg.provider == "gemini":
            raw = await call_gemini_json(
                cfg,
                system_prompt=WHITEBOARD_SYSTEM_PROMPT,
                user_prompt=prompt,
                thinking_level="LOW",
            )
        elif cfg.provider == "openai":
            async with httpx.AsyncClient(timeout=60.0) as client:
                resp = await client.post(
                    "https://api.openai.com/v1/chat/completions",
                    headers={
                        "Authorization": f"Bearer {cfg.api_key}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": cfg.model,
                        "temperature": 0.1,
                        "response_format": {"type": "json_object"},
                        "messages": [
                            {"role": "system", "content": WHITEBOARD_SYSTEM_PROMPT},
                            {"role": "user", "content": prompt},
                        ],
                    },
                )
            if resp.status_code >= 400:
                raise AIProviderExecutionError(f"OpenAI API returned HTTP {resp.status_code}.")
            raw = str(resp.json()["choices"][0]["message"]["content"])
        elif cfg.provider == "anthropic":
            async with httpx.AsyncClient(timeout=60.0) as client:
                resp = await client.post(
                    "https://api.anthropic.com/v1/messages",
                    headers={
                        "x-api-key": cfg.api_key,
                        "anthropic-version": "2023-06-01",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": cfg.model,
                        "max_tokens": 1500,
                        "temperature": 0.1,
                        "system": WHITEBOARD_SYSTEM_PROMPT,
                        "messages": [{"role": "user", "content": prompt}],
                    },
                )
            if resp.status_code >= 400:
                raise AIProviderExecutionError(f"Anthropic API returned HTTP {resp.status_code}.")
            raw = str(resp.json()["content"][0]["text"])
        else:
            raise AIProviderNotConfiguredError(f"Unsupported AI provider: {cfg.provider}")
    except httpx.HTTPError as exc:
        raise AIProviderExecutionError("Network error communicating with AI provider.") from exc

    payload = _extract_json_payload(raw)
    try:
        analysis = WhiteboardAnalysisOutput.model_validate(payload)
    except Exception as exc:
        raise AIProviderExecutionError("Whiteboard AI output failed validation.") from exc

    return analysis, cfg
