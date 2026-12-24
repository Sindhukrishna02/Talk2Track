from __future__ import annotations

import asyncio
import json
import os
from datetime import datetime, timezone
from typing import Any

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
from project_assistant import _fetch_postgrest_table, _parse_iso_date


EXECUTIVE_REPORT_SYSTEM_PROMPT = """You are Talk2Track Executive Reporting Analyst.
Generate a concise, factual executive report grounded ONLY in the verified REPORT_METRICS JSON provided.

CRITICAL GROUNDING RULES:
- Never invent or alter counts, percentages, project names, task titles, or dates.
- Quote exact metrics from REPORT_METRICS.
- Highlight project health, task delays, team workload balance, and meeting-to-task outcomes.

Return ONLY valid JSON with this exact shape:
{
  "headline": "One-sentence executive summary headline",
  "executive_summary": "2-4 sentence factual narrative summarizing workspace progress and health.",
  "key_wins": ["Fact-based win 1", "Fact-based win 2"],
  "risks_and_delays": ["Fact-based delay or risk 1"],
  "recommended_actions": ["Specific next step 1", "Specific next step 2"]
}"""


class ExecutiveReportPayload(BaseModel):
    headline: str = Field(min_length=1, max_length=300)
    executive_summary: str = Field(min_length=1, max_length=2500)
    key_wins: list[str] = Field(default_factory=list, max_length=6)
    risks_and_delays: list[str] = Field(default_factory=list, max_length=6)
    recommended_actions: list[str] = Field(default_factory=list, max_length=6)


async def _call_provider_json(
    cfg: ResolvedProviderConfig,
    *,
    system_prompt: str,
    user_prompt: str,
) -> str:
    if cfg.provider == "gemini":
        return await call_gemini_json(
            cfg,
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            thinking_level="LOW",
        )

    async with httpx.AsyncClient(timeout=60.0) as client:
        if cfg.provider == "openai":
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
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                },
            )
            if resp.status_code >= 400:
                raise AIProviderExecutionError(
                    f"OpenAI API returned HTTP {resp.status_code}."
                )
            data = resp.json()
            return str(data["choices"][0]["message"]["content"])

        if cfg.provider == "anthropic":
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
                    "system": system_prompt,
                    "messages": [{"role": "user", "content": user_prompt}],
                },
            )
            if resp.status_code >= 400:
                raise AIProviderExecutionError(
                    f"Anthropic API returned HTTP {resp.status_code}."
                )
            data = resp.json()
            return str(data["content"][0]["text"])

    raise AIProviderNotConfiguredError(f"Unsupported AI provider: {cfg.provider}")


