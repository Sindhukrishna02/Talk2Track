
"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Check, Copy, Pencil, Plus, RefreshCw, Trash2, Video } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import {
  buildMeetingInviteUrl,
  buildMeetingJoinPath,
  copyTextToClipboard,
} from "@/lib/clipboard";
import {
  fetchWithFreshAuth,
  type SupabaseAuthClientLike,
} from "@/lib/supabase/session";
import {
  buildWorkspaceWritePayload,
  type WorkspaceFieldSpec,
} from "@/lib/workspacePayload";

type Kind = "meetings" | "projects" | "tasks";
type Row = {
  id: string;
  title?: string | null;
  name?: string | null;
  description?: string | null;
  scheduled_at?: string | null;
  duration_minutes?: number | null;
  priority?: string | null;
  due_date?: string | null;
  created_at?: string | null;
  status?: string | null;
  [key: string]: string | number | boolean | null | undefined;
};

type Field = WorkspaceFieldSpec & {
  label: string;
  required?: boolean;
  options?: { label: string; value: string }[];
};

const config: Record<Kind, {
  title: string;
  subtitle: string;
  table: string;
  empty: string;
  fields: Field[];
}> = {
  meetings: {
    title: "Meetings",
    subtitle: "Schedule and manage your conversations.",
    table: "meetings",
    empty: "No meetings yet. Create your first meeting.",
    fields: [
      { name: "title", label: "Meeting title", type: "text", required: true },
      { name: "description", label: "Description", type: "textarea" },
      { name: "scheduled_at", label: "Date and time", type: "datetime-local", required: true },
      { name: "duration_minutes", label: "Duration (minutes)", type: "number", required: true },
      {
        name: "status",
        label: "Status",
        type: "select",
        options: [
          { label: "Scheduled", value: "scheduled" },
          { label: "Completed", value: "completed" },
          { label: "Cancelled", value: "cancelled" },
        ],
      },
      { name: "project_id", label: "Related project", type: "project" },
    ],
  },

  projects: {
    title: "Projects",
    subtitle: "Organize work and track project progress.",
    table: "projects",
    empty: "No projects yet. Create your first project.",
    fields: [
      { name: "name", label: "Project name", type: "text", required: true },
      { name: "description", label: "Description", type: "textarea" },
      {
        name: "status",
        label: "Status",
        type: "select",
        options: [
          { label: "Active", value: "active" },
          { label: "On hold", value: "on_hold" },
          { label: "Completed", value: "completed" },
        ],
      },
    ],
  },

  tasks: {
    title: "Tasks",
    subtitle: "Track work, priorities and deadlines.",
    table: "tasks",
    empty: "No tasks yet. Create your first task.",
    fields: [
      { name: "title", label: "Task title", type: "text", required: true },
      { name: "description", label: "Description", type: "textarea" },
      {
        name: "priority",
        label: "Priority",
        type: "select",
        options: [
          { label: "Low", value: "low" },
          { label: "Medium", value: "medium" },
          { label: "High", value: "high" },
          { label: "Urgent", value: "urgent" },
        ],
      },
      {
        name: "status",
        label: "Status",
        type: "select",
        options: [
          { label: "To do", value: "todo" },
          { label: "In progress", value: "in_progress" },
          { label: "Completed", value: "completed" },
        ],
      },
      { name: "due_date", label: "Due date", type: "date" },
      { name: "project_id", label: "Related project", type: "project" },
    ],
  },
};

const defaults: Record<Kind, Record<string, string>> = {
  meetings: {
    title: "",
    description: "",
    scheduled_at: "",
    duration_minutes: "30",
    status: "scheduled",
    project_id: "",
  },
  projects: {
    name: "",
    description: "",
    status: "active",
  },
  tasks: {
    title: "",
    description: "",
    priority: "medium",
    status: "todo",
    due_date: "",
    project_id: "",
  },
};

const localDateInput = (v: unknown) => {
  if (!v) return "";
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) return "";
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
};

const prettyDate = (v: unknown) => {
  if (!v) return "Not set";
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
};

