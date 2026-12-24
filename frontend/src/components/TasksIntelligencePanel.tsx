"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  Calendar,
  CheckCircle2,
  Clock,
  FolderKanban,
  History,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Send,
  Trash2,
  User,
  Video,
  X,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { getValidAccessToken } from "@/lib/supabase/session";
import {
  addTaskComment,
  assignWorkspaceTask,
  formatAssigneeOptionLabel,
  getTaskDetails,
  listAccessibleTasks,
  listWorkspaceAssignees,
  notifyTaskEvent,
  TaskActivityRow,
  TaskCommentRow,
  updateAccessibleTaskStatus,
  WorkspaceAssignee,
} from "@/lib/api";

type TaskRow = {
  id: string;
  owner_id: string;
  title: string;
  description: string | null;
  priority: string | null;
  status: string | null;
  due_date: string | null;
  project_id: string | null;
  source_meeting_id?: string | null;
  assignee_name?: string | null;
  assigned_to?: string | null;
  completed_at?: string | null;
  created_at: string;
  is_assigned_to_me?: boolean;
  owner_name?: string | null;
};

type ProjectMeta = { id: string; name: string };
type MeetingMeta = { id: string; title: string };

type TaskFormValues = {
  title: string;
  description: string;
  priority: string;
  status: string;
  due_date: string;
  project_id: string;
  source_meeting_id: string;
  assigned_to: string;
  assignee_name: string;
};

const EMPTY_FORM: TaskFormValues = {
  title: "",
  description: "",
  priority: "medium",
  status: "todo",
  due_date: "",
  project_id: "",
  source_meeting_id: "",
  assigned_to: "",
  assignee_name: "",
};

function isTaskOverdue(task: TaskRow): boolean {
  if (!task.due_date || task.status === "completed") return false;
  const due = new Date(`${task.due_date.slice(0, 10)}T23:59:59`);
  return !Number.isNaN(due.getTime()) && due.getTime() < Date.now();
}

function isMissingColumnError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("column") ||
    lower.includes("schema cache") ||
    lower.includes("pgrst204")
  );
}

