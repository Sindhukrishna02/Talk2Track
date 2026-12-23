from __future__ import annotations

import asyncio
import json
import os
import re
from datetime import date, datetime, timedelta, timezone
from typing import Any, Literal

import httpx
from pydantic import BaseModel, Field

from ai_intelligence import (
    AIProviderExecutionError,
    AIProviderNotConfiguredError,
    ResolvedProviderConfig,
    _extract_json_payload,
    call_gemini_json,
    resolve_ai_provider,
)


ASSISTANT_SYSTEM_PROMPT = """You are Talk2Track Project Intelligence Assistant.
You help the authenticated user understand their projects, historical meetings, transcripts, summaries, decisions, tasks, deadlines, risks, blockers, and action items using ONLY the verified WORKSPACE_DATA provided below.

CRITICAL GROUNDING RULES:
1. NEVER invent, guess, or extrapolate:
   - Project progress percentages (only quote numbers from workspace_metrics.project_breakdown)
   - Task completion statuses, priorities, deadlines, or overdue flags
   - Person, assignee, participant, or suggested owner names
   - Meeting summaries, spoken dialogue, decisions, dates, or blockers
   - Project names, meeting titles, or records not present in WORKSPACE_DATA
2. If WORKSPACE_DATA does not contain enough information to answer the user's question accurately, state clearly:
   "I couldn't find enough information in your workspace to answer that accurately."
   Briefly explain what is missing (for example: no saved transcript, AI insight, meeting, or matching task was found).
3. Clearly distinguish:
   - **Confirmed Facts** (persisted projects, meetings, transcripts, AI insights/decisions, whiteboard notes, saved Talk2Track Tasks with statuses and assignees)
   - **Pending AI Suggestions** (unapproved `meeting_action_items` with status `pending` — explicitly note they are awaiting approval and are not yet official tasks)
   - **Recommendations** (optional advisory next steps in a separate "Recommendations" section when helpful)
4. Always reference the specific meeting title and date (`YYYY-MM-DD`) when citing discussions, summaries, decisions, transcripts, or meeting-derived action items.
5. Do NOT create, update, or promise to automatically modify tasks; if new work is needed, state that the user can review/approve action items in AI Insights or create/update tasks in Tasks.
6. Keep answers clear, concise, and structured with Markdown headings or bullet points.
7. For `referenced_sources`, ONLY include items whose `type` and `id` (or exact `title`) appear in WORKSPACE_DATA. Prefer citing exact `meeting`, `insight`, `transcript`, `task`, and `project` IDs so users can open the source directly. Do NOT invent IDs or URLs.

Return ONLY valid JSON matching this exact shape:
{
  "answer": "Markdown answer grounded in WORKSPACE_DATA",
  "referenced_sources": [
    {
      "type": "project|task|meeting|insight|action_item|transcript",
      "id": "exact uuid from WORKSPACE_DATA or null",
      "title": "Exact title/name from WORKSPACE_DATA",
      "subtitle": "Short meeting date/status/context or null"
    }
  ]
}"""


class ProjectAccessError(PermissionError):
    """Raised when the user requests a project they do not own or access."""


class AssistantTurn(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=4000)


class AssistantSource(BaseModel):
    type: Literal[
        "project",
        "task",
        "meeting",
        "insight",
        "action_item",
        "transcript",
    ]
    id: str | None = None
    title: str = Field(min_length=1, max_length=240)
    subtitle: str | None = Field(default=None, max_length=240)
    url: str


class _RawSourceRef(BaseModel):
    type: Literal[
        "project",
        "task",
        "meeting",
        "insight",
        "action_item",
        "transcript",
    ]
    id: str | None = None
    title: str = Field(min_length=1, max_length=240)
    subtitle: str | None = Field(default=None, max_length=240)


class _RawAssistantPayload(BaseModel):
    answer: str = Field(min_length=1, max_length=12000)
    referenced_sources: list[_RawSourceRef] = Field(default_factory=list)


def _tokenize_query(text: str) -> set[str]:
    return {
        tok
        for tok in re.findall(r"[a-z0-9]{2,}", text.lower())
        if tok
        not in {
            "the",
            "and",
            "for",
            "are",
            "was",
            "were",
            "what",
            "which",
            "with",
            "this",
            "that",
            "from",
            "have",
            "about",
            "your",
            "project",
            "projects",
            "meeting",
            "meetings",
            "task",
            "tasks",
        }
    }


def _score_text(text: str, keywords: set[str]) -> int:
    if not keywords or not text:
        return 0
    lowered = text.lower()
    return sum(1 for kw in keywords if kw in lowered)


async def _fetch_postgrest_table(
    client: httpx.AsyncClient,
    supabase_url: str,
    supabase_key: str,
    access_token: str,
    table: str,
    params: dict[str, str],
) -> list[dict[str, Any]]:
    """Fetch rows from Supabase PostgREST under the caller's JWT (RLS enforced)."""
    url = f"{supabase_url.rstrip('/')}/rest/v1/{table}"
    try:
        resp = await client.get(
            url,
            params=params,
            headers={
                "apikey": supabase_key,
                "Authorization": f"Bearer {access_token}",
                "Accept": "application/json",
            },
        )
    except httpx.HTTPError:
        return []

    if resp.status_code >= 400:
        return []

    try:
        data = resp.json()
    except Exception:
        return []
    return data if isinstance(data, list) else []


def _parse_iso_date(value: Any) -> date | None:
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    try:
        return date.fromisoformat(raw[:10])
    except ValueError:
        return None


def _parse_iso_datetime(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip().replace("Z", "+00:00")
    try:
        return datetime.fromisoformat(raw)
    except ValueError:
        return None


_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)