async def generate_executive_report(
    *,
    access_token: str,
    user_id: str,
    project_id: str | None = None,
) -> dict[str, Any]:
    """Fetch user's authorized Supabase records via RLS and generate an executive AI brief."""
    cfg = resolve_ai_provider()
    if cfg is None:
        raise AIProviderNotConfiguredError(
            "No AI provider API key is configured on the FastAPI backend."
        )

    supabase_url = (os.getenv("SUPABASE_URL") or "").strip()
    supabase_key = (os.getenv("SUPABASE_KEY") or "").strip()
    if not supabase_url or not supabase_key:
        raise AIProviderNotConfiguredError(
            "Supabase credentials are missing on the backend."
        )

    scoped_project = project_id.strip() if project_id and project_id.strip() else None

    project_params: dict[str, str] = {
        "select": "id,name,status,created_at",
        "owner_id": f"eq.{user_id}",
        "limit": "100",
    }
    if scoped_project:
        project_params["id"] = f"eq.{scoped_project}"

    task_params: dict[str, str] = {
        "select": "id,project_id,title,assigned_to,assignee_name,priority,status,due_date,created_at",
        "owner_id": f"eq.{user_id}",
        "limit": "300",
    }
    if scoped_project:
        task_params["project_id"] = f"eq.{scoped_project}"

    meeting_params: dict[str, str] = {
        "select": "id,project_id,title,scheduled_at,duration_minutes,status",
        "owner_id": f"eq.{user_id}",
        "limit": "150",
    }
    if scoped_project:
        meeting_params["project_id"] = f"eq.{scoped_project}"

    insight_params: dict[str, str] = {
        "select": "id,meeting_id,project_id,decisions,risks,created_at",
        "owner_id": f"eq.{user_id}",
        "limit": "100",
    }
    if scoped_project:
        insight_params["project_id"] = f"eq.{scoped_project}"

    action_params: dict[str, str] = {
        "select": "id,project_id,status,priority",
        "owner_id": f"eq.{user_id}",
        "limit": "200",
    }
    if scoped_project:
        action_params["project_id"] = f"eq.{scoped_project}"

    async with httpx.AsyncClient(timeout=20.0) as client:
        projects, tasks, meetings, insights, action_items = await asyncio.gather(
            _fetch_postgrest_table(
                client, supabase_url, supabase_key, access_token, "projects", project_params
            ),
            _fetch_postgrest_table(
                client, supabase_url, supabase_key, access_token, "tasks", task_params
            ),
            _fetch_postgrest_table(
                client, supabase_url, supabase_key, access_token, "meetings", meeting_params
            ),
            _fetch_postgrest_table(
                client,
                supabase_url,
                supabase_key,
                access_token,
                "meeting_insights",
                insight_params,
            ),
            _fetch_postgrest_table(
                client,
                supabase_url,
                supabase_key,
                access_token,
                "meeting_action_items",
                action_params,
            ),
        )

    today_utc = datetime.now(timezone.utc).date()
    projects_by_id = {str(p["id"]): p for p in projects if p.get("id")}

    completed_tasks = sum(1 for t in tasks if t.get("status") == "completed")
    pending_tasks = len(tasks) - completed_tasks
    overdue_tasks = []
    for t in tasks:
        if t.get("status") == "completed":
            continue
        due = _parse_iso_date(t.get("due_date"))
        if due and due < today_utc:
            overdue_tasks.append(
                {
                    "title": t.get("title"),
                    "project": projects_by_id.get(str(t.get("project_id") or ""), {}).get(
                        "name"
                    ),
                    "priority": t.get("priority"),
                    "due_date": t.get("due_date"),
                    "assigned_to": t.get("assignee_name") or t.get("assigned_to"),
                }
            )

    total_decisions = sum(
        len(i.get("decisions"))
        for i in insights
        if isinstance(i.get("decisions"), list)
    )
    total_risks = sum(
        len(i.get("risks")) for i in insights if isinstance(i.get("risks"), list)
    )

    report_metrics = {
        "today_utc": today_utc.isoformat(),
        "projects": {
            "total": len(projects),
            "active": sum(1 for p in projects if p.get("status") == "active"),
            "completed": sum(1 for p in projects if p.get("status") == "completed"),
            "on_hold": sum(1 for p in projects if p.get("status") == "on_hold"),
            "names": [
                {"name": p.get("name"), "status": p.get("status")} for p in projects[:20]
            ],
        },
        "tasks": {
            "total": len(tasks),
            "completed": completed_tasks,
            "pending": pending_tasks,
            "overdue": len(overdue_tasks),
            "completion_pct": round((completed_tasks / len(tasks)) * 100)
            if tasks
            else 0,
            "overdue_sample": overdue_tasks[:10],
        },
        "meetings": {
            "total": len(meetings),
            "completed": sum(1 for m in meetings if m.get("status") == "completed"),
            "total_hours": round(
                sum(int(m.get("duration_minutes") or 0) for m in meetings) / 60, 1
            ),
            "insights_generated": len(insights),
            "decisions_extracted": total_decisions,
            "risks_extracted": total_risks,
            "action_items_approved": sum(
                1 for a in action_items if a.get("status") == "approved"
            ),
            "action_items_pending": sum(
                1 for a in action_items if a.get("status") == "pending"
            ),
        },
    }

    if (
        len(projects) == 0
        and len(tasks) == 0
        and len(meetings) == 0
        and len(insights) == 0
    ):
        return {
            "provider": cfg.provider,
            "model": cfg.model,
            "report": {
                "headline": "No workspace activity recorded yet",
                "executive_summary": "Create projects, tasks, or meetings to generate an AI-powered executive progress brief.",
                "key_wins": [],
                "risks_and_delays": [],
                "recommended_actions": [
                    "Create your first project in the Projects workspace.",
                    "Schedule a meeting or add tasks with due dates to track completion velocity.",
                ],
            },
        }

    try:
        raw = await _call_provider_json(
            cfg,
            system_prompt=EXECUTIVE_REPORT_SYSTEM_PROMPT,
            user_prompt=f"REPORT_METRICS:\n{json.dumps(report_metrics, ensure_ascii=False)}",
        )
    except httpx.HTTPError as exc:
        raise AIProviderExecutionError(
            "Network error communicating with AI provider."
        ) from exc

    parsed = _extract_json_payload(raw)
    try:
        validated = ExecutiveReportPayload.model_validate(parsed)
    except Exception as exc:
        raise AIProviderExecutionError(
            "AI executive report output failed schema validation."
        ) from exc

    return {
        "provider": cfg.provider,
        "model": cfg.model,
        "report": validated.model_dump(),
    }
