"use client";

import { ChangeEvent, FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  BarChart3,
  Bot,
  BrainCircuit,
  CalendarDays,
  CheckCircle2,
  ClipboardCheck,
  FileText,
  FolderKanban,
  ListTodo,
  Loader2,
  Mic,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  Video,
  XCircle,
} from "lucide-react";
import UserProfile from "@/components/UserProfile";
import {
  AiStatusResponse,
  analyzeTranscript,
  DecisionExtraction,
  formatAssigneeOptionLabel,
  getAiStatus,
  listWorkspaceAssignees,
  notifyTaskEvent,
  RiskExtraction,
  WorkspaceAssignee,
} from "@/lib/api";
import { createClient } from "@/lib/supabase/client";
import { getValidAccessToken } from "@/lib/supabase/session";
import { getInsightSourceInfo } from "@/lib/voice";

type MeetingRecord = {
  id: string;
  project_id: string | null;
  title: string;
  scheduled_at: string;
  status: string;
};

type ProjectRecord = {
  id: string;
  name: string;
};

type ExistingTaskRecord = {
  id: string;
  project_id: string | null;
  title: string;
  status: string;
};

type InsightRecord = {
  id: string;
  meeting_id: string;
  project_id: string | null;
  transcript_id: string | null;
  summary: string;
  detailed_summary?: string | null;
  topics?: string[] | null;
  questions?: string[] | null;
  follow_up_recommendations?: string[] | null;
  whiteboard_notes?: string[] | null;
  key_points: string[];
  decisions: DecisionExtraction[];
  risks: RiskExtraction[];
  provider: string;
  model: string;
  created_at: string;
};

type ActionItemRecord = {
  id: string;
  insight_id: string;
  meeting_id: string;
  project_id: string | null;
  title: string;
  description: string;
  suggested_owner: string | null;
  priority: "low" | "medium" | "high" | "urgent";
  due_date: string | null;
  status: "pending" | "approved" | "dismissed";
  task_id: string | null;
  fingerprint: string;
  created_at: string;
};

type DraftActionItem = {
  title: string;
  description: string;
  suggested_owner: string;
  assigned_to: string;
  priority: "low" | "medium" | "high" | "urgent";
  due_date: string;
  project_id: string;
};

const SUPPORTED_EXTENSIONS = [".txt", ".md", ".vtt", ".srt", ".csv"];
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