function extractApiErrorDetail(body: unknown, fallback: string): string {
  if (typeof body !== "object" || body === null) return fallback;
  if ("detail" in body) {
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === "string" && detail.trim()) return detail;
    if (
      typeof detail === "object" &&
      detail !== null &&
      "message" in detail &&
      typeof (detail as { message: unknown }).message === "string"
    ) {
      return (detail as { message: string }).message;
    }
    if (Array.isArray(detail) && detail.length > 0) {
      const msgs = detail
        .map((item) =>
          typeof item === "object" &&
          item !== null &&
          "msg" in item &&
          typeof (item as { msg: unknown }).msg === "string"
            ? (item as { msg: string }).msg
            : ""
        )
        .filter(Boolean);
      if (msgs.length > 0) return msgs.join("; ");
    }
  }
  return fallback;
}

export default function WorkspaceManager({ kind }: { kind: Kind }) {
  const c = config[kind];
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);

  const [rows, setRows] = useState<Row[]>([]);
  const [projects, setProjects] = useState<Row[]>([]);
  const [values, setValues] = useState<Record<string, string>>({ ...defaults[kind] });

  const [editId, setEditId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  // Video meeting states
  const [videoCreateOpen, setVideoCreateOpen] = useState(false);
  const [videoCreating, setVideoCreating] = useState(false);
  const [videoTitle, setVideoTitle] = useState("");
  const [videoDescription, setVideoDescription] = useState("");
  const [waitingRoom, setWaitingRoom] = useState(true);
  const [participantChat, setParticipantChat] = useState(true);
  const [videoInvite, setVideoInvite] = useState<{
    url: string;
    roomName: string;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!copiedKey) return;
    const timer = window.setTimeout(() => {
      setCopiedKey(null);
    }, 2500);
    return () => {
      window.clearTimeout(timer);
    };
  }, [copiedKey]);

  async function handleCopyLink(url: string | null, key: string) {
    if (!url) {
      setCopiedKey(null);
      setError("Meeting invitation link is unavailable.");
      return;
    }

    const ok = await copyTextToClipboard(url);
    if (!ok) {
      setCopiedKey(null);
      setError("Unable to copy the link. Please copy it manually.");
      return;
    }

    setError("");
    setCopiedKey(key);
  }

  const fetchWorkspaceRows = useCallback(async () => {
    const { data: userData } = await supabase.auth.getUser();

    if (!userData.user) {
      router.replace("/login");
      return null;
    }

    const [{ data, error: e }, projectsRes] = await Promise.all([
      supabase
        .from(c.table)
        .select("*")
        .order("created_at", { ascending: false }),
      kind !== "projects"
        ? supabase.from("projects").select("id,name").order("name")
        : Promise.resolve({ data: null, error: null }),
    ]);

    return {
      rows: e ? [] : ((data || []) as Row[]),
      error: e ? e.message : "",
      projects:
        projectsRes && !projectsRes.error && projectsRes.data
          ? (projectsRes.data as Row[])
          : null,
    };
  }, [supabase, c.table, kind, router]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    const result = await fetchWorkspaceRows();
    if (result) {
      setError(result.error);
      setRows(result.rows);
      if (result.projects) setProjects(result.projects);
    }
    setLoading(false);
  }, [fetchWorkspaceRows]);

  useEffect(() => {
    let active = true;
    fetchWorkspaceRows()
      .then((result) => {
        if (!active || !result) return;
        setError(result.error);
        setRows(result.rows);
        if (result.projects) setProjects(result.projects);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fetchWorkspaceRows]);

  function newItem() {
    setEditId(null);
    setValues({ ...defaults[kind] });
    setError("");
    setVideoCreateOpen(false);
    setFormOpen(true);
  }

  function editItem(row: Row) {
    const v = { ...defaults[kind] };

    c.fields.forEach((f) => {
      v[f.name] = row[f.name] == null ? "" : String(row[f.name]);

      if (f.type === "datetime-local") {
        v[f.name] = localDateInput(row[f.name]);
      }
    });

    setValues(v);
    setEditId(row.id);
    setFormOpen(true);
    setError("");
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSaving(true);
    setError("");

    const { data: userData } = await supabase.auth.getUser();

    if (!userData.user) {
      router.replace("/login");
      setSaving(false);
      return;
    }

    const payload = buildWorkspaceWritePayload(userData.user.id, c.fields, values);

    const result = editId
      ? await supabase
          .from(c.table)
          .update(payload)
          .eq("id", editId)
          .eq("owner_id", userData.user.id)
      : await supabase.from(c.table).insert(payload);

    if (result.error) {
      setError(result.error.message);
    } else {
      setFormOpen(false);
      setEditId(null);
      setValues({ ...defaults[kind] });
      await refresh();
    }

    setSaving(false);
  }

  // CREATE VIDEO MEETING
  async function createVideoMeeting(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const trimmedTitle = videoTitle.trim();
    if (!trimmedTitle) {
      setError("Meeting title cannot be empty.");
      return;
    }

    setVideoCreating(true);
    setError("");
    setVideoInvite(null);

    const apiUrl = (
      process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000"
    ).replace(/\/$/, "");

    try {
      const { response } = await fetchWithFreshAuth(
        supabase as unknown as SupabaseAuthClientLike,
        `${apiUrl}/api/video-rooms`,
        (accessToken) => ({
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            title: trimmedTitle,
            description: videoDescription.trim(),
            waiting_room_enabled: waitingRoom,
            participant_chat_enabled: participantChat,
          }),
        })
      );

      if (!response) {
        router.replace("/login?next=/meetings");
        return;
      }

      if (response.status === 401) {
        router.replace("/login?next=/meetings");
        throw new Error("Your session expired. Please sign in again.");
      }

      const result = await response.json().catch(() => null);

      if (!response.ok) {
        throw new Error(
          extractApiErrorDetail(
            result,
            `Unable to create video meeting (HTTP ${response.status}).`
          )
        );
      }

      const resolvedInviteUrl = buildMeetingInviteUrl({
        inviteCode: result?.invite_code,
        inviteUrl: result?.invite_url,
      });

      if (!resolvedInviteUrl || !result?.room_name) {
        throw new Error("The server response is missing the invitation link.");
      }

      setVideoInvite({
        url: resolvedInviteUrl,
        roomName: result.room_name,
      });

      setVideoCreateOpen(false);
      setVideoTitle("");
      setVideoDescription("");

      await refresh();
    } catch (err) {
      if (err instanceof TypeError) {
        setError(
          `Cannot reach the backend server at ${apiUrl}. Make sure FastAPI is running.`
        );
      } else {
        setError(err instanceof Error ? err.message : "Something went wrong.");
      }
    } finally {
      setVideoCreating(false);
    }
  }

  async function remove(id: string) {
    if (!window.confirm("Delete this item permanently?")) return;

    const { data } = await supabase.auth.getUser();

    if (!data.user) {
      router.replace("/login");
      return;
    }

    const { error: e } = await supabase
      .from(c.table)
      .delete()
      .eq("id", id)
      .eq("owner_id", data.user.id);

    if (e) {
      setError(e.message);
    } else {
      await refresh();
    }
  }

  const title = (r: Row) => r.title || r.name || "Untitled";

  const meta = (r: Row) =>
    kind === "meetings"
      ? `${prettyDate(r.scheduled_at)} · ${r.duration_minutes || 30} min`
      : kind === "tasks"
        ? `Priority: ${r.priority || "medium"} · Due: ${r.due_date || "Not set"}`
        : `Created ${prettyDate(r.created_at)}`;

  return (
    <main className="min-h-screen bg-[#f7f8fc] px-4 py-6 text-slate-900 md:px-8">
      <div className="mx-auto max-w-5xl">
        <Link
          href="/"
          className="mb-3 inline-flex items-center gap-2 text-xs font-semibold text-indigo-600"
        >
          <ArrowLeft size={14} /> Dashboard
        </Link>

        <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-3xl font-bold">{c.title}</h1>
            <p className="mt-1 text-sm text-slate-500">{c.subtitle}</p>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => void refresh()}
              className="inline-flex items-center gap-2 rounded-xl border bg-white px-3 py-2.5 text-sm"
            >
              <RefreshCw size={15} /> Refresh
            </button>

            {kind === "meetings" && (
              <button
                onClick={() => {
                  setFormOpen(false);
                  setVideoCreateOpen(true);
                  setError("");
                }}
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white"
              >
                <Plus size={16} /> Create Video Meeting
              </button>
            )}

            <button
              onClick={newItem}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white"
            >
              <Plus size={16} /> Add{" "}
              {kind === "projects" ? "project" : kind === "tasks" ? "task" : "meeting"}
            </button>
          </div>
        </div>

        <nav className="mb-6 flex flex-wrap gap-2">
          {(["meetings", "projects", "tasks", "calendar", "reports", "live-transcription"] as const).map(
            (x) => (
              <Link
                key={x}
                href={`/${x}`}
                className={`rounded-lg px-3 py-2 text-sm capitalize ${
                  x === kind ? "bg-indigo-600 text-white" : "bg-white text-slate-600"
                }`}
              >
                {x === "reports"
                  ? "Reports & Analytics"
                  : x === "live-transcription"
                    ? "Live Transcription"
                    : x}
              </Link>
            )
          )}
        </nav>

        {error && (
          <p className="mb-4 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">
            {error}
          </p>
        )}

        {formOpen && (
          <form
            onSubmit={save}
            className="mb-6 rounded-2xl border bg-white p-5 shadow-sm"
          >
            <h2 className="mb-4 text-lg font-bold">
              {editId ? "Edit" : "Create"}{" "}
              {kind === "projects" ? "project" : kind === "tasks" ? "task" : "meeting"}
            </h2>

            <div className="grid gap-4 md:grid-cols-2">
              {c.fields.map((f) => (
                <label
                  key={f.name}
                  className={`block text-sm font-medium text-slate-700 ${
                    f.type === "textarea" ? "md:col-span-2" : ""
                  }`}
                >
                  {f.label}

                  {f.type === "textarea" ? (
                    <textarea
                      rows={3}
                      value={values[f.name] || ""}
                      onChange={(e) =>
                        setValues({ ...values, [f.name]: e.target.value })
                      }
                      className="mt-1 w-full rounded-xl border p-3"
                    />
                  ) : f.type === "select" || f.type === "project" ? (
                    <select
                      value={values[f.name] || ""}
                      onChange={(e) =>
                        setValues({ ...values, [f.name]: e.target.value })
                      }
                      className="mt-1 w-full rounded-xl border bg-white p-3"
                    >
                      {f.type === "project" ? (
                        <>
                          <option value="">No project</option>
                          {projects.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </>
                      ) : (
                        f.options?.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))
                      )}
                    </select>
                  ) : (
                    <input
                      type={f.type}
                      required={f.required}
                      min={f.type === "number" ? 1 : undefined}
                      value={values[f.name] || ""}
                      onChange={(e) =>
                        setValues({ ...values, [f.name]: e.target.value })
                      }
                      className="mt-1 w-full rounded-xl border p-3"
                    />
                  )}
               </label>
              ))}
            </div>

            <div className="mt-5 flex gap-2">
              <button
                disabled={saving}
                className="rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
              >
                {saving ? "Saving..." : editId ? "Save changes" : "Create"}
              </button>

              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="rounded-xl border px-5 py-2.5 text-sm"
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {kind === "meetings" && videoCreateOpen && (
          <form
            onSubmit={createVideoMeeting}
            className="mb-6 rounded-2xl border border-emerald-200 bg-white p-5 shadow-sm"
          >
            <h2 className="text-lg font-bold">Create a Video Meeting</h2>
            <p className="mb-4 mt-1 text-sm text-slate-500">
              Create a live meeting room and generate an invitation link.
            </p>

            <div className="grid gap-4">
              <label className="text-sm font-medium">
                Meeting title
                <input
                  required
                  maxLength={150}
                  value={videoTitle}
                  onChange={(e) => setVideoTitle(e.target.value)}
                  placeholder="Enter meeting title"
                  className="mt-1 w-full rounded-xl border p-3"
                />
              </label>

              <label className="text-sm font-medium">
                Description
                <textarea
                  rows={3}
                  maxLength={1000}
                  value={videoDescription}
                  onChange={(e) => setVideoDescription(e.target.value)}
                  placeholder="What is this meeting about?"
                  className="mt-1 w-full rounded-xl border p-3"
                />
              </label>

              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={waitingRoom}
                  onChange={(e) => setWaitingRoom(e.target.checked)}
                />
                Enable waiting room
              </label>

              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={participantChat}
                  onChange={(e) => setParticipantChat(e.target.checked)}
                />
                Enable participant chat
              </label>
            </div>

            <div className="mt-5 flex gap-2">
              <button
                type="submit"
                disabled={videoCreating}
                className="rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
              >
                {videoCreating ? "Creating video room..." : "Create Video Meeting"}
              </button>

              <button
                type="button"
                onClick={() => setVideoCreateOpen(false)}
                className="rounded-xl border px-5 py-2.5 text-sm"
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {videoInvite && (
          <div className="mb-6 rounded-2xl border border-emerald-200 bg-emerald-50 p-5">
            <h2 className="font-bold text-emerald-900">
              Video meeting created!
            </h2>

            <p className="mt-1 text-sm text-emerald-800">
              Your meeting room has been created. Share this invitation link with participants.
            </p>

            <p className="mt-3 break-all rounded-lg bg-white p-3 text-sm text-slate-700">
              {videoInvite.url}
            </p>

            <p className="mt-2 text-xs text-slate-600">
              Room: {videoInvite.roomName}
            </p>

            <div className="mt-3 flex flex-wrap gap-2">
              <Link
                href={buildMeetingJoinPath(videoInvite.url) || "/meetings"}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700"
              >
                <Video size={15} /> Join Video Room
              </Link>

              <button
                type="button"
                onClick={() => void handleCopyLink(videoInvite.url, "banner")}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-800"
              >
                {copiedKey === "banner" ? <Check size={15} /> : <Copy size={15} />}
                {copiedKey === "banner" ? "Link copied!" : "Copy Invitation Link"}
              </button>
            </div>
          </div>
        )}

        {loading ? (
          <div className="rounded-2xl bg-white p-8 text-center text-sm text-slate-500">
            Loading {c.title.toLowerCase()}...
          </div>
        ) : rows.length === 0 ? (
          <div className="rounded-2xl border border-dashed bg-white p-10 text-center">
            <p className="font-semibold">{c.empty}</p>
            <p className="mt-1 text-sm text-slate-500">
              Records are saved to your account.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {rows.map((r) => (
              <article
                key={r.id}
                className="flex flex-col gap-3 rounded-2xl border bg-white p-4 shadow-sm sm:flex-row sm:items-center"
              >
                <div className="min-w-0 flex-1">
                  <h2 className="font-semibold">{title(r)}</h2>

                  {r.description && (
                    <p className="mt-1 text-sm text-slate-500">
                      {r.description}
                    </p>
                  )}

                  <p className="mt-2 text-xs text-slate-500">{meta(r)}</p>

                  <span className="mt-2 inline-block rounded-full bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-700">
                    {String(r.status || r.priority || "active").replaceAll("_", " ")}
                  </span>
                </div>

                <div className="flex flex-wrap gap-2">
                  {kind === "meetings" &&
                    (() => {
                      const rawMeetingLink =
                        typeof r.meeting_link === "string" ? r.meeting_link : null;
                      const joinPath = buildMeetingJoinPath(rawMeetingLink);
                      const fullInviteUrl = buildMeetingInviteUrl({
                        meetingLink: rawMeetingLink,
                      });
                      if (!joinPath || !fullInviteUrl) return null;
                      return (
                        <>
                          {r.status !== "completed" && r.status !== "cancelled" && (
                            <Link
                              href={joinPath}
                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
                            >
                              <Video size={14} /> Join Video
                            </Link>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleCopyLink(fullInviteUrl, r.id)}
                            className="inline-flex items-center gap-1 rounded-lg border px-3 py-2 text-xs text-slate-700 hover:bg-slate-50"
                          >
                            {copiedKey === r.id ? (
                              <Check size={14} className="text-emerald-600" />
                            ) : (
                              <Copy size={14} />
                            )}
                            {copiedKey === r.id ? "Link copied!" : "Copy Invite"}
                          </button>
                        </>
                      );
                    })()}

                  <button
                    onClick={() => editItem(r)}
                    className="inline-flex items-center gap-1 rounded-lg border px-3 py-2 text-xs"
                  >
                    <Pencil size={14} /> Edit
                  </button>

                  <button
                    onClick={() => void remove(r.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-200 px-3 py-2 text-xs text-rose-600"
                  >
                    <Trash2 size={14} /> Delete
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
    </main>
  );
}