def _extract_relevant_excerpt(
    content: str, keywords: set[str], *, max_chars: int = 2400
) -> str:
    """Return full transcript when compact, or opening + keyword-matching segments chronologically."""
    cleaned = (content or "").strip()
    if len(cleaned) <= max_chars:
        return cleaned

    lines = [ln for ln in cleaned.splitlines() if ln.strip()]
    if len(lines) <= 1:
        # Fallback for single-block transcripts without line breaks
        if not keywords:
            return cleaned[:max_chars]
        lead = cleaned[:700]
        lowered = cleaned.lower()
        snippets = [lead]
        used_ranges: list[tuple[int, int]] = [(0, 700)]
        for kw in sorted(keywords):
            pos = lowered.find(kw, 500)
            if pos != -1:
                start = max(0, pos - 220)
                end = min(len(cleaned), pos + 380)
                if any(not (end <= a or start >= b) for a, b in used_ranges):
                    continue
                used_ranges.append((start, end))
                snippets.append(f"... {cleaned[start:end].strip()} ...")
            if sum(len(s) for s in snippets) >= max_chars:
                break
        return "\n".join(snippets)[:max_chars]

    # Pick first 4 lines as chronological opening context plus keyword-matched windows
    selected_indices: set[int] = set(range(min(4, len(lines))))
    if keywords:
        for idx, line in enumerate(lines):
            low = line.lower()
            if any(kw in low for kw in keywords):
                for ctx_idx in range(max(0, idx - 1), min(len(lines), idx + 2)):
                    selected_indices.add(ctx_idx)

    parts: list[str] = []
    last_idx = -1
    total_len = 0
    for idx in sorted(selected_indices):
        if last_idx != -1 and idx > last_idx + 1:
            parts.append("...")
            total_len += 4
        line = lines[idx]
        if total_len + len(line) + 1 > max_chars:
            break
        parts.append(line)
        total_len += len(line) + 1
        last_idx = idx
    return "\n".join(parts)


def _resolve_task_assignee(
    task: dict[str, Any], profiles_by_id: dict[str, dict[str, Any]]
) -> str | None:
    explicit_name = str(task.get("assignee_name") or "").strip()
    if explicit_name:
        return explicit_name
    raw_assigned = str(task.get("assigned_to") or "").strip()
    if not raw_assigned:
        return None
    if _UUID_RE.match(raw_assigned):
        prof = profiles_by_id.get(raw_assigned)
        if prof:
            name = str(prof.get("full_name") or prof.get("email") or "").strip()
            if name:
                return name
        return f"User ({raw_assigned[:8]})"
    return raw_assigned


def _source_url(
    source_type: str,
    source_id: str | None,
    row: dict[str, Any] | None = None,
) -> str:
    if source_type == "project":
        return "/projects"
    if source_type == "task":
        return "/tasks"
    if source_type == "meeting":
        return "/meetings"
    if source_type == "insight" and source_id:
        return f"/ai-insights?insightId={source_id}"
    if source_type == "action_item":
        ins_id = str((row or {}).get("insight_id") or "").strip()
        return f"/ai-insights?insightId={ins_id}" if ins_id else "/ai-insights"
    if source_type == "transcript":
        mtg_id = str((row or {}).get("meeting_id") or "").strip()
        return (
            f"/live-transcription?meetingId={mtg_id}"
            if mtg_id
            else "/live-transcription"
        )
    if source_type in ("insight", "action_item", "transcript"):
        return "/ai-insights"
    return "/"


def _build_verified_sources(
    raw_refs: list[_RawSourceRef],
    *,
    projects_by_id: dict[str, dict[str, Any]],
    meetings_by_id: dict[str, dict[str, Any]],
    tasks_by_id: dict[str, dict[str, Any]],
    insights_by_id: dict[str, dict[str, Any]],
    action_items_by_id: dict[str, dict[str, Any]],
    transcripts_by_id: dict[str, dict[str, Any]],
) -> list[AssistantSource]:
    """Ensure returned sources correspond to real retrieved workspace records."""
    lookup: dict[str, dict[str, dict[str, Any]]] = {
        "project": projects_by_id,
        "meeting": meetings_by_id,
        "task": tasks_by_id,
        "insight": insights_by_id,
        "action_item": action_items_by_id,
        "transcript": transcripts_by_id,
    }
    verified: list[AssistantSource] = []
    seen: set[tuple[str, str]] = set()
    cited_meeting_ids: list[str] = []

    for ref in raw_refs:
        bucket = lookup.get(ref.type, {})
        matched_row: dict[str, Any] | None = None

        if ref.id and ref.id in bucket:
            matched_row = bucket[ref.id]
        else:
            ref_title_lower = ref.title.strip().lower()
            for row in bucket.values():
                candidate = str(
                    row.get("title") or row.get("name") or row.get("file_name") or ""
                ).strip().lower()
                if candidate and candidate == ref_title_lower:
                    matched_row = row
                    break

        if matched_row is None:
            continue

        row_id = str(matched_row.get("id") or "")
        key = (ref.type, row_id)
        if key in seen:
            continue
        seen.add(key)

        verified_title = str(
            matched_row.get("title")
            or matched_row.get("name")
            or matched_row.get("file_name")
            or ref.title
        ).strip()
        subtitle = ref.subtitle[:240] if ref.subtitle else None

        if ref.type == "meeting":
            cited_meeting_ids.append(row_id)
            if not subtitle and matched_row.get("scheduled_at"):
                subtitle = str(matched_row.get("scheduled_at"))[:10]
        elif ref.type == "insight":
            mid = str(matched_row.get("meeting_id") or "")
            m = meetings_by_id.get(mid)
            if m:
                verified_title = f"AI Insight: {m.get('title', verified_title)}"
                if not subtitle and m.get("scheduled_at"):
                    subtitle = str(m.get("scheduled_at"))[:10]
        elif ref.type == "transcript":
            mid = str(matched_row.get("meeting_id") or "")
            m = meetings_by_id.get(mid)
            if m:
                verified_title = f"Transcript: {m.get('title', verified_title)}"
                if not subtitle and matched_row.get("word_count") is not None:
                    subtitle = f"{matched_row.get('word_count')} words"

        verified.append(
            AssistantSource(
                type=ref.type,
                id=row_id or None,
                title=verified_title[:240],
                subtitle=subtitle,
                url=_source_url(ref.type, row_id or None, matched_row),
            )
        )
        if len(verified) >= 10:
            break

    # If a meeting was referenced directly, attach its linked AI Insight link when not yet cited
    if len(verified) < 10:
        insights_by_meeting: dict[str, dict[str, Any]] = {}
        for ins in insights_by_id.values():
            mid = str(ins.get("meeting_id") or "")
            if mid and mid not in insights_by_meeting:
                insights_by_meeting[mid] = ins

        for mid in cited_meeting_ids:
            linked_ins = insights_by_meeting.get(mid)
            if not linked_ins:
                continue
            ins_id = str(linked_ins.get("id") or "")
            if not ins_id or ("insight", ins_id) in seen:
                continue
            seen.add(("insight", ins_id))
            m = meetings_by_id.get(mid, {})
            date_sub = str(m.get("scheduled_at") or "")[:10] or None
            verified.append(
                AssistantSource(
                    type="insight",
                    id=ins_id,
                    title=f"AI Insight: {m.get('title') or 'Meeting'}"[:240],
                    subtitle=date_sub,
                    url=_source_url("insight", ins_id, linked_ins),
                )
            )
            if len(verified) >= 10:
                break

    return verified