function normalizeFingerprint(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanUploadedTranscript(raw: string, fileName: string): string {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  const ext = fileName.slice(fileName.lastIndexOf(".")).toLowerCase();

  if (ext === ".vtt") {
    return normalized
      .replace(/^WEBVTT[^\n]*\n*/i, "")
      .replace(/^\d{2}:\d{2}(?::\d{2})?\.\d{3}\s*-->\s*\d{2}:\d{2}(?::\d{2})?\.\d{3}[^\n]*$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  if (ext === ".srt") {
    return normalized
      .replace(/^\d+\s*$/gm, "")
      .replace(/^\d{2}:\d{2}:\d{2},\d{3}\s*-->\s*\d{2}:\d{2}:\d{2},\d{3}[^\n]*$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  return normalized;
}

function formatDateTime(value: string): string {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString();
}

type PostgrestErrorLike = {
  code?: string | null;
  message?: string | null;
} | null | undefined;

function isMissingTableError(err: PostgrestErrorLike): boolean {
  if (!err) return false;
  const code = (err.code || "").toUpperCase();
  const msg = (err.message || "").toLowerCase();
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the table")
  );
}

function isPermissionDeniedError(err: PostgrestErrorLike): boolean {
  if (!err) return false;
  const code = (err.code || "").toUpperCase();
  const msg = (err.message || "").toLowerCase();
  return code === "42501" || msg.includes("permission denied");
}

function formatErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  if (typeof err === "object" && err !== null && "message" in err) {
    const record = err as { message?: unknown; code?: unknown };
    if (typeof record.message === "string" && record.message.trim()) {
      const code =
        typeof record.code === "string" && record.code.trim()
          ? ` (${record.code.trim()})`
          : "";
      return `${record.message.trim()}${code}`;
    }
  }
  return fallback;
}

function normalizeIsoDate(value: string | null | undefined): string | null {
  const trimmed = (value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
}

function priorityBadgeClass(priority: string): string {
  switch (priority) {
    case "urgent":
      return "border-rose-500/30 bg-rose-500/15 text-rose-300";
    case "high":
      return "border-amber-500/30 bg-amber-500/15 text-amber-300";
    case "low":
      return "border-slate-500/30 bg-slate-500/15 text-slate-300";
    default:
      return "border-blue-500/30 bg-blue-500/15 text-blue-300";
  }
}

function riskBadgeClass(severity: string): string {
  switch (severity) {
    case "high":
      return "border-rose-500/30 bg-rose-500/15 text-rose-300";
    case "low":
      return "border-emerald-500/30 bg-emerald-500/15 text-emerald-300";
    default:
      return "border-amber-500/30 bg-amber-500/15 text-amber-300";
  }
}

export default function AiMeetingIntelligence() {
  const searchParams = useSearchParams();
  const supabase = useMemo(() => createClient(), []);

  const requestedInsightId = searchParams.get("insightId");
  const requestedMeetingId = searchParams.get("meetingId");

  const [aiStatus, setAiStatus] = useState<AiStatusResponse | null>(null);
  const [backendError, setBackendError] = useState("");
  const [statusLoading, setStatusLoading] = useState(true);

  const [meetings, setMeetings] = useState<MeetingRecord[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [existingTasks, setExistingTasks] = useState<ExistingTaskRecord[]>([]);
  const [assignees, setAssignees] = useState<WorkspaceAssignee[]>([]);
  const [insights, setInsights] = useState<InsightRecord[]>([]);
  const [actionItems, setActionItems] = useState<ActionItemRecord[]>([]);
  const [drafts, setDrafts] = useState<Record<string, DraftActionItem>>({});

  const [selectedMeetingId, setSelectedMeetingId] = useState("");
  const [selectedInsightId, setSelectedInsightId] = useState<string | null>(null);
  const [transcript, setTranscript] = useState("");
  const [sourceType, setSourceType] = useState<"paste" | "upload">("paste");
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);

  const [loadingWorkspace, setLoadingWorkspace] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const [savingItemId, setSavingItemId] = useState<string | null>(null);
  const [batchApproving, setBatchApproving] = useState(false);

  const [schemaWarning, setSchemaWarning] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const checkAiBackend = useCallback(async (withSpinner = true) => {
    if (withSpinner) {
      setStatusLoading(true);
      setBackendError("");
    }
    try {
      const status = await getAiStatus();
      setAiStatus(status);
      setBackendError("");
    } catch {
      setAiStatus(null);
      setBackendError(
        "FastAPI backend is unreachable. Start the backend server on port 8000 to analyze transcripts."
      );
    } finally {
      setStatusLoading(false);
    }
  }, []);

  const loadWorkspaceData = useCallback(async (withSpinner = true) => {
    if (withSpinner) {
      setLoadingWorkspace(true);
      setError("");
      setSchemaWarning("");
    }

    const [{ data: userData, error: userErr }, freshToken] = await Promise.all([
      supabase.auth.getUser(),
      getValidAccessToken(supabase),
    ]);
    if (userErr || !userData.user) {
      window.location.replace("/login");
      return;
    }

    const [meetingsRes, projectsRes, tasksRes, insightsRes, actionItemsRes, assigneesRes] =
      await Promise.all([
        supabase
          .from("meetings")
          .select("id,project_id,title,scheduled_at,status")
          .order("scheduled_at", { ascending: false }),
        supabase.from("projects").select("id,name").order("name"),
        supabase.from("tasks").select("id,project_id,title,status"),
        supabase
          .from("meeting_insights")
          .select("*")
          .order("created_at", { ascending: false }),
        supabase
          .from("meeting_action_items")
          .select("*")
          .order("created_at", { ascending: true }),
        freshToken
          ? listWorkspaceAssignees({ accessToken: freshToken }).catch(() => ({
              assignees: [],
            }))
          : Promise.resolve({ assignees: [] }),
      ]);

    const loadedMeetings = (meetingsRes.data || []) as MeetingRecord[];
    setMeetings(loadedMeetings);
    setProjects((projectsRes.data || []) as ProjectRecord[]);
    setExistingTasks((tasksRes.data || []) as ExistingTaskRecord[]);
    setAssignees(assigneesRes.assignees || []);

    if (meetingsRes.error) {
      setError(meetingsRes.error.message);
    }

    if (insightsRes.error || actionItemsRes.error) {
      const firstErr = insightsRes.error || actionItemsRes.error;
      const msg = firstErr?.message || "Unable to load AI Meeting Intelligence records.";
      if (isMissingTableError(insightsRes.error) || isMissingTableError(actionItemsRes.error)) {
        setSchemaWarning(
          "AI Meeting Intelligence database tables are not created yet. Run supabase/ai_meeting_intelligence.sql in your Supabase SQL Editor."
        );
      } else if (
        isPermissionDeniedError(insightsRes.error) ||
        isPermissionDeniedError(actionItemsRes.error)
      ) {
        setError(
          "AI tables exist in Supabase, but the authenticated role lacks table privileges (42501 permission denied). Run the GRANT ... TO authenticated statement from supabase/ai_meeting_intelligence.sql in Supabase SQL Editor."
        );
      } else {
        setError(msg);
      }
      setInsights([]);
      setActionItems([]);
    } else {
      const loadedInsights = (insightsRes.data || []) as InsightRecord[];
      const loadedActions = (actionItemsRes.data || []) as ActionItemRecord[];
      setInsights(loadedInsights);
      setActionItems(loadedActions);

      const nextDrafts: Record<string, DraftActionItem> = {};
      loadedActions.forEach((item) => {
        nextDrafts[item.id] = {
          title: item.title,
          description: item.description || "",
          suggested_owner: item.suggested_owner || "",
          assigned_to: "",
          priority: item.priority || "medium",
          due_date: item.due_date || "",
          project_id: item.project_id || "",
        };
      });
      setDrafts(nextDrafts);

      setSelectedInsightId((prev) => {
        if (requestedInsightId && loadedInsights.some((i) => i.id === requestedInsightId)) {
          return requestedInsightId;
        }
        if (
          requestedMeetingId &&
          loadedInsights.some((i) => i.meeting_id === requestedMeetingId)
        ) {
          return (
            loadedInsights.find((i) => i.meeting_id === requestedMeetingId)?.id ?? null
          );
        }
        if (prev && loadedInsights.some((i) => i.id === prev)) {
          return prev;
        }
        return loadedInsights[0]?.id ?? null;
      });
    }

    setSelectedMeetingId((prev) => {
      if (requestedMeetingId && loadedMeetings.some((m) => m.id === requestedMeetingId)) {
        return requestedMeetingId;
      }
      if (prev && loadedMeetings.some((m) => m.id === prev)) {
        return prev;
      }
      return loadedMeetings[0]?.id ?? "";
    });

    setLoadingWorkspace(false);
  }, [requestedInsightId, requestedMeetingId, supabase]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void checkAiBackend(false);
      void loadWorkspaceData(false);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [checkAiBackend, loadWorkspaceData]);

  const meetingsById = useMemo(
    () => new Map(meetings.map((m) => [m.id, m])),
    [meetings]
  );

  const projectsById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects]
  );

  const selectedInsight = useMemo(
    () => insights.find((item) => item.id === selectedInsightId) ?? null,
    [insights, selectedInsightId]
  );

  const selectedInsightActions = useMemo(
    () =>
      selectedInsight
        ? actionItems.filter((item) => item.insight_id === selectedInsight.id)
        : [],
    [actionItems, selectedInsight]
  );

  const existingTaskFingerprints = useMemo(() => {
    const keys = new Set<string>();
    existingTasks.forEach((task) => {
      keys.add(`${task.project_id || "none"}::${normalizeFingerprint(task.title)}`);
      keys.add(`any::${normalizeFingerprint(task.title)}`);
    });
    return keys;
  }, [existingTasks]);

  function isDuplicateTask(title: string, projectId: string): boolean {
    const fp = normalizeFingerprint(title);
    if (!fp) return false;
    return existingTaskFingerprints.has(`${projectId || "none"}::${fp}`);
  }

  async function handleFileUpload(e: ChangeEvent<HTMLInputElement>) {
    setError("");
    setSuccess("");
    const file = e.target.files?.[0];
    if (!file) return;

    const dotIdx = file.name.lastIndexOf(".");
    const ext = dotIdx >= 0 ? file.name.slice(dotIdx).toLowerCase() : "";
    if (!SUPPORTED_EXTENSIONS.includes(ext)) {
      setError(
        `Unsupported file type "${ext || "unknown"}". Upload a ${SUPPORTED_EXTENSIONS.join(", ")} transcript file.`
      );
      e.target.value = "";
      return;
    }

    if (file.size === 0) {
      setError("The uploaded transcript file is empty.");
      e.target.value = "";
      return;
    }

    if (file.size > MAX_UPLOAD_BYTES) {
      setError("Transcript file exceeds the 2 MB size limit.");
      e.target.value = "";
      return;
    }

    try {
      const rawText = await file.text();
      if (rawText.includes("\u0000")) {
        setError("Uploaded file appears to be binary rather than plain text.");
        e.target.value = "";
        return;
      }
      const cleaned = cleanUploadedTranscript(rawText, file.name);
      if (!cleaned) {
        setError("No readable transcript text was found in the uploaded file.");
        e.target.value = "";
        return;
      }
      setTranscript(cleaned);
      setSourceType("upload");
      setUploadedFileName(file.name);
      setSuccess(`Loaded transcript from "${file.name}".`);
    } catch {
      setError("Unable to read the selected transcript file.");
    } finally {
      e.target.value = "";
    }
  }

  async function handleAnalyze(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError("");
    setSuccess("");

    if (!selectedMeetingId) {
      setError("Please select a meeting to associate with this transcript.");
      return;
    }

    const cleanedTranscript = transcript.trim();
    const wordCount = cleanedTranscript ? cleanedTranscript.split(/\s+/).length : 0;
    if (cleanedTranscript.length < 20 || wordCount < 3) {
      setError(
        "Please provide a valid meeting transcript (at least 20 characters and 3 words)."
      );
      return;
    }

    if (aiStatus && !aiStatus.configured) {
      setError(aiStatus.message);
      return;
    }

    setAnalyzing(true);

    try {
      const [{ data: userData }, { data: sessionData }] = await Promise.all([
        supabase.auth.getUser(),
        supabase.auth.getSession(),
      ]);

      const user = userData.user;
      const accessToken = sessionData.session?.access_token;
      if (!user || !accessToken) {
        window.location.replace("/login");
        return;
      }

      const meeting = meetingsById.get(selectedMeetingId);
      const project = meeting?.project_id
        ? projectsById.get(meeting.project_id)
        : undefined;

      const aiResult = await analyzeTranscript({
        accessToken,
        meeting_id: selectedMeetingId,
        meeting_title: meeting?.title,
        project_name: project?.name,
        meeting_date: meeting?.scheduled_at,
        transcript: cleanedTranscript,
      });

      const { data: transcriptRow, error: transcriptErr } = await supabase
        .from("meeting_transcripts")
        .insert({
          owner_id: user.id,
          meeting_id: selectedMeetingId,
          project_id: meeting?.project_id ?? null,
          source_type: sourceType,
          file_name: uploadedFileName,
          content: cleanedTranscript,
          word_count: aiResult.word_count,
        })
        .select("id")
        .single();

      if (transcriptErr) throw transcriptErr;

      const baseInsightPayload = {
        owner_id: user.id,
        meeting_id: selectedMeetingId,
        project_id: meeting?.project_id ?? null,
        transcript_id: transcriptRow.id,
        summary: aiResult.analysis.summary,
        key_points: aiResult.analysis.key_points,
        decisions: aiResult.analysis.decisions,
        risks: aiResult.analysis.risks,
        provider: aiResult.provider,
        model: aiResult.model,
      };
      const extendedInsightPayload = {
        ...baseInsightPayload,
        detailed_summary: aiResult.analysis.detailed_summary || null,
        topics: aiResult.analysis.topics || [],
        questions: aiResult.analysis.unresolved_questions || [],
        follow_up_recommendations:
          aiResult.analysis.follow_up_recommendations || [],
      };

      let insightRes = await supabase
        .from("meeting_insights")
        .insert(extendedInsightPayload)
        .select("*")
        .single();
      if (
        insightRes.error &&
        /column|schema cache|pgrst204/i.test(insightRes.error.message || "")
      ) {
        insightRes = await supabase
          .from("meeting_insights")
          .insert(baseInsightPayload)
          .select("*")
          .single();
      }
      const { data: insightRow, error: insightErr } = insightRes;

      if (insightErr) throw insightErr;

      if (aiResult.analysis.action_items.length > 0) {
        const seenInBatch = new Set<string>();
        const rowsToInsert = aiResult.analysis.action_items
          .map((item) => {
            const fp = normalizeFingerprint(item.title);
            return {
              owner_id: user.id,
              insight_id: insightRow.id,
              meeting_id: selectedMeetingId,
              project_id: meeting?.project_id ?? null,
              title: item.title.trim(),
              description: (item.description || "").trim(),
              suggested_owner: item.suggested_owner?.trim() || null,
              priority: item.priority || "medium",
              due_date: item.due_date || null,
              status: "pending",
              fingerprint: fp || item.title.trim().toLowerCase(),
            };
          })
          .filter((row) => {
            if (!row.title || seenInBatch.has(row.fingerprint)) return false;
            seenInBatch.add(row.fingerprint);
            return true;
          });

        if (rowsToInsert.length > 0) {
          const { error: actionErr } = await supabase
            .from("meeting_action_items")
            .insert(rowsToInsert);
          if (actionErr) throw actionErr;
        }
      }

      setTranscript("");
      setUploadedFileName(null);
      setSourceType("paste");
      await loadWorkspaceData();
      setSelectedInsightId(insightRow.id);
      setSuccess("Transcript analyzed and AI insights saved.");
    } catch (err) {
      setError(
        formatErrorMessage(err, "Unable to process transcript with AI.")
      );
    } finally {
      setAnalyzing(false);
    }
  }

  function updateDraft(id: string, patch: Partial<DraftActionItem>) {
    setDrafts((prev) => ({
      ...prev,
      [id]: {
        ...(prev[id] || {
          title: "",
          description: "",
          suggested_owner: "",
          priority: "medium",
          due_date: "",
          project_id: "",
        }),
        ...patch,
      },
    }));
  }

  async function approveActionItem(item: ActionItemRecord) {
    if (savingItemId === item.id || item.status !== "pending") return;

    setError("");
    setSuccess("");
    const draft = drafts[item.id];
    const title = (draft?.title ?? item.title).trim();
    if (!title) {
      setError("Task title cannot be empty.");
      return;
    }

    const projectId = (draft?.project_id ?? item.project_id ?? "").trim() || null;
    const fp = normalizeFingerprint(title) || title.toLowerCase();
    const assignedTo = (draft?.assigned_to ?? "").trim() || null;
    const selectedMember = assignedTo
      ? assignees.find((a) => a.user_id === assignedTo)
      : undefined;
    const suggestedOwner =
      (draft?.suggested_owner ?? item.suggested_owner ?? "").trim() ||
      selectedMember?.display_name ||
      null;
    const dueDate = normalizeIsoDate(draft?.due_date ?? item.due_date);
    const priority = draft?.priority ?? item.priority ?? "medium";

    setSavingItemId(item.id);
    try {
      const { data: userData } = await supabase.auth.getUser();
      if (!userData.user) {
        window.location.replace("/login");
        return;
      }

      const { data: existingApproved, error: approvedCheckErr } = await supabase
        .from("meeting_action_items")
        .select("id")
        .eq("owner_id", userData.user.id)
        .eq("meeting_id", item.meeting_id)
        .eq("fingerprint", fp)
        .eq("status", "approved")
        .limit(1);
      if (approvedCheckErr) throw approvedCheckErr;

      if ((existingApproved || []).length > 0) {
        setError(
          `An action item for "${title}" has already been approved for this meeting.`
        );
        return;
      }

      let taskQuery = supabase
        .from("tasks")
        .select("id,title,project_id")
        .eq("owner_id", userData.user.id);
      if (projectId) {
        taskQuery = taskQuery.eq("project_id", projectId);
      } else {
        taskQuery = taskQuery.is("project_id", null);
      }

      const { data: currentProjectTasks, error: checkErr } = await taskQuery;
      if (checkErr) throw checkErr;

      const hasDuplicate = (currentProjectTasks || []).some(
        (t) => normalizeFingerprint(t.title) === fp
      );
      if (hasDuplicate) {
        setError(
          `A task named "${title}" already exists in Tasks for this project.`
        );
        return;
      }

      const meeting = meetingsById.get(item.meeting_id);
      const rawDesc = (draft?.description ?? item.description ?? "").trim();
      const contextNotes: string[] = [];
      if (suggestedOwner && !rawDesc.includes(`Suggested owner: ${suggestedOwner}`)) {
        contextNotes.push(`Suggested owner: ${suggestedOwner}`);
      }
      if (meeting && !rawDesc.includes(`From meeting: ${meeting.title}`)) {
        contextNotes.push(`From meeting: ${meeting.title}`);
      }
      const fullDescription = [rawDesc, contextNotes.join("\n")]
        .filter(Boolean)
        .join("\n\n");

      // Note: public.tasks.assigned_to is uuid in the live schema, so human owner
      // names from transcripts are preserved in assignee_name / meeting_action_items.suggested_owner
      // and included in the task description rather than passing a non-UUID string.
      const baseTaskInsert = {
        owner_id: userData.user.id,
        project_id: projectId,
        title,
        description: fullDescription,
        priority,
        status: "todo",
        due_date: dueDate,
      };
      let taskInsertRes = await supabase
        .from("tasks")
        .insert({
          ...baseTaskInsert,
          source_meeting_id: item.meeting_id,
          assigned_to: assignedTo,
          assignee_name: suggestedOwner,
        })
        .select("id,project_id,title,status")
        .single();
      if (
        taskInsertRes.error &&
        /column|schema cache|pgrst204/i.test(taskInsertRes.error.message || "")
      ) {
        taskInsertRes = await supabase
          .from("tasks")
          .insert(baseTaskInsert)
          .select("id,project_id,title,status")
          .single();
      }
      const { data: createdTask, error: insertErr } = taskInsertRes;

      if (insertErr) throw insertErr;

      const freshToken = await getValidAccessToken(supabase);
      if (freshToken) {
        await notifyTaskEvent({
          accessToken: freshToken,
          taskId: createdTask.id,
        }).catch(() => undefined);
      }

      const { error: updateErr } = await supabase
        .from("meeting_action_items")
        .update({
          title,
          description: rawDesc,
          suggested_owner: suggestedOwner,
          priority,
          due_date: dueDate,
          project_id: projectId,
          fingerprint: fp,
          status: "approved",
          task_id: createdTask.id,
          approved_at: new Date().toISOString(),
        })
        .eq("id", item.id);

      if (updateErr) {
        await supabase.from("tasks").delete().eq("id", createdTask.id);
        throw updateErr;
      }

      setExistingTasks((prev) => [...prev, createdTask as ExistingTaskRecord]);
      setActionItems((prev) =>
        prev.map((row) =>
          row.id === item.id
            ? {
                ...row,
                title,
                description: rawDesc,
                suggested_owner: suggestedOwner,
                priority,
                due_date: dueDate,
                project_id: projectId,
                fingerprint: fp,
                status: "approved",
                task_id: createdTask.id,
              }
            : row
        )
      );
      setSuccess(`Saved "${title}" to Tasks.`);
    } catch (err) {
      setError(formatErrorMessage(err, "Unable to approve action item."));
    } finally {
      setSavingItemId(null);
    }
  }

  async function dismissActionItem(item: ActionItemRecord) {
    setError("");
    setSuccess("");
    setSavingItemId(item.id);
    try {
      const { error: updateErr } = await supabase
        .from("meeting_action_items")
        .update({ status: "dismissed" })
        .eq("id", item.id);
      if (updateErr) throw updateErr;

      setActionItems((prev) =>
        prev.map((row) =>
          row.id === item.id ? { ...row, status: "dismissed" } : row
        )
      );
    } catch (err) {
      setError(formatErrorMessage(err, "Unable to dismiss action item."));
    } finally {
      setSavingItemId(null);
    }
  }

  async function approveAllPending() {
    const pending = selectedInsightActions.filter((item) => {
      if (item.status !== "pending") return false;
      const draft = drafts[item.id];
      const title = (draft?.title ?? item.title).trim();
      const projectId = (draft?.project_id ?? item.project_id ?? "").trim();
      return Boolean(title) && !isDuplicateTask(title, projectId);
    });

    if (pending.length === 0) {
      setError("No non-duplicate pending action items to approve.");
      return;
    }

    setBatchApproving(true);
    for (const item of pending) {
      await approveActionItem(item);
    }
    setBatchApproving(false);
  }

  async function deleteInsight(insightId: string) {
    if (!window.confirm("Delete this AI insight and its unapproved action items?")) {
      return;
    }
    setError("");
    setSuccess("");
    const { error: delErr } = await supabase
      .from("meeting_insights")
      .delete()
      .eq("id", insightId);
    if (delErr) {
      setError(delErr.message);
      return;
    }
    await loadWorkspaceData();
    setSuccess("Insight deleted.");
  }

  const wordCount = transcript.trim() ? transcript.trim().split(/\s+/).length : 0;

  return (
    <main className="min-h-screen bg-[#0b1020] text-white">
      <header className="sticky top-0 z-20 border-b border-white/10 bg-[#0b1020]/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-5 py-4 md:px-8">
          <div className="flex items-center gap-4">
            <Link
              href="/"
              className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-xs font-semibold text-gray-300 transition hover:border-blue-400/50 hover:text-white"
            >
              <ArrowLeft size={14} /> Dashboard
            </Link>
            <div>
              <h1 className="flex items-center gap-2 text-xl font-bold tracking-tight">
                <BrainCircuit size={22} className="text-blue-400" />
                AI Meeting Intelligence
              </h1>
              <p className="text-xs text-gray-400">
                Analyze transcripts for summaries, decisions, risks, and approved tasks
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {[
              { href: "/live-transcription", label: "Live Transcription", icon: Mic },
              { href: "/project-assistant", label: "Project Assistant", icon: Bot },
              { href: "/reports", label: "Reports", icon: BarChart3 },
              { href: "/meetings", label: "Meetings", icon: Video },
              { href: "/projects", label: "Projects", icon: FolderKanban },
              { href: "/tasks", label: "Tasks", icon: ListTodo },
              { href: "/calendar", label: "Calendar", icon: CalendarDays },
            ].map((nav) => {
              const Icon = nav.icon;
              return (
                <Link
                  key={nav.href}
                  href={nav.href}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-xs font-medium text-gray-300 transition hover:border-white/25 hover:text-white"
                >
                  <Icon size={14} /> {nav.label}
                </Link>
              );
            })}
            <UserProfile variant="avatar" />
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-7xl space-y-6 px-5 py-7 md:px-8">
        {/* AI Provider Status Banner */}
        <section className="rounded-2xl border border-white/10 bg-[#151c30] p-4 shadow-xl">
          <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
            <div className="flex items-start gap-3">
              <div
                className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                  backendError
                    ? "bg-rose-500/15 text-rose-400"
                    : aiStatus?.configured
                    ? "bg-emerald-500/15 text-emerald-400"
                    : "bg-amber-500/15 text-amber-300"
                }`}
              >
                {statusLoading ? (
                  <Loader2 size={18} className="animate-spin" />
                ) : aiStatus?.configured ? (
                  <Sparkles size={18} />
                ) : (
                  <AlertTriangle size={18} />
                )}
              </div>
              <div>
                <p className="text-sm font-semibold">
                  {statusLoading
                    ? "Checking FastAPI AI provider status..."
                    : backendError
                    ? "FastAPI AI Backend Offline"
                    : aiStatus?.configured
                    ? `Backend AI Connected (${aiStatus.provider} · ${aiStatus.model})`
                    : "AI Provider Not Configured on FastAPI Backend"}
                </p>
                <p className="mt-1 text-xs text-gray-400">
                  {statusLoading
                    ? "Verifying backend configuration..."
                    : backendError ||
                      aiStatus?.message ||
                      "Unable to inspect AI provider configuration."}
                </p>
                {!statusLoading && !backendError && aiStatus && !aiStatus.configured && (
                  <p className="mt-1.5 text-xs text-amber-300/90">
                    Required backend variable (set one in <code>backend/.env</code>):{" "}
                    {aiStatus.required_env_options.join(" · ")}
                  </p>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void checkAiBackend()}
              className="inline-flex shrink-0 items-center gap-2 rounded-lg border border-white/10 bg-[#0b1020] px-3 py-2 text-xs font-medium text-gray-300 transition hover:border-blue-400/40 hover:text-white"
            >
              <RefreshCw size={13} /> Recheck Backend
            </button>
          </div>
        </section>

        {schemaWarning && (
          <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-200">
            <p className="font-semibold">Database Migration Required</p>
            <p className="mt-1 text-xs text-amber-200/90">{schemaWarning}</p>
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
            {error}
          </div>
        )}

        {success && (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300">
            {success}
          </div>
        )}

        {/* Main Two-Column Workspace */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[430px_1fr]">
          {/* Left Column: Transcript Input + Saved History */}
          <div className="space-y-6">
            <form
              onSubmit={handleAnalyze}
              className="rounded-2xl border border-white/10 bg-[#151c30] p-6 shadow-2xl"
            >
              <h2 className="text-lg font-semibold">Analyze Meeting Transcript</h2>
              <p className="mt-1 text-xs text-gray-400">
                Paste a transcript or upload a text file linked to an existing meeting.
              </p>

              <div className="mt-5 space-y-4">
                <div>
                  <label className="mb-2 block text-xs font-medium text-gray-300">
                    Associate with meeting
                  </label>
                  {meetings.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-white/15 bg-[#0b1020] p-3 text-xs text-gray-400">
                      No meetings found.{" "}
                      <Link href="/meetings" className="font-semibold text-blue-400 hover:underline">
                        Create a meeting first
                      </Link>{" "}
                      to attach transcripts and insights.
                    </div>
                  ) : (
                    <select
                      value={selectedMeetingId}
                      onChange={(e) => setSelectedMeetingId(e.target.value)}
                      required
                      className="w-full rounded-lg border border-white/10 bg-[#0b1020] px-3 py-2.5 text-sm text-white outline-none focus:border-blue-400"
                    >
                      {meetings.map((meeting) => {
                        const project = meeting.project_id
                          ? projectsById.get(meeting.project_id)
                          : undefined;
                        return (
                          <option key={meeting.id} value={meeting.id}>
                            {meeting.title}
                            {project ? ` (${project.name})` : ""} —{" "}
                            {new Date(meeting.scheduled_at).toLocaleDateString()}
                          </option>
                        );
                      })}
                    </select>
                  )}
                </div>

                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <label className="text-xs font-medium text-gray-300">
                      Meeting transcript
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-white/10 bg-[#0b1020] px-2.5 py-1.5 text-xs font-medium text-blue-400 transition hover:border-blue-400/50">
                      <Upload size={13} /> Upload file
                      <input
                        type="file"
                        accept=".txt,.md,.vtt,.srt,.csv,text/plain,text/markdown,text/vtt,text/csv"
                        onChange={(e) => void handleFileUpload(e)}
                        className="hidden"
                      />
                    </label>
                  </div>

                  <textarea
                    rows={9}
                    value={transcript}
                    onChange={(e) => {
                      setTranscript(e.target.value);
                      if (sourceType !== "paste") {
                        setSourceType("paste");
                        setUploadedFileName(null);
                      }
                    }}
                    placeholder="Paste speaker notes or transcript here (e.g. 'Alice: We agreed to ship v1 on 2026-12-22. Bob will finalize API tests by Friday...')"
                    className="w-full rounded-lg border border-white/10 bg-[#0b1020] px-3.5 py-3 text-sm leading-6 text-white placeholder:text-gray-500 outline-none focus:border-blue-400"
                  />

                  <div className="mt-1.5 flex items-center justify-between text-[11px] text-gray-400">
                    <span>
                      {uploadedFileName
                        ? `Uploaded: ${uploadedFileName}`
                        : "Supported: .txt, .md, .vtt, .srt, .csv"}
                    </span>
                    <span>{wordCount} words</span>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={
                    analyzing ||
                    meetings.length === 0 ||
                    Boolean(backendError) ||
                    Boolean(aiStatus && !aiStatus.configured) ||
                    Boolean(schemaWarning)
                  }
                  className="flex w-full items-center justify-center gap-2 rounded-lg bg-blue-600 py-3 text-sm font-semibold text-white transition hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {analyzing ? (
                    <>
                      <Loader2 size={16} className="animate-spin" />
                      Analyzing transcript...
                    </>
                  ) : (
                    <>
                      <Sparkles size={16} />
                      Analyze Transcript with AI
                    </>
                  )}
                </button>
              </div>
            </form>

            {/* Saved Insights History */}
            <section className="rounded-2xl border border-white/10 bg-[#151c30] p-5 shadow-2xl">
              <div className="mb-4 flex items-center justify-between">
                <div>
                  <h2 className="text-base font-semibold">Saved Insights</h2>
                  <p className="text-xs text-gray-400">
                    {insights.length} analyzed {insights.length === 1 ? "meeting" : "meetings"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void loadWorkspaceData()}
                  className="rounded-lg border border-white/10 bg-[#0b1020] p-2 text-gray-300 hover:text-white"
                  title="Refresh insights"
                >
                  <RefreshCw size={14} />
                </button>
              </div>

              {loadingWorkspace ? (
                <p className="py-6 text-center text-xs text-gray-400">
                  Loading saved meeting insights...
                </p>
              ) : insights.length === 0 ? (
                <div className="rounded-xl border border-dashed border-white/10 bg-[#0b1020] p-5 text-center text-xs text-gray-400">
                  No AI meeting insights saved yet. Analyze a meeting transcript above to generate summaries, decisions, risks, and action items.
                </div>
              ) : (
                <div className="space-y-2.5 max-h-[420px] overflow-y-auto pr-1">
                  {insights.map((insight) => {
                    const meeting = meetingsById.get(insight.meeting_id);
                    const pendingCount = actionItems.filter(
                      (a) => a.insight_id === insight.id && a.status === "pending"
                    ).length;
                    const active = insight.id === selectedInsightId;

                    return (
                      <button
                        key={insight.id}
                        type="button"
                        onClick={() => setSelectedInsightId(insight.id)}
                        className={`w-full rounded-xl border p-3.5 text-left transition ${
                          active
                            ? "border-blue-400/60 bg-blue-500/15"
                            : "border-white/10 bg-[#0b1020] hover:border-white/25"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <p className="truncate text-sm font-semibold text-white">
                            {meeting?.title || "Meeting"}
                          </p>
                          {pendingCount > 0 && (
                            <span className="shrink-0 rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                              {pendingCount} pending
                            </span>
                          )}
                        </div>
                        <p className="mt-1 line-clamp-2 text-xs text-gray-400">
                          {insight.summary}
                        </p>
                        <p className="mt-2 text-[10px] text-gray-500">
                          {formatDateTime(insight.created_at)} · {insight.provider}
                        </p>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          </div>

          {/* Right Column: Selected Insight Details + Action Item Approval */}
          <div className="space-y-6">
            {!selectedInsight ? (
              <div className="flex min-h-[420px] flex-col items-center justify-center rounded-2xl border border-dashed border-white/15 bg-[#151c30] p-10 text-center">
                <BrainCircuit size={44} className="text-blue-400/80" />
                <h2 className="mt-4 text-lg font-semibold">
                  No Insight Selected
                </h2>
                <p className="mt-2 max-w-md text-sm text-gray-400">
                  Select an existing meeting insight from the list or analyze a new transcript to review summaries, decisions, risks, and task proposals.
                </p>
              </div>
            ) : (
              <>
                {/* Insight Header & Summary */}
                <section className="rounded-2xl border border-white/10 bg-[#151c30] p-6 shadow-2xl">
                  <div className="flex flex-wrap items-start justify-between gap-4 border-b border-white/10 pb-4">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-full border border-blue-400/30 bg-blue-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-blue-300">
                          {selectedInsight.provider} · {selectedInsight.model}
                        </span>
                        {(() => {
                          const src = getInsightSourceInfo(selectedInsight);
                          return (
                            <span
                              className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                                src.kind === "audio"
                                  ? "border-emerald-400/30 bg-emerald-500/15 text-emerald-300"
                                  : src.kind === "combined"
                                  ? "border-violet-400/30 bg-violet-500/15 text-violet-300"
                                  : "border-amber-400/30 bg-amber-500/15 text-amber-300"
                              }`}
                            >
                              Source: {src.label}
                            </span>
                          );
                        })()}
                        {selectedInsight.project_id &&
                          projectsById.get(selectedInsight.project_id) && (
                            <Link
                              href="/projects"
                              className="rounded-full border border-indigo-400/30 bg-indigo-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-300 hover:bg-indigo-500/25"
                            >
                              {projectsById.get(selectedInsight.project_id)?.name}
                            </Link>
                          )}
                      </div>
                      <h2 className="mt-2 text-xl font-bold">
                        {meetingsById.get(selectedInsight.meeting_id)?.title ||
                          "Meeting Insight"}
                      </h2>
                      <p className="mt-1 text-xs text-gray-400">
                        Generated {formatDateTime(selectedInsight.created_at)} ·{" "}
                        <Link
                          href="/meetings"
                          className="font-medium text-blue-400 hover:underline"
                        >
                          View in Meetings
                        </Link>
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => void deleteInsight(selectedInsight.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20"
                    >
                      <Trash2 size={13} /> Delete
                    </button>
                  </div>

                  <div className="mt-5">
                    <h3 className="flex items-center gap-2 text-sm font-semibold text-blue-300">
                      <FileText size={15} /> Executive Summary
                    </h3>
                    <p className="mt-2 rounded-xl border border-white/10 bg-[#0b1020] p-4 text-sm leading-6 text-gray-200">
                      {selectedInsight.summary}
                    </p>
                  </div>

                  {selectedInsight.detailed_summary && (
                    <div className="mt-4">
                      <h3 className="text-sm font-semibold text-indigo-300">
                        Detailed Summary
                      </h3>
                      <p className="mt-2 whitespace-pre-wrap rounded-xl border border-white/10 bg-[#0b1020] p-4 text-sm leading-6 text-gray-300">
                        {selectedInsight.detailed_summary}
                      </p>
                    </div>
                  )}

                  {selectedInsight.topics && selectedInsight.topics.length > 0 && (
                    <div className="mt-4 flex flex-wrap gap-2">
                      {selectedInsight.topics.map((topic, idx) => (
                        <span
                          key={idx}
                          className="rounded-full border border-indigo-400/20 bg-indigo-500/10 px-3 py-1 text-xs text-indigo-200"
                        >
                          {topic}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Key Discussion Points */}
                  <div className="mt-6">
                    <h3 className="text-sm font-semibold text-gray-200">
                      Key Discussion Points
                    </h3>
                    {selectedInsight.key_points.length === 0 ? (
                      <p className="mt-2 text-xs text-gray-400">
                        No key discussion points extracted.
                      </p>
                    ) : (
                      <ul className="mt-2 space-y-2">
                        {selectedInsight.key_points.map((point, index) => (
                          <li
                            key={index}
                            className="flex items-start gap-2.5 rounded-xl border border-white/5 bg-[#0b1020] px-3.5 py-2.5 text-sm text-gray-300"
                          >
                            <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-blue-400" />
                            <span>{point}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </section>

                {/* Decisions & Risks Grid */}
                <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
                  <section className="rounded-2xl border border-white/10 bg-[#151c30] p-6 shadow-2xl">
                    <h3 className="flex items-center gap-2 text-base font-semibold text-emerald-300">
                      <CheckCircle2 size={17} /> Decisions Identified
                    </h3>
                    {selectedInsight.decisions.length === 0 ? (
                      <p className="mt-3 rounded-xl border border-dashed border-white/10 bg-[#0b1020] p-4 text-xs text-gray-400">
                        No explicit decisions were confirmed in this transcript.
                      </p>
                    ) : (
                      <div className="mt-3 space-y-3">
                        {selectedInsight.decisions.map((item, idx) => (
                          <div
                            key={idx}
                            className="rounded-xl border border-emerald-500/20 bg-[#0b1020] p-3.5"
                          >
                            <p className="text-sm font-medium text-white">
                              {item.decision}
                            </p>
                            {(item.owner || item.context) && (
                              <p className="mt-1.5 text-xs text-gray-400">
                                {item.owner ? `Owner: ${item.owner}` : ""}
                                {item.owner && item.context ? " · " : ""}
                                {item.context || ""}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  <section className="rounded-2xl border border-white/10 bg-[#151c30] p-6 shadow-2xl">
                    <h3 className="flex items-center gap-2 text-base font-semibold text-amber-300">
                      <ShieldAlert size={17} /> Risks, Blockers & Questions
                    </h3>
                    {selectedInsight.risks.length === 0 ? (
                      <p className="mt-3 rounded-xl border border-dashed border-white/10 bg-[#0b1020] p-4 text-xs text-gray-400">
                        No risks, blockers, or unresolved questions mentioned in this transcript.
                      </p>
                    ) : (
                      <div className="mt-3 space-y-3">
                        {selectedInsight.risks.map((item, idx) => (
                          <div
                            key={idx}
                            className="rounded-xl border border-white/10 bg-[#0b1020] p-3.5"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${riskBadgeClass(
                                  item.severity
                                )}`}
                              >
                                {item.kind} · {item.severity}
                              </span>
                              {item.owner && (
                                <span className="text-[11px] text-gray-400">
                                  Owner: {item.owner}
                                </span>
                              )}
                            </div>
                            <p className="mt-2 text-sm text-gray-200">{item.risk}</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </div>

                {/* Action Items Review & Approval -> Tasks */}
                <section className="rounded-2xl border border-white/10 bg-[#151c30] p-6 shadow-2xl">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
                    <div>
                      <h3 className="flex items-center gap-2 text-base font-semibold">
                        <ClipboardCheck size={18} className="text-blue-400" />
                        Extracted Action Items (Review Before Saving to Tasks)
                      </h3>
                      <p className="mt-1 text-xs text-gray-400">
                        Edit suggested owners, priorities, deadlines, or projects before approving into your Tasks workspace.
                      </p>
                    </div>

                    {selectedInsightActions.some((a) => a.status === "pending") && (
                      <button
                        type="button"
                        disabled={batchApproving}
                        onClick={() => void approveAllPending()}
                        className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
                      >
                        {batchApproving ? (
                          <Loader2 size={14} className="animate-spin" />
                        ) : (
                          <CheckCircle2 size={14} />
                        )}
                        Approve All Non-Duplicates
                      </button>
                    )}
                  </div>

                  {selectedInsightActions.length === 0 ? (
                    <p className="mt-4 rounded-xl border border-dashed border-white/10 bg-[#0b1020] p-5 text-center text-xs text-gray-400">
                      No explicit action items or commitments were found in this transcript.
                    </p>
                  ) : (
                    <div className="mt-4 space-y-4">
                      {selectedInsightActions.map((item) => {
                        const draft = drafts[item.id] || {
                          title: item.title,
                          description: item.description || "",
                          suggested_owner: item.suggested_owner || "",
                          assigned_to: "",
                          priority: item.priority || "medium",
                          due_date: item.due_date || "",
                          project_id: item.project_id || "",
                        };
                        const duplicate =
                          item.status === "pending" &&
                          isDuplicateTask(draft.title, draft.project_id);
                        const busy = savingItemId === item.id;

                        return (
                          <article
                            key={item.id}
                            className="rounded-xl border border-white/10 bg-[#0b1020] p-4"
                          >
                            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span
                                  className={`rounded-full border px-2.5 py-0.5 text-[10px] font-semibold uppercase ${priorityBadgeClass(
                                    draft.priority
                                  )}`}
                                >
                                  {draft.priority}
                                </span>
                                {item.status === "approved" && (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                                    <CheckCircle2 size={11} /> Saved to Tasks
                                  </span>
                                )}
                                {item.status === "dismissed" && (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-slate-500/20 px-2.5 py-0.5 text-[10px] font-semibold text-gray-400">
                                    <XCircle size={11} /> Dismissed
                                  </span>
                                )}
                                {duplicate && (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2.5 py-0.5 text-[10px] font-semibold text-amber-300">
                                    <AlertTriangle size={11} /> Duplicate task already exists
                                  </span>
                                )}
                              </div>

                              {item.status === "approved" && (
                                <Link
                                  href="/tasks"
                                  className="text-xs font-semibold text-blue-400 hover:underline"
                                >
                                  Open in Tasks →
                                </Link>
                              )}
                            </div>

                            {item.status === "pending" ? (
                              <div className="space-y-3">
                                <div className="grid gap-3 md:grid-cols-2">
                                  <label className="block text-xs text-gray-300 md:col-span-2">
                                    Task title
                                    <input
                                      type="text"
                                      value={draft.title}
                                      onChange={(e) =>
                                        updateDraft(item.id, { title: e.target.value })
                                      }
                                      className="mt-1 w-full rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-sm text-white outline-none focus:border-blue-400"
                                    />
                                  </label>

                                  <label className="block text-xs text-gray-300 md:col-span-2">
                                    Description
                                    <textarea
                                      rows={2}
                                      value={draft.description}
                                      onChange={(e) =>
                                        updateDraft(item.id, {
                                          description: e.target.value,
                                        })
                                      }
                                      className="mt-1 w-full rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-sm text-white outline-none focus:border-blue-400"
                                    />
                                  </label>

                                  <div className="block text-xs text-gray-300">
                                    <span>Assign account / Suggested owner</span>
                                    <select
                                      aria-label="Assign participant account"
                                      value={draft.assigned_to}
                                      onChange={(e) => {
                                        const nextUid = e.target.value;
                                        const chosen = assignees.find(
                                          (a) => a.user_id === nextUid
                                        );
                                        updateDraft(item.id, {
                                          assigned_to: nextUid,
                                          suggested_owner: chosen
                                            ? chosen.display_name
                                            : draft.suggested_owner,
                                        });
                                      }}
                                      className="mt-1 w-full rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-sm text-white outline-none focus:border-blue-400"
                                    >
                                      <option value="">
                                        Unassigned / Custom name
                                      </option>
                                      {assignees.map((a) => (
                                        <option key={a.user_id} value={a.user_id}>
                                          {formatAssigneeOptionLabel(a)}
                                        </option>
                                      ))}
                                    </select>
                                    <input
                                      type="text"
                                      placeholder="Display owner name (optional)"
                                      value={draft.suggested_owner}
                                      onChange={(e) =>
                                        updateDraft(item.id, {
                                          suggested_owner: e.target.value,
                                        })
                                      }
                                      className="mt-1.5 w-full rounded-lg border border-white/10 bg-[#151c30] px-3 py-1.5 text-xs text-white outline-none focus:border-blue-400"
                                    />
                                  </div>

                                  <label className="block text-xs text-gray-300">
                                    Project
                                    <select
                                      value={draft.project_id}
                                      onChange={(e) =>
                                        updateDraft(item.id, {
                                          project_id: e.target.value,
                                        })
                                      }
                                      className="mt-1 w-full rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-sm text-white outline-none focus:border-blue-400"
                                    >
                                      <option value="">No project</option>
                                      {projects.map((p) => (
                                        <option key={p.id} value={p.id}>
                                          {p.name}
                                        </option>
                                      ))}
                                    </select>
                                  </label>

                                  <label className="block text-xs text-gray-300">
                                    Priority
                                    <select
                                      value={draft.priority}
                                      onChange={(e) =>
                                        updateDraft(item.id, {
                                          priority: e.target.value as DraftActionItem["priority"],
                                        })
                                      }
                                      className="mt-1 w-full rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-sm text-white outline-none focus:border-blue-400"
                                    >
                                      <option value="low">Low</option>
                                      <option value="medium">Medium</option>
                                      <option value="high">High</option>
                                      <option value="urgent">Urgent</option>
                                    </select>
                                  </label>

                                  <label className="block text-xs text-gray-300">
                                    Due date
                                    <input
                                      type="date"
                                      value={draft.due_date}
                                      onChange={(e) =>
                                        updateDraft(item.id, {
                                          due_date: e.target.value,
                                        })
                                      }
                                      className="mt-1 w-full rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-sm text-white outline-none focus:border-blue-400"
                                    />
                                  </label>
                                </div>

                                <div className="flex flex-wrap gap-2 pt-1">
                                  <button
                                    type="button"
                                    disabled={busy || duplicate}
                                    onClick={() => void approveActionItem(item)}
                                    className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
                                  >
                                    {busy ? (
                                      <Loader2 size={13} className="animate-spin" />
                                    ) : (
                                      <CheckCircle2 size={13} />
                                    )}
                                    Approve & Save to Tasks
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void dismissActionItem(item)}
                                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-xs font-medium text-gray-300 transition hover:text-white disabled:opacity-50"
                                  >
                                    Dismiss
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div>
                                <p className="text-sm font-semibold text-white">
                                  {item.title}
                                </p>
                                {item.description && (
                                  <p className="mt-1 text-xs text-gray-400">
                                    {item.description}
                                  </p>
                                )}
                                <p className="mt-2 text-[11px] text-gray-400">
                                  Owner: {item.suggested_owner || "Unassigned"} · Due:{" "}
                                  {item.due_date || "Not set"}
                                </p>
                              </div>
                            )}
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>
              </>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}