export default function TasksIntelligencePanel() {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [meetings, setMeetings] = useState<MeetingMeta[]>([]);
  const [assignees, setAssignees] = useState<WorkspaceAssignee[]>([]);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);

  // Filters
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [priorityFilter, setPriorityFilter] = useState("all");
  const [projectFilter, setProjectFilter] = useState("all");
  const [meetingFilter, setMeetingFilter] = useState("all");
  const [assigneeFilter, setAssigneeFilter] = useState("all");

  // Create/Edit modal
  const [formOpen, setFormOpen] = useState(false);
  const [editTask, setEditTask] = useState<TaskRow | null>(null);
  const [form, setForm] = useState<TaskFormValues>(EMPTY_FORM);

  // Drawer details
  const [selectedTask, setSelectedTask] = useState<TaskRow | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [comments, setComments] = useState<TaskCommentRow[]>([]);
  const [activity, setActivity] = useState<TaskActivityRow[]>([]);
  const [migrationNeeded, setMigrationNeeded] = useState(false);
  const [commentText, setCommentText] = useState("");
  const [postingComment, setPostingComment] = useState(false);

  const fetchAll = useCallback(async () => {
    const [{ data: userData }, token] = await Promise.all([
      supabase.auth.getUser(),
      getValidAccessToken(supabase),
    ]);
    if (!userData.user) {
      router.replace("/login?next=/tasks");
      return null;
    }

    const [tasksRes, projectsRes, meetingsRes, accessibleRes, assigneesRes] =
      await Promise.all([
        supabase.from("tasks").select("*").order("created_at", { ascending: false }),
        supabase.from("projects").select("id, name").order("name"),
        supabase.from("meetings").select("id, title").order("scheduled_at", { ascending: false }),
        token
          ? listAccessibleTasks({ accessToken: token }).catch(() => ({ tasks: [] }))
          : Promise.resolve({ tasks: [] }),
        token
          ? listWorkspaceAssignees({ accessToken: token }).catch(() => ({ assignees: [] }))
          : Promise.resolve({ assignees: [] }),
      ]);

    const mergedById = new Map<string, TaskRow>();
    for (const row of (tasksRes.data || []) as TaskRow[]) {
      mergedById.set(row.id, row);
    }
    for (const row of accessibleRes.tasks || []) {
      const existing = mergedById.get(row.id);
      mergedById.set(row.id, { ...(existing || {}), ...(row as TaskRow) });
    }
    const mergedTasks = Array.from(mergedById.values()).sort((a, b) =>
      String(b.created_at || "").localeCompare(String(a.created_at || ""))
    );

    return {
      userId: userData.user.id,
      tasks: mergedTasks,
      tasksError: tasksRes.error?.message || null,
      projects: (projectsRes.data || []) as ProjectMeta[],
      meetings: (meetingsRes.data || []) as MeetingMeta[],
      assignees: assigneesRes.assignees || [],
    };
  }, [supabase, router]);

  const reload = useCallback(async () => {
    setError(null);
    const res = await fetchAll();
    if (res) {
      setCurrentUserId(res.userId);
      setTasks(res.tasks);
      setProjects(res.projects);
      setMeetings(res.meetings);
      setAssignees(res.assignees);
      if (res.tasksError) setError(res.tasksError);
    }
    setLoading(false);
  }, [fetchAll]);

  useEffect(() => {
    let active = true;
    fetchAll()
      .then((res) => {
        if (!active || !res) return;
        setCurrentUserId(res.userId);
        setTasks(res.tasks);
        setProjects(res.projects);
        setMeetings(res.meetings);
        setAssignees(res.assignees);
        if (res.tasksError) setError(res.tasksError);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fetchAll]);

  const projectNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of projects) map[p.id] = p.name;
    return map;
  }, [projects]);

  const meetingTitles = useMemo(() => {
    const map: Record<string, string> = {};
    for (const m of meetings) map[m.id] = m.title;
    return map;
  }, [meetings]);

  const assigneeOptions = useMemo(() => {
    const set = new Set<string>();
    for (const t of tasks) {
      if (t.assignee_name?.trim()) set.add(t.assignee_name.trim());
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [tasks]);

  const summary = useMemo(() => {
    const total = tasks.length;
    const completed = tasks.filter((t) => t.status === "completed").length;
    const overdue = tasks.filter((t) => isTaskOverdue(t)).length;
    const pending = total - completed;
    return { total, completed, overdue, pending };
  }, [tasks]);

  const filteredTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tasks.filter((task) => {
      if (statusFilter === "overdue") {
        if (!isTaskOverdue(task)) return false;
      } else if (statusFilter !== "all" && task.status !== statusFilter) {
        return false;
      }

      if (priorityFilter !== "all" && task.priority !== priorityFilter) return false;
      if (projectFilter !== "all") {
        if (projectFilter === "__none__" && task.project_id) return false;
        if (projectFilter !== "__none__" && task.project_id !== projectFilter) return false;
      }
      if (meetingFilter !== "all" && task.source_meeting_id !== meetingFilter) return false;
      if (assigneeFilter !== "all") {
        if (assigneeFilter === "__unassigned__" && task.assignee_name?.trim()) return false;
        if (
          assigneeFilter !== "__unassigned__" &&
          (task.assignee_name || "").trim() !== assigneeFilter
        ) {
          return false;
        }
      }

      if (q) {
        const match =
          task.title.toLowerCase().includes(q) ||
          (task.description || "").toLowerCase().includes(q) ||
          (task.assignee_name || "").toLowerCase().includes(q);
        if (!match) return false;
      }
      return true;
    });
  }, [
    tasks,
    searchQuery,
    statusFilter,
    priorityFilter,
    projectFilter,
    meetingFilter,
    assigneeFilter,
  ]);

  async function openDetails(task: TaskRow) {
    setSelectedTask(task);
    setDetailsLoading(true);
    setComments([]);
    setActivity([]);
    try {
      const token = await getValidAccessToken(supabase);
      if (!token) return;
      const res = await getTaskDetails({
        accessToken: token,
        taskId: task.id,
      });
      setComments(res.comments || []);
      setActivity(res.activity || []);
      setMigrationNeeded(Boolean(res.migration_needed));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load task activity.");
    } finally {
      setDetailsLoading(false);
    }
  }

  function openNewModal() {
    setEditTask(null);
    setForm(EMPTY_FORM);
    setError(null);
    setFormOpen(true);
  }

  function openEditModal(task: TaskRow) {
    setEditTask(task);
    setForm({
      title: task.title || "",
      description: task.description || "",
      priority: task.priority || "medium",
      status: task.status || "todo",
      due_date: task.due_date ? task.due_date.slice(0, 10) : "",
      project_id: task.project_id || "",
      source_meeting_id: task.source_meeting_id || "",
      assigned_to: task.assigned_to || "",
      assignee_name: task.assignee_name || "",
    });
    setError(null);
    setFormOpen(true);
  }

  async function persistTaskSave(e: FormEvent) {
    e.preventDefault();
    if (!form.title.trim()) {
      setError("Task title is required.");
      return;
    }

    setSaving(true);
    setError(null);
    setNotice(null);

    try {
      const [{ data: userRes }, freshToken] = await Promise.all([
        supabase.auth.getUser(),
        getValidAccessToken(supabase),
      ]);
      const user = userRes.user;
      if (!user) {
        router.replace("/login?next=/tasks");
        return;
      }

      const completedAt =
        form.status === "completed"
          ? editTask?.completed_at || new Date().toISOString()
          : null;

      const selectedMember = form.assigned_to
        ? assignees.find((a) => a.user_id === form.assigned_to)
        : undefined;
      const resolvedAssigneeName =
        form.assignee_name.trim() || selectedMember?.display_name || null;
      const resolvedAssignedTo = form.assigned_to.trim() || null;

      const basePayload: Record<string, unknown> = {
        owner_id: user.id,
        title: form.title.trim(),
        description: form.description.trim() || null,
        priority: form.priority || "medium",
        status: form.status || "todo",
        due_date: form.due_date || null,
        project_id: form.project_id || null,
      };

      const extendedPayload: Record<string, unknown> = {
        ...basePayload,
        source_meeting_id: form.source_meeting_id || null,
        assigned_to: resolvedAssignedTo,
        assignee_name: resolvedAssigneeName,
        completed_at: completedAt,
      };

      let savedRow: TaskRow | null = null;
      if (editTask) {
        let res = await supabase
          .from("tasks")
          .update(extendedPayload)
          .eq("id", editTask.id)
          .eq("owner_id", user.id)
          .select("*")
          .single();

        if (res.error && isMissingColumnError(res.error.message)) {
          res = await supabase
            .from("tasks")
            .update(basePayload)
            .eq("id", editTask.id)
            .eq("owner_id", user.id)
            .select("*")
            .single();
        }
        if (res.error) throw new Error(res.error.message);
        savedRow = res.data as TaskRow;
        if (savedRow && freshToken) {
          await notifyTaskEvent({
            accessToken: freshToken,
            taskId: savedRow.id,
            previousTask: editTask as unknown as Record<string, unknown>,
          }).catch(() => undefined);
        }
      } else if (freshToken) {
        const apiRes = await assignWorkspaceTask({
          accessToken: freshToken,
          title: form.title.trim(),
          description: form.description.trim(),
          priority: form.priority || "medium",
          status: form.status || "todo",
          due_date: form.due_date || null,
          project_id: form.project_id || null,
          source_meeting_id: form.source_meeting_id || null,
          assigned_to: resolvedAssignedTo,
          assignee_name: resolvedAssigneeName,
        });
        savedRow = apiRes.task as TaskRow;
      } else {
        let res = await supabase
          .from("tasks")
          .insert(extendedPayload)
          .select("*")
          .single();

        if (res.error && isMissingColumnError(res.error.message)) {
          res = await supabase
            .from("tasks")
            .insert(basePayload)
            .select("*")
            .single();
        }
        if (res.error) throw new Error(res.error.message);
        savedRow = res.data as TaskRow;
      }

      setFormOpen(false);
      setEditTask(null);
      setNotice(editTask ? "Task updated." : "Task created.");
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save task.");
    } finally {
      setSaving(false);
    }
  }

  async function handleQuickStatus(task: TaskRow, nextStatus: string) {
    setError(null);
    try {
      const freshToken = await getValidAccessToken(supabase);
      let updated: TaskRow;

      if (freshToken) {
        const apiRes = await updateAccessibleTaskStatus({
          accessToken: freshToken,
          taskId: task.id,
          status: nextStatus,
        });
        updated = { ...task, ...(apiRes.task as TaskRow) };
      } else {
        const completedAt =
          nextStatus === "completed" ? new Date().toISOString() : null;

        let res = await supabase
          .from("tasks")
          .update({ status: nextStatus, completed_at: completedAt })
          .eq("id", task.id)
          .select("*")
          .single();

        if (res.error && isMissingColumnError(res.error.message)) {
          res = await supabase
            .from("tasks")
            .update({ status: nextStatus })
            .eq("id", task.id)
            .select("*")
            .single();
        }
        if (res.error) throw new Error(res.error.message);
        updated = res.data as TaskRow;
      }

      setTasks((prev) => prev.map((t) => (t.id === task.id ? updated : t)));
      if (selectedTask?.id === task.id) {
        setSelectedTask(updated);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to update task status.");
    }
  }

  async function handleDelete(task: TaskRow) {
    if (!window.confirm(`Delete task "${task.title}"?`)) return;
    setError(null);
    const { error: delErr } = await supabase.from("tasks").delete().eq("id", task.id);
    if (delErr) {
      setError(delErr.message);
      return;
    }
    setTasks((prev) => prev.filter((t) => t.id !== task.id));
    if (selectedTask?.id === task.id) setSelectedTask(null);
    setNotice(`Deleted "${task.title}".`);
  }

  async function handlePostComment(e: FormEvent) {
    e.preventDefault();
    if (!selectedTask || !commentText.trim()) return;
    setPostingComment(true);
    setError(null);
    try {
      const token = await getValidAccessToken(supabase);
      if (!token) throw new Error("Sign in required.");
      const res = await addTaskComment({
        accessToken: token,
        taskId: selectedTask.id,
        content: commentText.trim(),
      });
      setComments((prev) => [...prev, res.comment]);
      setCommentText("");
      // Refresh activity log
      const refreshed = await getTaskDetails({
        accessToken: token,
        taskId: selectedTask.id,
      });
      setActivity(refreshed.activity || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add comment.");
    } finally {
      setPostingComment(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#f7f8fc] text-slate-900">
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-6 py-4">
          <div className="flex items-center gap-3">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              <ArrowLeft className="h-4 w-4" />
              Dashboard
            </Link>
            <div>
              <h1 className="text-lg font-semibold text-slate-900">Intelligent Tasks</h1>
              <p className="text-xs text-slate-500">
                Assign responsibilities, track deadlines, review comments, and trace meeting origin
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/ai-insights"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Extract From Meeting
            </Link>
            <button
              type="button"
              onClick={reload}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>
            <button
              type="button"
              onClick={openNewModal}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              <Plus className="h-4 w-4" />
              New Task
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-5 px-6 py-6">
        <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs text-slate-500">Total Tasks</p>
            <p className="mt-1 text-2xl font-bold text-slate-900">{summary.total}</p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs text-slate-500">Pending</p>
            <p className="mt-1 text-2xl font-bold text-indigo-600">{summary.pending}</p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs text-slate-500">Overdue</p>
            <p className="mt-1 text-2xl font-bold text-rose-600">{summary.overdue}</p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs text-slate-500">Completed</p>
            <p className="mt-1 text-2xl font-bold text-emerald-600">{summary.completed}</p>
          </div>
        </section>

        {error && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}
        {notice && (
          <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
            <CheckCircle2 className="h-4 w-4" />
            {notice}
          </div>
        )}

        <section className="grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-2 lg:grid-cols-6">
          <div className="relative lg:col-span-2">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search title, description, assignee..."
              className="w-full rounded-lg border border-slate-200 py-2 pl-9 pr-3 text-xs focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
          >
            <option value="all">All Statuses</option>
            <option value="todo">To Do</option>
            <option value="in_progress">In Progress</option>
            <option value="overdue">Overdue Only</option>
            <option value="completed">Completed</option>
          </select>

          <select
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
          >
            <option value="all">All Priorities</option>
            <option value="urgent">Urgent</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>

          <select
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
          >
            <option value="all">All Projects</option>
            <option value="__none__">Unassigned Project</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          <select
            value={assigneeFilter}
            onChange={(e) => setAssigneeFilter(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
          >
            <option value="all">All Members</option>
            <option value="__unassigned__">Unassigned</option>
            {assigneeOptions.map((member) => (
              <option key={member} value={member}>
                {member}
              </option>
            ))}
          </select>

          {meetings.length > 0 && (
            <select
              value={meetingFilter}
              onChange={(e) => setMeetingFilter(e.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs lg:col-span-2"
            >
              <option value="all">All Source Meetings</option>
              {meetings.map((m) => (
                <option key={m.id} value={m.id}>
                  Meeting: {m.title}
                </option>
              ))}
            </select>
          )}
        </section>

        {loading ? (
          <div className="flex items-center justify-center rounded-xl border border-slate-200 bg-white py-16 text-sm text-slate-500">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            Loading tasks...
          </div>
        ) : filteredTasks.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-300 bg-white px-6 py-14 text-center">
            <p className="text-sm font-semibold text-slate-800">No matching tasks found</p>
            <p className="mt-1 text-xs text-slate-500">
              Create a new task or approve action items from AI Insights or Live Transcription.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {filteredTasks.map((task) => {
              const overdue = isTaskOverdue(task);
              return (
                <article
                  key={task.id}
                  className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openDetails(task)}
                        className="text-left text-sm font-semibold text-slate-900 hover:text-indigo-600"
                      >
                        {task.title}
                      </button>
                      <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium capitalize text-slate-700">
                        {task.priority || "medium"}
                      </span>
                      {(task.is_assigned_to_me ||
                        (currentUserId && task.owner_id !== currentUserId)) && (
                        <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                          Assigned to you
                          {task.owner_name ? ` by ${task.owner_name}` : ""}
                        </span>
                      )}
                      {overdue && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-700">
                          <AlertTriangle className="h-3 w-3" />
                          Overdue
                        </span>
                      )}
                    </div>

                    {task.description && (
                      <p className="line-clamp-2 text-xs text-slate-600">{task.description}</p>
                    )}

                    <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
                      <span className="inline-flex items-center gap-1">
                        <User className="h-3.5 w-3.5 text-slate-400" />
                        {task.assignee_name || "Unassigned"}
                      </span>
                      {task.due_date && (
                        <span className="inline-flex items-center gap-1">
                          <Calendar className="h-3.5 w-3.5 text-slate-400" />
                          Due {task.due_date.slice(0, 10)}
                        </span>
                      )}
                      {task.project_id && projectNames[task.project_id] && (
                        <span className="inline-flex items-center gap-1">
                          <FolderKanban className="h-3.5 w-3.5 text-slate-400" />
                          {projectNames[task.project_id]}
                        </span>
                      )}
                      {task.source_meeting_id && meetingTitles[task.source_meeting_id] && (
                        <Link
                          href="/meetings"
                          className="inline-flex items-center gap-1 text-indigo-600 hover:underline"
                        >
                          <Video className="h-3.5 w-3.5" />
                          {meetingTitles[task.source_meeting_id]}
                        </Link>
                      )}
                      {task.completed_at && (
                        <span className="inline-flex items-center gap-1 text-emerald-700">
                          <Clock className="h-3.5 w-3.5" />
                          Done {new Date(task.completed_at).toLocaleDateString()}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label={`Status for ${task.title}`}
                      value={task.status || "todo"}
                      onChange={(e) => handleQuickStatus(task, e.target.value)}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700"
                    >
                      <option value="todo">To do</option>
                      <option value="in_progress">In progress</option>
                      <option value="completed">Completed</option>
                    </select>

                    <button
                      type="button"
                      onClick={() => openDetails(task)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <MessageSquare className="h-3.5 w-3.5" />
                      Activity
                    </button>

                    {(!currentUserId || task.owner_id === currentUserId) && (
                      <>
                        <button
                          type="button"
                          onClick={() => openEditModal(task)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-50"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>

                        <button
                          type="button"
                          onClick={() => handleDelete(task)}
                          className="inline-flex items-center gap-1 rounded-lg border border-rose-200 px-2.5 py-1.5 text-xs text-rose-600 hover:bg-rose-50"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </main>

      {formOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={persistTaskSave}
            className="max-h-[90vh] w-full max-w-lg space-y-4 overflow-y-auto rounded-2xl bg-white p-6 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-slate-900">
                {editTask ? "Edit Task" : "Create Task"}
              </h2>
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600">Title *</label>
              <input
                type="text"
                required
                value={form.title}
                onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600">Description</label>
              <textarea
                rows={3}
                value={form.description}
                onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-slate-600">
                  Assign To Account
                </label>
                <select
                  value={form.assigned_to}
                  onChange={(e) => {
                    const nextUid = e.target.value;
                    const chosen = assignees.find((a) => a.user_id === nextUid);
                    setForm((f) => ({
                      ...f,
                      assigned_to: nextUid,
                      assignee_name: chosen ? chosen.display_name : f.assignee_name,
                    }));
                  }}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                >
                  <option value="">Unassigned / Custom name</option>
                  {assignees.map((a) => (
                    <option key={a.user_id} value={a.user_id}>
                      {formatAssigneeOptionLabel(a)}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={form.assignee_name}
                  onChange={(e) => setForm((f) => ({ ...f, assignee_name: e.target.value }))}
                  placeholder="Display name (e.g. Priya Nair)"
                  className="mt-1.5 w-full rounded-lg border border-slate-200 px-3 py-1.5 text-xs text-slate-700"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600">Due Date</label>
                <input
                  type="date"
                  value={form.due_date}
                  onChange={(e) => setForm((f) => ({ ...f, due_date: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-slate-600">Priority</label>
                <select
                  value={form.priority}
                  onChange={(e) => setForm((f) => ({ ...f, priority: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                >
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                  <option value="urgent">Urgent</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600">Status</label>
                <select
                  value={form.status}
                  onChange={(e) => setForm((f) => ({ ...f, status: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                >
                  <option value="todo">To do</option>
                  <option value="in_progress">In progress</option>
                  <option value="completed">Completed</option>
                </select>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-slate-600">Project</label>
                <select
                  value={form.project_id}
                  onChange={(e) => setForm((f) => ({ ...f, project_id: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                >
                  <option value="">None</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600">Source Meeting</label>
                <select
                  value={form.source_meeting_id}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, source_meeting_id: e.target.value }))
                  }
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                >
                  <option value="">None</option>
                  {meetings.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.title}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
              >
                {saving ? "Saving..." : editTask ? "Save Changes" : "Create Task"}
              </button>
            </div>
          </form>
        </div>
      )}

      {selectedTask && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/40">
          <div className="flex h-full w-full max-w-md flex-col bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900">{selectedTask.title}</h2>
                <p className="text-xs text-slate-500">
                  Created {new Date(selectedTask.created_at).toLocaleString()}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedTask(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
              {migrationNeeded && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                  Run <span className="font-mono">supabase/enterprise_platform.sql</span> to persist
                  comments and activity logs.
                </div>
              )}

              {selectedTask.description && (
                <p className="text-sm text-slate-700">{selectedTask.description}</p>
              )}

              <section className="space-y-2">
                <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
                  <MessageSquare className="h-3.5 w-3.5" />
                  Comments ({comments.length})
                </h3>
                {detailsLoading ? (
                  <p className="text-xs text-slate-400">Loading thread...</p>
                ) : comments.length === 0 ? (
                  <p className="text-xs text-slate-400">No comments yet.</p>
                ) : (
                  <div className="space-y-2">
                    {comments.map((c) => (
                      <div key={c.id} className="rounded-lg border border-slate-100 bg-slate-50 p-3">
                        <div className="flex items-center justify-between text-[11px] text-slate-500">
                          <span className="font-semibold text-slate-700">{c.author_name}</span>
                          <span>{new Date(c.created_at).toLocaleString()}</span>
                        </div>
                        <p className="mt-1 text-xs text-slate-700">{c.content}</p>
                      </div>
                    ))}
                  </div>
                )}

                <form onSubmit={handlePostComment} className="flex gap-2 pt-1">
                  <input
                    type="text"
                    value={commentText}
                    onChange={(e) => setCommentText(e.target.value)}
                    placeholder="Add a progress comment..."
                    disabled={migrationNeeded || postingComment}
                    className="flex-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={migrationNeeded || postingComment || !commentText.trim()}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                  >
                    <Send className="h-3.5 w-3.5" />
                  </button>
                </form>
              </section>

              <section className="space-y-2 border-t border-slate-100 pt-4">
                <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
                  <History className="h-3.5 w-3.5" />
                  Activity History ({activity.length})
                </h3>
                {detailsLoading ? (
                  <p className="text-xs text-slate-400">Loading history...</p>
                ) : activity.length === 0 ? (
                  <p className="text-xs text-slate-400">No recorded activity yet.</p>
                ) : (
                  <div className="space-y-2">
                    {activity.map((item) => (
                      <div key={item.id} className="border-l-2 border-indigo-200 pl-3 text-xs">
                        <p className="font-medium text-slate-800">
                          {item.actor_name}{" "}
                          <span className="font-normal text-slate-500">
                            ({item.action.replaceAll("_", " ")})
                          </span>
                        </p>
                        <p className="text-[11px] text-slate-400">
                          {new Date(item.created_at).toLocaleString()}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