def _serialize_workspace_payload_within_budget(
    workspace_payload: dict[str, Any], *, max_chars: int = 50000
) -> str:
    """Serialize WORKSPACE_DATA cleanly without ever producing malformed truncated JSON."""
    serialized = json.dumps(workspace_payload, ensure_ascii=False)
    if len(serialized) <= max_chars:
        return serialized

    # Progressive reduction preserving recent meetings, tasks, insights, and top transcripts
    trimmed = dict(workspace_payload)
    excerpts = list(trimmed.get("relevant_transcript_excerpts") or [])
    while len(json.dumps(trimmed, ensure_ascii=False)) > max_chars and any(
        len(str(e.get("excerpt") or "")) > 600 for e in excerpts
    ):
        excerpts = [
            {**e, "excerpt": str(e.get("excerpt") or "")[: max(400, len(str(e.get("excerpt") or "")) // 2)]}
            for e in excerpts
        ]
        trimmed["relevant_transcript_excerpts"] = excerpts

    while len(json.dumps(trimmed, ensure_ascii=False)) > max_chars and len(excerpts) > 1:
        excerpts.pop()
        trimmed["relevant_transcript_excerpts"] = excerpts

    hist = list(trimmed.get("historical_meetings") or [])
    while len(json.dumps(trimmed, ensure_ascii=False)) > max_chars and len(hist) > 5:
        hist.pop()
        trimmed["historical_meetings"] = hist

    task_list = list(trimmed.get("tasks") or [])
    while len(json.dumps(trimmed, ensure_ascii=False)) > max_chars and len(task_list) > 25:
        task_list.pop()
        trimmed["tasks"] = task_list

    return json.dumps(trimmed, ensure_ascii=False)


async def answer_workspace_question(
    *,
    access_token: str,
    user_id: str,
    user_email: str | None,
    user_name: str | None,
    question: str,
    project_id: str | None = None,
    history: list[AssistantTurn] | None = None,
) -> dict[str, Any]:
    """Retrieve the user's authorized workspace data and answer via Gemini."""
    cfg: ResolvedProviderConfig | None = resolve_ai_provider()
    if cfg is None or cfg.provider != "gemini":
        raise AIProviderNotConfiguredError(
            "Gemini provider is not configured on the FastAPI backend. "
            "Set AI_PROVIDER=gemini and GEMINI_API_KEY in backend/.env."
        )

    supabase_url = (os.getenv("SUPABASE_URL") or "").strip()
    supabase_key = (os.getenv("SUPABASE_KEY") or "").strip()
    if not supabase_url or not supabase_key:
        raise AIProviderNotConfiguredError("Supabase credentials are missing on the backend.")

    scoped_project = project_id.strip() if project_id and project_id.strip() else None

    project_params: dict[str, str] = {
        "select": "id,name,description,status,created_at",
        "owner_id": f"eq.{user_id}",
        "order": "created_at.desc",
        "limit": "50",
    }

    meeting_params: dict[str, str] = {
        "select": "id,project_id,title,description,scheduled_at,duration_minutes,status,created_at",
        "owner_id": f"eq.{user_id}",
        "order": "scheduled_at.desc",
        "limit": "100",
    }
    if scoped_project:
        meeting_params["project_id"] = f"eq.{scoped_project}"

    task_params: dict[str, str] = {
        "select": "id,project_id,source_meeting_id,title,description,assigned_to,assignee_name,priority,status,due_date,completed_at,created_at",
        "owner_id": f"eq.{user_id}",
        "order": "created_at.desc",
        "limit": "150",
    }

    insight_params: dict[str, str] = {
        "select": "id,meeting_id,project_id,transcript_id,summary,detailed_summary,topics,key_points,decisions,questions,risks,follow_up_recommendations,whiteboard_notes,provider,model,created_at",
        "owner_id": f"eq.{user_id}",
        "order": "created_at.desc",
        "limit": "60",
    }

    action_item_params: dict[str, str] = {
        "select": "id,insight_id,meeting_id,project_id,title,description,suggested_owner,priority,due_date,status,task_id,created_at,approved_at",
        "owner_id": f"eq.{user_id}",
        "order": "created_at.desc",
        "limit": "120",
    }

    transcript_params: dict[str, str] = {
        "select": "id,meeting_id,project_id,source_type,file_name,word_count,content,created_at",
        "owner_id": f"eq.{user_id}",
        "order": "created_at.desc",
        "limit": "40",
    }

    async with httpx.AsyncClient(timeout=20.0) as client:
        (
            projects,
            meetings,
            tasks,
            insights,
            meeting_action_items,
            transcripts,
            profiles,
            video_rooms,
            video_room_participants,
            whiteboards,
            legacy_action_items,
        ) = await asyncio.gather(
            _fetch_postgrest_table(
                client, supabase_url, supabase_key, access_token, "projects", project_params
            ),
            _fetch_postgrest_table(
                client, supabase_url, supabase_key, access_token, "meetings", meeting_params
            ),
            _fetch_postgrest_table(
                client, supabase_url, supabase_key, access_token, "tasks", task_params
            ),
            _fetch_postgrest_table(
                client, supabase_url, supabase_key, access_token, "meeting_insights", insight_params
            ),
            _fetch_postgrest_table(
                client,
                supabase_url,
                supabase_key,
                access_token,
                "meeting_action_items",
                action_item_params,
            ),
            _fetch_postgrest_table(
                client,
                supabase_url,
                supabase_key,
                access_token,
                "meeting_transcripts",
                transcript_params,
            ),
            _fetch_postgrest_table(
                client,
                supabase_url,
                supabase_key,
                access_token,
                "profiles",
                {"select": "id,full_name,email", "id": f"eq.{user_id}", "limit": "1"},
            ),
            _fetch_postgrest_table(
                client,
                supabase_url,
                supabase_key,
                access_token,
                "video_rooms",
                {
                    "select": "id,meeting_id,owner_id,room_name,status,created_at",
                    "owner_id": f"eq.{user_id}",
                    "limit": "100",
                },
            ),
            _fetch_postgrest_table(
                client,
                supabase_url,
                supabase_key,
                access_token,
                "video_room_participants",
                {
                    "select": "id,room_id,user_id,display_name,role,admission_status,joined_at",
                    "limit": "200",
                },
            ),
            _fetch_postgrest_table(
                client,
                supabase_url,
                supabase_key,
                access_token,
                "meeting_whiteboards",
                {
                    "select": "id,meeting_id,room_id,owner_id,title,extracted_text,updated_at",
                    "owner_id": f"eq.{user_id}",
                    "limit": "50",
                },
            ),
            _fetch_postgrest_table(
                client,
                supabase_url,
                supabase_key,
                access_token,
                "action_items",
                {"select": "*", "limit": "50"},
            ),
        )

        # Resolve assignee profile names for UUID assignees when accessible
        known_profile_ids = {str(p.get("id") or "") for p in profiles}
        extra_assignee_ids = sorted(
            {
                str(t.get("assigned_to") or "").strip()
                for t in tasks
                if str(t.get("assigned_to") or "").strip()
                and _UUID_RE.match(str(t.get("assigned_to") or "").strip())
                and str(t.get("assigned_to") or "").strip() not in known_profile_ids
            }
        )
        if extra_assignee_ids:
            extra_profiles = await _fetch_postgrest_table(
                client,
                supabase_url,
                supabase_key,
                access_token,
                "profiles",
                {
                    "select": "id,full_name,email",
                    "id": f"in.({','.join(extra_assignee_ids[:30])})",
                    "limit": "30",
                },
            )
            profiles = [*profiles, *extra_profiles]

    # Defense-in-depth strict user ownership & project scoping isolation
    def _owns_or_unset(row: dict[str, Any]) -> bool:
        owner = row.get("owner_id")
        return not owner or str(owner) == user_id

    projects = [p for p in projects if _owns_or_unset(p)]
    meetings = [m for m in meetings if _owns_or_unset(m)]
    tasks = [t for t in tasks if _owns_or_unset(t)]
    insights = [i for i in insights if _owns_or_unset(i)]
    meeting_action_items = [a for a in meeting_action_items if _owns_or_unset(a)]
    transcripts = [tr for tr in transcripts if _owns_or_unset(tr)]
    whiteboards = [wb for wb in whiteboards if _owns_or_unset(wb)]
    video_rooms = [vr for vr in video_rooms if _owns_or_unset(vr)]

    available_projects = [
        {
            "id": str(p.get("id") or ""),
            "name": str(p.get("name") or "").strip(),
            "status": str(p.get("status") or "active"),
        }
        for p in projects
        if p.get("id") and str(p.get("name") or "").strip()
    ]

    if scoped_project:
        projects = [p for p in projects if str(p.get("id") or "") == scoped_project]
        if not projects:
            raise ProjectAccessError(
                "Selected project was not found or access is denied."
            )
        meetings = [m for m in meetings if str(m.get("project_id") or "") == scoped_project]
        scoped_meeting_ids = {str(m.get("id") or "") for m in meetings if m.get("id")}

        def _task_in_scoped_project(task_row: dict[str, Any]) -> bool:
            tpid = task_row.get("project_id")
            if tpid is not None and str(tpid).strip():
                return str(tpid) == scoped_project
            return str(task_row.get("source_meeting_id") or "") in scoped_meeting_ids

        tasks = [t for t in tasks if _task_in_scoped_project(t)]

        def _in_scoped_project(row: dict[str, Any]) -> bool:
            rpid = row.get("project_id")
            if rpid is not None and str(rpid).strip():
                return str(rpid) == scoped_project
            return str(row.get("meeting_id") or "") in scoped_meeting_ids

        insights = [i for i in insights if _in_scoped_project(i)]
        meeting_action_items = [a for a in meeting_action_items if _in_scoped_project(a)]
        transcripts = [tr for tr in transcripts if _in_scoped_project(tr)]
        whiteboards = [
            wb for wb in whiteboards if str(wb.get("meeting_id") or "") in scoped_meeting_ids
        ]
        legacy_action_items = [ai for ai in legacy_action_items if _in_scoped_project(ai)]

    projects_by_id = {str(p["id"]): p for p in projects if p.get("id")}
    meetings_by_id = {str(m["id"]): m for m in meetings if m.get("id")}
    tasks_by_id = {str(t["id"]): t for t in tasks if t.get("id")}
    insights_by_id = {str(i["id"]): i for i in insights if i.get("id")}
    action_items_by_id = {
        str(a["id"]): a for a in meeting_action_items if a.get("id")
    }
    transcripts_by_id = {str(t["id"]): t for t in transcripts if t.get("id")}
    profiles_by_id = {str(p["id"]): p for p in profiles if p.get("id")}

    legacy_action_items = [
        ai
        for ai in legacy_action_items
        if (ai.get("owner_id") and str(ai.get("owner_id")) == user_id)
        or (ai.get("meeting_id") and str(ai.get("meeting_id")) in meetings_by_id)
        or (ai.get("project_id") and str(ai.get("project_id")) in projects_by_id)
    ]

    context_counts = {
        "projects_count": len(projects),
        "meetings_count": len(meetings),
        "tasks_count": len(tasks),
        "insights_count": len(insights),
        "action_items_count": len(meeting_action_items) + len(legacy_action_items),
        "transcripts_count": len(transcripts),
    }

    if (
        len(projects) == 0
        and len(meetings) == 0
        and len(tasks) == 0
        and len(insights) == 0
        and len(meeting_action_items) == 0
        and len(transcripts) == 0
        and len(legacy_action_items) == 0
    ):
        return {
            "answer": (
                "I couldn't find enough information in your workspace to answer that accurately.\n\n"
                "Your Talk2Track workspace currently has no saved projects, meetings, tasks, transcripts, or AI insights"
                + (" for the selected project." if scoped_project else ".")
            ),
            "sources": [],
            "provider": cfg.provider,
            "model": cfg.model,
            "context_summary": context_counts,
        }

    # Map video room participants onto their corresponding meetings
    room_to_meeting: dict[str, str] = {}
    for vr in video_rooms:
        rid = str(vr.get("id") or "")
        mid = str(vr.get("meeting_id") or "")
        if rid and mid and (not scoped_project or mid in meetings_by_id):
            room_to_meeting[rid] = mid

    participants_by_meeting: dict[str, list[dict[str, str]]] = {}
    seen_participants_by_meeting: dict[str, set[str]] = {}
    for vp in video_room_participants:
        rid = str(vp.get("room_id") or "")
        mid = room_to_meeting.get(rid)
        if not mid:
            continue
        if vp.get("admission_status") in ("rejected", "removed"):
            continue
        disp = str(vp.get("display_name") or "").strip() or "Participant"
        dedupe_key = f"{disp.lower()}::{vp.get('role') or 'participant'}"
        seen_set = seen_participants_by_meeting.setdefault(mid, set())
        if dedupe_key in seen_set:
            continue
        seen_set.add(dedupe_key)
        participants_by_meeting.setdefault(mid, []).append(
            {
                "name": disp,
                "role": str(vp.get("role") or "participant"),
            }
        )

    # Compute exact deterministic metrics so the LLM never invents math, dates, or assignees.
    now_utc = datetime.now(timezone.utc)
    today_utc = now_utc.date()
    week_ago = now_utc - timedelta(days=7)

    overdue_tasks: list[dict[str, Any]] = []
    pending_tasks: list[dict[str, Any]] = []
    upcoming_deadlines: list[dict[str, Any]] = []
    assigned_tasks: list[dict[str, Any]] = []
    unassigned_tasks: list[dict[str, Any]] = []
    high_priority_tasks: list[dict[str, Any]] = []
    completed_this_week: list[dict[str, Any]] = []
    by_assignee: dict[str, dict[str, Any]] = {}
    per_project_stats: dict[str, dict[str, Any]] = {}
    tasks_by_meeting: dict[str, list[dict[str, Any]]] = {}

    for p in projects:
        pid = str(p["id"])
        per_project_stats[pid] = {
            "project_id": pid,
            "project_name": p.get("name"),
            "project_status": p.get("status"),
            "total_tasks": 0,
            "todo_tasks": 0,
            "in_progress_tasks": 0,
            "completed_tasks": 0,
            "overdue_tasks": 0,
            "assigned_tasks": 0,
            "unassigned_tasks": 0,
            "completion_pct": None,
            "meetings_count": 0,
            "unresolved_risks_count": 0,
            "pending_ai_action_items": 0,
        }

    for m in meetings:
        pid = str(m.get("project_id") or "")
        if pid in per_project_stats:
            per_project_stats[pid]["meetings_count"] += 1

    for t in tasks:
        pid = str(t.get("project_id") or "")
        src_mid = str(t.get("source_meeting_id") or "")
        status = str(t.get("status") or "todo")
        priority = str(t.get("priority") or "medium")
        due = _parse_iso_date(t.get("due_date"))
        created_dt = _parse_iso_datetime(t.get("created_at"))
        proj_name = projects_by_id.get(pid, {}).get("name")
        src_meeting_title = meetings_by_id.get(src_mid, {}).get("title")
        assignee = _resolve_task_assignee(t, profiles_by_id)
        is_overdue = bool(status != "completed" and due and due < today_utc)

        task_summary = {
            "id": t.get("id"),
            "title": t.get("title"),
            "status": status,
            "priority": priority,
            "due_date": t.get("due_date"),
            "completed_at": t.get("completed_at"),
            "is_overdue": is_overdue,
            "assignee": assignee,
            "project_id": t.get("project_id"),
            "project_name": proj_name,
            "source_meeting_id": t.get("source_meeting_id"),
            "source_meeting_title": src_meeting_title,
            "description": (t.get("description") or "")[:300],
        }

        if src_mid:
            tasks_by_meeting.setdefault(src_mid, []).append(task_summary)

        assignee_bucket_key = assignee or "Unassigned"
        bucket = by_assignee.setdefault(
            assignee_bucket_key,
            {
                "assignee": assignee_bucket_key,
                "is_unassigned": assignee is None,
                "total": 0,
                "completed": 0,
                "incomplete": 0,
                "overdue": 0,
                "tasks": [],
            },
        )
        bucket["total"] += 1
        bucket["tasks"].append(
            {
                "title": t.get("title"),
                "status": status,
                "priority": priority,
                "due_date": t.get("due_date"),
                "is_overdue": is_overdue,
                "project_name": proj_name,
            }
        )

        if assignee:
            assigned_tasks.append(task_summary)
        else:
            unassigned_tasks.append(task_summary)

        if pid in per_project_stats:
            st = per_project_stats[pid]
            st["total_tasks"] += 1
            if assignee:
                st["assigned_tasks"] += 1
            else:
                st["unassigned_tasks"] += 1
            if status == "completed":
                st["completed_tasks"] += 1
            elif status == "in_progress":
                st["in_progress_tasks"] += 1
            else:
                st["todo_tasks"] += 1

        if status != "completed":
            pending_tasks.append(task_summary)
            bucket["incomplete"] += 1
            if priority in ("high", "urgent"):
                high_priority_tasks.append(task_summary)
            if is_overdue:
                overdue_tasks.append(task_summary)
                bucket["overdue"] += 1
                if pid in per_project_stats:
                    per_project_stats[pid]["overdue_tasks"] += 1
            elif due and due >= today_utc:
                upcoming_deadlines.append(
                    {
                        **task_summary,
                        "days_until_due": (due - today_utc).days,
                    }
                )
        else:
            bucket["completed"] += 1
            completed_dt = _parse_iso_datetime(t.get("completed_at")) or created_dt
            if completed_dt and completed_dt >= week_ago:
                completed_this_week.append(task_summary)

    upcoming_deadlines.sort(key=lambda item: str(item.get("due_date") or "9999-12-31"))

    for st in per_project_stats.values():
        if st["total_tasks"] > 0:
            st["completion_pct"] = round(
                (st["completed_tasks"] / st["total_tasks"]) * 100
            )

    for ins in insights:
        mid = str(ins.get("meeting_id") or "")
        pid = str(ins.get("project_id") or meetings_by_id.get(mid, {}).get("project_id") or "")
        risks_list = ins.get("risks") if isinstance(ins.get("risks"), list) else []
        if pid in per_project_stats:
            per_project_stats[pid]["unresolved_risks_count"] += len(risks_list)

    for ai_item in meeting_action_items:
        mid = str(ai_item.get("meeting_id") or "")
        pid = str(
            ai_item.get("project_id") or meetings_by_id.get(mid, {}).get("project_id") or ""
        )
        if ai_item.get("status") == "pending" and pid in per_project_stats:
            per_project_stats[pid]["pending_ai_action_items"] += 1

    # Organize historical meeting timeline (join insights, transcripts, action items, whiteboards, participants)
    insights_by_meeting: dict[str, list[dict[str, Any]]] = {}
    for ins in insights:
        mid = str(ins.get("meeting_id") or "")
        if mid:
            insights_by_meeting.setdefault(mid, []).append(ins)

    transcripts_by_meeting: dict[str, list[dict[str, Any]]] = {}
    for tr in transcripts:
        mid = str(tr.get("meeting_id") or "")
        if mid:
            transcripts_by_meeting.setdefault(mid, []).append(tr)

    action_items_by_meeting: dict[str, list[dict[str, Any]]] = {}
    for ai_item in meeting_action_items:
        mid = str(ai_item.get("meeting_id") or "")
        if mid:
            action_items_by_meeting.setdefault(mid, []).append(ai_item)

    whiteboards_by_meeting: dict[str, dict[str, Any]] = {}
    for wb in whiteboards:
        mid = str(wb.get("meeting_id") or "")
        if mid and mid not in whiteboards_by_meeting:
            whiteboards_by_meeting[mid] = wb

    query_text = question
    if history:
        recent_user = [h.content for h in history[-2:] if h.role == "user"]
        query_text = " ".join([question, *recent_user])
    keywords = _tokenize_query(query_text)

    held_meetings: list[dict[str, Any]] = []
    upcoming_meetings: list[dict[str, Any]] = []
    historical_meetings: list[dict[str, Any]] = []

    for m in meetings:
        mid = str(m.get("id") or "")
        pid = str(m.get("project_id") or "")
        sched_str = str(m.get("scheduled_at") or m.get("created_at") or "")
        sched_dt = _parse_iso_datetime(sched_str)
        m_ins = insights_by_meeting.get(mid, [])
        m_tr = transcripts_by_meeting.get(mid, [])
        m_ai = action_items_by_meeting.get(mid, [])
        m_wb = whiteboards_by_meeting.get(mid)
        m_parts = participants_by_meeting.get(mid, [])
        has_history = bool(m_ins or m_tr or (m_wb and str(m_wb.get("extracted_text") or "").strip()))
        is_upcoming = bool(
            m.get("status") == "scheduled"
            and sched_dt
            and sched_dt > now_utc
            and not has_history
        )

        entry = {
            "meeting_id": mid,
            "title": m.get("title"),
            "date": sched_str[:10] if sched_str else None,
            "scheduled_at": m.get("scheduled_at"),
            "duration_minutes": m.get("duration_minutes"),
            "status": m.get("status"),
            "is_upcoming": is_upcoming,
            "project_id": pid or None,
            "project_name": projects_by_id.get(pid, {}).get("name"),
            "description": (m.get("description") or "")[:300],
            "participants": m_parts,
            "transcripts": [
                {
                    "id": tr.get("id"),
                    "word_count": tr.get("word_count"),
                    "file_name": tr.get("file_name"),
                    "source_type": tr.get("source_type"),
                    "created_at": tr.get("created_at"),
                }
                for tr in m_tr[:2]
            ],
            "ai_insights": [
                {
                    "id": ins.get("id"),
                    "summary": ins.get("summary"),
                    "detailed_summary": (ins.get("detailed_summary") or "")[:1200] or None,
                    "topics": ins.get("topics") or [],
                    "key_points": ins.get("key_points") or [],
                    "decisions": ins.get("decisions") or [],
                    "unresolved_questions": ins.get("questions") or [],
                    "risks": ins.get("risks") or [],
                    "follow_up_recommendations": ins.get("follow_up_recommendations") or [],
                    "whiteboard_notes": ins.get("whiteboard_notes") or [],
                    "created_at": ins.get("created_at"),
                }
                for ins in m_ins[:2]
            ],
            "action_items": [
                {
                    "id": a.get("id"),
                    "title": a.get("title"),
                    "suggested_owner": a.get("suggested_owner"),
                    "status": a.get("status"),
                    "priority": a.get("priority"),
                    "due_date": a.get("due_date"),
                    "task_id": a.get("task_id"),
                }
                for a in m_ai[:15]
            ],
            "linked_tasks": tasks_by_meeting.get(mid, [])[:15],
            "whiteboard": (
                {
                    "title": m_wb.get("title"),
                    "extracted_text": str(m_wb.get("extracted_text") or "")[:600],
                }
                if m_wb and str(m_wb.get("extracted_text") or "").strip()
                else None
            ),
        }

        if is_upcoming:
            upcoming_meetings.append(entry)
        else:
            held_meetings.append(entry)

    # Sort held meetings newest first so held_meetings[0] is genuinely the last meeting held/recorded
    held_meetings.sort(
        key=lambda item: (
            1 if (item["ai_insights"] or item["transcripts"]) else 0,
            str(item.get("scheduled_at") or ""),
        ),
        reverse=True,
    )
    upcoming_meetings.sort(key=lambda item: str(item.get("scheduled_at") or "9999"))
    most_recent_meeting = held_meetings[0] if held_meetings else (meetings[0] if meetings else None)
    historical_meetings = (held_meetings + upcoming_meetings)[:25]

    most_recent_mid = (
        str(most_recent_meeting.get("meeting_id") or most_recent_meeting.get("id") or "")
        if isinstance(most_recent_meeting, dict)
        else ""
    )

    ranked_transcripts = sorted(
        transcripts,
        key=lambda tr: (
            _score_text(
                f"{meetings_by_id.get(str(tr.get('meeting_id') or ''), {}).get('title') or ''} "
                f"{tr.get('file_name') or ''} {tr.get('content') or ''}",
                keywords,
            ),
            1 if str(tr.get("meeting_id") or "") == most_recent_mid else 0,
            str(tr.get("created_at") or ""),
        ),
        reverse=True,
    )

    relevant_transcripts = []
    for tr in ranked_transcripts[:6]:
        content = str(tr.get("content") or "")
        mid = str(tr.get("meeting_id") or "")
        mtg = meetings_by_id.get(mid, {})
        pid = str(tr.get("project_id") or mtg.get("project_id") or "")
        relevant_transcripts.append(
            {
                "id": tr.get("id"),
                "meeting_id": mid or None,
                "meeting_title": mtg.get("title"),
                "meeting_date": str(mtg.get("scheduled_at") or "")[:10] or None,
                "project_id": pid or None,
                "project_name": projects_by_id.get(pid, {}).get("name"),
                "file_name": tr.get("file_name"),
                "word_count": tr.get("word_count"),
                "created_at": tr.get("created_at"),
                "excerpt": _extract_relevant_excerpt(content, keywords, max_chars=2400),
            }
        )

    compact_insights = []
    for ins in insights[:25]:
        mid = str(ins.get("meeting_id") or "")
        m = meetings_by_id.get(mid, {})
        pid = str(ins.get("project_id") or m.get("project_id") or "")
        compact_insights.append(
            {
                "id": ins.get("id"),
                "meeting_id": mid,
                "meeting_title": m.get("title"),
                "meeting_date": m.get("scheduled_at"),
                "project_id": pid or None,
                "project_name": projects_by_id.get(pid, {}).get("name"),
                "summary": ins.get("summary"),
                "detailed_summary": (ins.get("detailed_summary") or "")[:1200] or None,
                "topics": ins.get("topics") or [],
                "key_points": ins.get("key_points") or [],
                "decisions": ins.get("decisions") or [],
                "unresolved_questions": ins.get("questions") or [],
                "risks": ins.get("risks") or [],
                "follow_up_recommendations": ins.get("follow_up_recommendations") or [],
                "whiteboard_notes": ins.get("whiteboard_notes") or [],
                "created_at": ins.get("created_at"),
            }
        )

    compact_action_items = [
        {
            "id": a.get("id"),
            "insight_id": a.get("insight_id"),
            "meeting_id": a.get("meeting_id"),
            "meeting_title": meetings_by_id.get(str(a.get("meeting_id") or ""), {}).get(
                "title"
            ),
            "meeting_date": str(
                meetings_by_id.get(str(a.get("meeting_id") or ""), {}).get("scheduled_at")
                or ""
            )[:10]
            or None,
            "project_id": a.get("project_id"),
            "project_name": projects_by_id.get(str(a.get("project_id") or ""), {}).get(
                "name"
            ),
            "title": a.get("title"),
            "description": (a.get("description") or "")[:250],
            "suggested_owner": a.get("suggested_owner"),
            "priority": a.get("priority"),
            "due_date": a.get("due_date"),
            "status": a.get("status"),
            "task_id": a.get("task_id"),
        }
        for a in meeting_action_items[:60]
    ]

    compact_tasks = [
        {
            "id": t.get("id"),
            "project_id": t.get("project_id"),
            "project_name": projects_by_id.get(str(t.get("project_id") or ""), {}).get(
                "name"
            ),
            "source_meeting_id": t.get("source_meeting_id"),
            "source_meeting_title": meetings_by_id.get(
                str(t.get("source_meeting_id") or ""), {}
            ).get("title"),
            "title": t.get("title"),
            "description": (t.get("description") or "")[:300],
            "assignee": _resolve_task_assignee(t, profiles_by_id),
            "priority": t.get("priority"),
            "status": t.get("status"),
            "due_date": t.get("due_date"),
            "completed_at": t.get("completed_at"),
            "is_overdue": bool(
                str(t.get("status") or "todo") != "completed"
                and _parse_iso_date(t.get("due_date"))
                and _parse_iso_date(t.get("due_date")) < today_utc  # type: ignore[operator]
            ),
            "created_at": t.get("created_at"),
        }
        for t in tasks[:80]
    ]

    workspace_payload = {
        "current_user": {
            "name": (profiles[0].get("full_name") if profiles else None) or user_name,
            "email": user_email,
        },
        "today_utc": today_utc.isoformat(),
        "scoped_project_id": scoped_project,
        "workspace_metrics": {
            "total_projects": len(projects),
            "total_meetings": len(meetings),
            "held_or_recorded_meetings_count": len(held_meetings),
            "upcoming_meetings_count": len(upcoming_meetings),
            "total_tasks": len(tasks),
            "assigned_tasks_count": len(assigned_tasks),
            "unassigned_tasks_count": len(unassigned_tasks),
            "pending_tasks_count": len(pending_tasks),
            "overdue_tasks_count": len(overdue_tasks),
            "upcoming_deadlines_count": len(upcoming_deadlines),
            "high_priority_pending_tasks_count": len(high_priority_tasks),
            "completed_last_7_days_count": len(completed_this_week),
            "total_insights": len(insights),
            "total_transcripts": len(transcripts),
            "pending_ai_action_items_count": sum(
                1 for a in meeting_action_items if a.get("status") == "pending"
            ),
            "project_breakdown": list(per_project_stats.values()),
        },
        "projects": [
            {
                "id": p.get("id"),
                "name": p.get("name"),
                "description": (p.get("description") or "")[:300],
                "status": p.get("status"),
                "created_at": p.get("created_at"),
            }
            for p in projects[:30]
        ],
        "most_recent_meeting": most_recent_meeting,
        "historical_meetings": historical_meetings,
        "upcoming_meetings": upcoming_meetings[:10],
        "tasks": compact_tasks,
        "task_work_split_by_assignee": list(by_assignee.values()),
        "unassigned_tasks": unassigned_tasks[:25],
        "overdue_tasks": overdue_tasks[:25],
        "upcoming_deadlines": upcoming_deadlines[:25],
        "completed_last_7_days": completed_this_week[:25],
        "meeting_insights": compact_insights,
        "meeting_action_items": compact_action_items,
        "relevant_transcript_excerpts": relevant_transcripts,
        "legacy_action_items": legacy_action_items[:30],
    }

    history_lines = []
    if history:
        for turn in history[-8:]:
            label = "User" if turn.role == "user" else "Assistant"
            history_lines.append(f"{label}: {turn.content.strip()}")
    history_block = "\n".join(history_lines)

    serialized_data = _serialize_workspace_payload_within_budget(
        workspace_payload, max_chars=52000
    )

    prompt_parts = [f"WORKSPACE_DATA:\n{serialized_data}"]
    if history_block:
        prompt_parts.append(f"CONVERSATION_HISTORY:\n{history_block}")
    prompt_parts.append(f"CURRENT_USER_QUESTION:\n{question.strip()}")
    user_prompt = "\n\n".join(prompt_parts)

    try:
        raw_response = await call_gemini_json(
            cfg,
            system_prompt=ASSISTANT_SYSTEM_PROMPT,
            user_prompt=user_prompt,
            thinking_level="LOW",
        )
    except httpx.HTTPError as exc:
        raise AIProviderExecutionError(
            "Network error communicating with Gemini AI provider."
        ) from exc

    parsed_dict = _extract_json_payload(raw_response)
    try:
        parsed = _RawAssistantPayload.model_validate(parsed_dict)
    except Exception as exc:
        raise AIProviderExecutionError(
            "AI assistant response failed schema validation."
        ) from exc

    sources = _build_verified_sources(
        parsed.referenced_sources,
        projects_by_id=projects_by_id,
        meetings_by_id=meetings_by_id,
        tasks_by_id=tasks_by_id,
        insights_by_id=insights_by_id,
        action_items_by_id=action_items_by_id,
        transcripts_by_id=transcripts_by_id,
    )

    return {
        "answer": parsed.answer.strip(),
        "sources": [s.model_dump() for s in sources],
        "provider": cfg.provider,
        "model": cfg.model,
        "context_summary": context_counts,
        "available_projects": available_projects,
    }
