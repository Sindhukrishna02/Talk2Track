"use client";

import { KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  BarChart3,
  Bot,
  BrainCircuit,
  CalendarDays,
  Check,
  Copy,
  Eraser,
  FolderKanban,
  ListTodo,
  Loader2,
  Menu,
  Mic,
  MessageSquarePlus,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  User,
  Video,
  X,
} from "lucide-react";
import MarkdownMessage from "@/components/MarkdownMessage";
import UserProfile from "@/components/UserProfile";
import {
  AiStatusResponse,
  askProjectAssistant,
  AssistantChatResponse,
  AssistantSource,
  AssistantTurn,
  getAiStatus,
} from "@/lib/api";
import {
  AssistantProjectOption,
  fetchAccessibleProjects,
  normalizeProjectOptions,
  resolveValidWorkspaceScope,
  type SupabaseProjectsClient,
} from "@/lib/assistant";
import { createClient } from "@/lib/supabase/client";

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  sources?: AssistantSource[];
  model?: string;
  contextSummary?: AssistantChatResponse["context_summary"];
};

type Conversation = {
  id: string;
  title: string;
  projectId: string;
  messages: ChatMessage[];
  updatedAt: string;
};

const SUGGESTED_QUESTIONS: { category: string; questions: string[] }[] = [
  {
    category: "Historical Meetings",
    questions: [
      "What did we discuss in our last meeting?",
      "Summarize all meetings related to this project.",
    ],
  },
  {
    category: "Decisions & Assignments",
    questions: [
      "What decisions were made?",
      "What work was assigned to each person?",
    ],
  },
  {
    category: "Deadlines & Tasks",
    questions: [
      "What are the upcoming deadlines?",
      "What remains incomplete or overdue?",
    ],
  },
  {
    category: "Topic Recall",
    questions: [
      "What did we decide about the project demo?",
      "Which AI-suggested action items are still awaiting approval?",
    ],
  },
];

function createEmptyConversation(projectId = ""): Conversation {
  return {
    id: crypto.randomUUID(),
    title: "New conversation",
    projectId,
    messages: [],
    updatedAt: new Date().toISOString(),
  };
}

function sourceBadgeLabel(type: AssistantSource["type"]): string {
  switch (type) {
    case "project":
      return "Project";
    case "task":
      return "Task";
    case "meeting":
      return "Meeting";
    case "insight":
      return "AI Insight";
    case "action_item":
      return "Action Item";
    case "transcript":
      return "Transcript";
  }
}

export default function ProjectAssistant() {
  const searchParams = useSearchParams();
  const requestedProjectId = searchParams.get("projectId") || "";
  const supabase = useMemo(() => createClient(), []);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const [userStorageKey, setUserStorageKey] = useState<string | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>(() => [
    createEmptyConversation(requestedProjectId),
  ]);
  const [activeConversationId, setActiveConversationId] = useState<string>(
    () => conversations[0].id
  );
  const [sidebarOpen, setSidebarOpen] = useState(false);

  const [projects, setProjects] = useState<AssistantProjectOption[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [projectsError, setProjectsError] = useState("");
  const [aiStatus, setAiStatus] = useState<AiStatusResponse | null>(null);
  const [backendError, setBackendError] = useState("");
  const [statusLoading, setStatusLoading] = useState(true);

  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const activeConversation = useMemo(
    () =>
      conversations.find((c) => c.id === activeConversationId) ||
      conversations[0],
    [conversations, activeConversationId]
  );

  const refreshProjectsList = useCallback(
    async (explicitUserId?: string) => {
      setProjectsLoading(true);
      setProjectsError("");
      try {
        let uid = explicitUserId;
        if (!uid) {
          const { data: userData } = await supabase.auth.getUser();
          if (!userData.user) {
            window.location.replace("/login");
            return;
          }
          uid = userData.user.id;
        }
        await supabase.auth.getSession();

        const res = await fetchAccessibleProjects(
          supabase as unknown as SupabaseProjectsClient,
          uid
        );
        if (res.error) {
          setProjectsError(res.error);
        } else {
          setProjects(res.projects);
          setConversations((prev) =>
            prev.map((conv) => ({
              ...conv,
              projectId: resolveValidWorkspaceScope(conv.projectId, res.projects),
            }))
          );
        }
      } catch (err) {
        setProjectsError(
          err instanceof Error ? err.message : "Unable to load your projects."
        );
      } finally {
        setProjectsLoading(false);
      }
    },
    [supabase]
  );

  const loadInitialState = useCallback(async () => {
    try {
      const [{ data: userData }, { data: sessionData }] = await Promise.all([
        supabase.auth.getUser(),
        supabase.auth.getSession(),
      ]);
      if (!userData.user || !sessionData.session) {
        window.location.replace("/login");
        return;
      }

      const storageKey = `t2t_assistant_convs_v1_${userData.user.id}`;
      try {
        const rawSaved = window.localStorage.getItem(storageKey);
        if (rawSaved) {
          const parsed = JSON.parse(rawSaved) as Conversation[];
          if (Array.isArray(parsed) && parsed.length > 0) {
            setConversations(parsed.slice(0, 25));
            setActiveConversationId(parsed[0].id);
          }
        }
      } catch {
        // Ignore malformed local history
      }
      setUserStorageKey(storageKey);

      const [, statusRes] = await Promise.all([
        refreshProjectsList(userData.user.id),
        getAiStatus().catch(() => null),
      ]);

      if (statusRes) {
        setAiStatus(statusRes);
        setBackendError("");
      } else {
        setAiStatus(null);
        setBackendError(
          "FastAPI backend is unreachable. Start the backend server on port 8000."
        );
      }
    } finally {
      setStatusLoading(false);
    }
  }, [refreshProjectsList, supabase]);

  useEffect(() => {
    const onFocus = () => {
      void refreshProjectsList();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshProjectsList]);

  useEffect(() => {
    if (!userStorageKey) return;
    try {
      window.localStorage.setItem(
        userStorageKey,
        JSON.stringify(conversations.slice(0, 25))
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [conversations, userStorageKey]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadInitialState();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadInitialState]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [activeConversation?.messages.length, sending]);

  function startNewConversation() {
    const next = createEmptyConversation(activeConversation?.projectId || "");
    setConversations((prev) => [next, ...prev]);
    setActiveConversationId(next.id);
    setError("");
    setSidebarOpen(false);
  }

  function clearCurrentConversation() {
    if (!activeConversation) return;
    setConversations((prev) =>
      prev.map((conv) =>
        conv.id === activeConversation.id
          ? {
              ...conv,
              title: "New conversation",
              messages: [],
              updatedAt: new Date().toISOString(),
            }
          : conv
      )
    );
    setError("");
  }

  function deleteConversation(id: string) {
    setConversations((prev) => {
      const remaining = prev.filter((c) => c.id !== id);
      if (remaining.length === 0) {
        const fresh = createEmptyConversation();
        setActiveConversationId(fresh.id);
        return [fresh];
      }
      if (activeConversationId === id) {
        setActiveConversationId(remaining[0].id);
      }
      return remaining;
    });
  }

  function updateProjectScope(projectId: string) {
    if (!activeConversation) return;
    setConversations((prev) =>
      prev.map((conv) =>
        conv.id === activeConversation.id ? { ...conv, projectId } : conv
      )
    );
  }

  async function copyMessage(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((current) => (current === id ? null : current));
      }, 2000);
    } catch {
      setError("Unable to copy message to clipboard.");
    }
  }

  async function sendQuestion(rawQuestion?: string) {
    const questionText = (rawQuestion ?? input).trim();
    if (!questionText || sending || !activeConversation) return;

    if (aiStatus && !aiStatus.configured) {
      setError(aiStatus.message);
      return;
    }

    setError("");
    if (!rawQuestion) setInput("");

    const userMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: "user",
      content: questionText,
      createdAt: new Date().toISOString(),
    };

    const convId = activeConversation.id;
    const historyTurns: AssistantTurn[] = activeConversation.messages
      .slice(-8)
      .map((m) => ({
        role: m.role,
        content: m.content,
      }));
    const scopedProjectId = activeConversation.projectId || null;

    setConversations((prev) =>
      prev.map((conv) =>
        conv.id === convId
          ? {
              ...conv,
              title:
                conv.messages.length === 0
                  ? questionText.slice(0, 44) +
                    (questionText.length > 44 ? "..." : "")
                  : conv.title,
              messages: [...conv.messages, userMsg],
              updatedAt: new Date().toISOString(),
            }
          : conv
      )
    );

    setSending(true);
    try {
      const [{ data: userData }, { data: sessionData }] = await Promise.all([
        supabase.auth.getUser(),
        supabase.auth.getSession(),
      ]);
      const accessToken = sessionData.session?.access_token;
      if (!userData.user || !accessToken) {
        window.location.replace("/login");
        return;
      }

      const result = await askProjectAssistant({
        accessToken,
        question: questionText,
        project_id: scopedProjectId,
        history: historyTurns,
      });

      if (Array.isArray(result.available_projects) && result.available_projects.length > 0) {
        const synced = normalizeProjectOptions(result.available_projects);
        setProjects((prev) => (prev.length === 0 ? synced : prev));
      }

      const assistantMsg: ChatMessage = {
        id: crypto.randomUUID(),
        role: "assistant",
        content: result.answer,
        createdAt: new Date().toISOString(),
        sources: result.sources,
        model: `${result.provider} · ${result.model}`,
        contextSummary: result.context_summary,
      };

      setConversations((prev) =>
        prev.map((conv) =>
          conv.id === convId
            ? {
                ...conv,
                messages: [...conv.messages, assistantMsg],
                updatedAt: new Date().toISOString(),
              }
            : conv
        )
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Unable to get a response from Project Intelligence Assistant."
      );
    } finally {
      setSending(false);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendQuestion();
    }
  }

  return (
    <main className="flex min-h-screen flex-col bg-[#0b1020] text-white">
      {/* Top Header */}
      <header className="sticky top-0 z-30 border-b border-white/10 bg-[#0b1020]/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 py-3.5 md:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setSidebarOpen((v) => !v)}
              className="rounded-lg border border-white/10 bg-[#151c30] p-2 text-gray-300 hover:text-white lg:hidden"
              aria-label="Toggle conversations sidebar"
            >
              {sidebarOpen ? <X size={17} /> : <Menu size={17} />}
            </button>
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-xs font-semibold text-gray-300 transition hover:border-blue-400/50 hover:text-white"
            >
              <ArrowLeft size={14} /> Dashboard
            </Link>
            <div>
              <h1 className="flex items-center gap-2 text-lg font-bold tracking-tight md:text-xl">
                <Bot size={20} className="text-blue-400" />
                Project Intelligence Assistant
              </h1>
              <p className="hidden text-xs text-gray-400 sm:block">
                Grounded Q&amp;A across your projects, meetings, tasks, and AI insights
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`hidden items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-medium sm:inline-flex ${
                statusLoading
                  ? "border-white/15 bg-[#151c30] text-gray-300"
                  : backendError || (aiStatus && !aiStatus.configured)
                  ? "border-amber-500/30 bg-amber-500/15 text-amber-300"
                  : "border-emerald-500/30 bg-emerald-500/15 text-emerald-300"
              }`}
            >
              <Sparkles size={12} />
              {statusLoading
                ? "Checking AI..."
                : backendError
                ? "Backend Offline"
                : aiStatus?.configured
                ? `${aiStatus.provider} · ${aiStatus.model}`
                : "AI Not Configured"}
            </span>

            {[
              { href: "/ai-insights", label: "AI Insights", icon: BrainCircuit },
              { href: "/live-transcription", label: "Live Transcription", icon: Mic },
              { href: "/reports", label: "Reports", icon: BarChart3 },
              { href: "/projects", label: "Projects", icon: FolderKanban },
              { href: "/meetings", label: "Meetings", icon: Video },
              { href: "/tasks", label: "Tasks", icon: ListTodo },
              { href: "/calendar", label: "Calendar", icon: CalendarDays },
            ].map((nav) => {
              const Icon = nav.icon;
              return (
                <Link
                  key={nav.href}
                  href={nav.href}
                  className="hidden items-center gap-1.5 rounded-lg border border-white/10 bg-[#151c30] px-2.5 py-2 text-xs font-medium text-gray-300 transition hover:border-white/25 hover:text-white md:inline-flex"
                >
                  <Icon size={13} /> {nav.label}
                </Link>
              );
            })}
            <UserProfile variant="avatar" />
          </div>
        </div>
      </header>

      {/* Main Layout */}
      <div className="relative mx-auto flex w-full max-w-[1600px] flex-1 overflow-hidden">
        {/* Conversations Sidebar */}
        <aside
          className={`${
            sidebarOpen ? "fixed inset-y-0 left-0 top-[65px] z-20 flex" : "hidden"
          } w-72 shrink-0 flex-col border-r border-white/10 bg-[#11182c] p-4 lg:static lg:flex`}
        >
          <button
            type="button"
            onClick={startNewConversation}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-blue-500"
          >
            <MessageSquarePlus size={16} /> New conversation
          </button>

          <div className="mt-5">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label
                htmlFor="workspace-scope-select"
                className="text-[11px] font-semibold uppercase tracking-wider text-gray-400"
              >
                Workspace Scope
              </label>
              <button
                type="button"
                onClick={() => void refreshProjectsList()}
                disabled={projectsLoading}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-gray-400 transition hover:bg-white/5 hover:text-white disabled:opacity-50"
                title="Refresh project list"
              >
                <RefreshCw
                  size={11}
                  className={projectsLoading ? "animate-spin" : ""}
                />
                {projectsLoading ? "Syncing" : "Refresh"}
              </button>
            </div>
            <select
              id="workspace-scope-select"
              value={activeConversation?.projectId || ""}
              onChange={(e) => updateProjectScope(e.target.value)}
              disabled={projectsLoading && projects.length === 0}
              className="w-full rounded-lg border border-white/10 bg-[#0b1020] px-3 py-2 text-xs text-white outline-none focus:border-blue-400 disabled:opacity-60"
            >
              <option value="">All Projects &amp; Meetings</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.status || "active"})
                </option>
              ))}
            </select>
            {projectsError ? (
              <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                <span className="truncate" title={projectsError}>
                  Could not load projects: {projectsError}
                </span>
                <button
                  type="button"
                  onClick={() => void refreshProjectsList()}
                  className="shrink-0 font-semibold text-amber-300 underline hover:text-white"
                >
                  Retry
                </button>
              </div>
            ) : projectsLoading && projects.length === 0 ? (
              <p className="mt-1.5 text-[11px] text-gray-400">
                Loading your projects...
              </p>
            ) : !projectsLoading && projects.length === 0 ? (
              <p className="mt-1.5 text-[11px] text-gray-400">
                No saved projects yet.{" "}
                <Link href="/projects" className="text-blue-400 underline hover:text-blue-300">
                  Create a project
                </Link>{" "}
                to scope queries.
              </p>
            ) : (
              <p className="mt-1.5 text-[10px] text-gray-500">
                {projects.length}{" "}
                {projects.length === 1 ? "project" : "projects"} available
              </p>
            )}
          </div>

          <div className="mt-6 flex-1 overflow-y-auto">
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-gray-400">
              Recent Conversations
            </p>
            <div className="space-y-1.5">
              {conversations.map((conv) => {
                const isActive = conv.id === activeConversation?.id;
                return (
                  <div
                    key={conv.id}
                    className={`group flex items-center gap-2 rounded-xl border px-3 py-2.5 transition ${
                      isActive
                        ? "border-blue-400/50 bg-blue-500/15 text-white"
                        : "border-white/5 bg-[#0b1020]/60 text-gray-300 hover:border-white/15 hover:text-white"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setActiveConversationId(conv.id);
                        setSidebarOpen(false);
                        setError("");
                      }}
                      className="min-w-0 flex-1 text-left"
                    >
                      <p className="truncate text-xs font-medium">{conv.title}</p>
                      <p className="mt-0.5 text-[10px] text-gray-400">
                        {conv.messages.length}{" "}
                        {conv.messages.length === 1 ? "message" : "messages"}
                      </p>
                    </button>
                    {conversations.length > 1 && (
                      <button
                        type="button"
                        onClick={() => deleteConversation(conv.id)}
                        className="rounded p-1 text-gray-500 opacity-0 transition hover:text-rose-400 group-hover:opacity-100"
                        title="Remove conversation"
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="mt-4 border-t border-white/10 pt-3">
            <button
              type="button"
              onClick={clearCurrentConversation}
              disabled={!activeConversation || activeConversation.messages.length === 0}
              className="flex w-full items-center justify-center gap-2 rounded-lg border border-white/10 bg-[#0b1020] px-3 py-2 text-xs font-medium text-gray-300 transition hover:border-white/25 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Eraser size={14} /> Clear conversation
            </button>
          </div>
        </aside>

        {/* Main Chat Area */}
        <section className="flex min-w-0 flex-1 flex-col">
          {(backendError || (aiStatus && !aiStatus.configured)) && (
            <div className="mx-4 mt-4 flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs text-amber-200 md:mx-8">
              <AlertTriangle size={16} className="mt-0.5 shrink-0 text-amber-300" />
              <p>{backendError || aiStatus?.message}</p>
            </div>
          )}

          {/* Messages Scroll Area */}
          <div className="flex-1 overflow-y-auto px-4 py-6 md:px-8">
            <div className="mx-auto max-w-4xl space-y-6">
              {!activeConversation || activeConversation.messages.length === 0 ? (
                <div className="rounded-2xl border border-white/10 bg-[#151c30] p-6 shadow-2xl md:p-8">
                  <div className="flex items-start gap-3">
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-blue-500/20 text-blue-400">
                      <Bot size={22} />
                    </div>
                    <div>
                      <h2 className="text-lg font-bold text-white">
                        Welcome to Talk2Track Project Intelligence.
                      </h2>
                      <p className="mt-2 text-sm leading-6 text-gray-300">
                        Ask me anything about your projects, meetings, tasks,
                        decisions and blockers. I will use your workspace data to
                        provide context-aware answers.
                      </p>
                    </div>
                  </div>

                  <div className="mt-7 grid gap-4 md:grid-cols-2">
                    {SUGGESTED_QUESTIONS.map((group) => (
                      <div
                        key={group.category}
                        className="rounded-xl border border-white/10 bg-[#0b1020] p-4"
                      >
                        <p className="mb-2.5 text-[11px] font-semibold uppercase tracking-wider text-blue-300">
                          {group.category}
                        </p>
                        <div className="space-y-2">
                          {group.questions.map((q) => (
                            <button
                              key={q}
                              type="button"
                              onClick={() => void sendQuestion(q)}
                              disabled={sending}
                              className="w-full rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-left text-xs text-gray-200 transition hover:border-blue-400/50 hover:bg-blue-500/10 hover:text-white disabled:opacity-50"
                            >
                              {q}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                activeConversation.messages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`flex gap-3 ${
                      msg.role === "user" ? "justify-end" : "justify-start"
                    }`}
                  >
                    {msg.role === "assistant" && (
                      <div className="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-500/20 text-blue-400">
                        <Bot size={16} />
                      </div>
                    )}

                    <div
                      className={`max-w-[85%] rounded-2xl border p-4 shadow-lg md:max-w-[78%] ${
                        msg.role === "user"
                          ? "border-blue-500/30 bg-blue-600 text-white"
                          : "border-white/10 bg-[#151c30] text-gray-100"
                      }`}
                    >
                      {msg.role === "user" ? (
                        <p className="whitespace-pre-wrap text-sm leading-6">
                          {msg.content}
                        </p>
                      ) : (
                        <>
                          <MarkdownMessage content={msg.content} />

                          {msg.sources && msg.sources.length > 0 && (
                            <div className="mt-4 border-t border-white/10 pt-3">
                              <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-gray-400">
                                Supporting Meetings, AI Insights &amp; Workspace Sources
                              </p>
                              <div className="flex flex-wrap gap-1.5">
                                {msg.sources.map((src, idx) => (
                                  <Link
                                    key={`${src.type}-${src.id || idx}`}
                                    href={src.url}
                                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#0b1020] px-2.5 py-1 text-[11px] text-gray-200 transition hover:border-blue-400/50 hover:text-white"
                                    title={src.subtitle || src.title}
                                  >
                                    <span className="font-semibold text-blue-300">
                                      {sourceBadgeLabel(src.type)}:
                                    </span>
                                    <span className="max-w-[200px] truncate">
                                      {src.title}
                                    </span>
                                    {src.subtitle && (
                                      <span className="text-gray-400">
                                        · {src.subtitle}
                                      </span>
                                    )}
                                  </Link>
                                ))}
                              </div>
                            </div>
                          )}

                          {msg.contextSummary && (
                            <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-gray-400">
                              <span>
                                Grounded in {msg.contextSummary.meetings_count}{" "}
                                {msg.contextSummary.meetings_count === 1 ? "meeting" : "meetings"}
                              </span>
                              <span>·</span>
                              <span>
                                {msg.contextSummary.transcripts_count}{" "}
                                {msg.contextSummary.transcripts_count === 1
                                  ? "transcript"
                                  : "transcripts"}
                              </span>
                              <span>·</span>
                              <span>
                                {msg.contextSummary.insights_count}{" "}
                                {msg.contextSummary.insights_count === 1
                                  ? "AI insight"
                                  : "AI insights"}
                              </span>
                              <span>·</span>
                              <span>
                                {msg.contextSummary.tasks_count}{" "}
                                {msg.contextSummary.tasks_count === 1 ? "task" : "tasks"}
                              </span>
                            </div>
                          )}

                          <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-white/5 pt-2 text-[10px] text-gray-400">
                            <span>{msg.model || "Gemini"}</span>
                            <button
                              type="button"
                              onClick={() => void copyMessage(msg.id, msg.content)}
                              className="inline-flex items-center gap-1 rounded px-2 py-1 text-gray-300 transition hover:bg-white/10 hover:text-white"
                            >
                              {copiedId === msg.id ? (
                                <>
                                  <Check size={12} className="text-emerald-400" />
                                  Copied
                                </>
                              ) : (
                                <>
                                  <Copy size={12} /> Copy
                                </>
                              )}
                            </button>
                          </div>
                        </>
                      )}
                    </div>

                    {msg.role === "user" && (
                      <div className="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-500/20 text-indigo-300">
                        <User size={16} />
                      </div>
                    )}
                  </div>
                ))
              )}

              {sending && (
                <div className="flex items-start gap-3">
                  <div className="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-500/20 text-blue-400">
                    <Bot size={16} />
                  </div>
                  <div className="flex items-center gap-2.5 rounded-2xl border border-white/10 bg-[#151c30] px-4 py-3 text-xs text-gray-300">
                    <Loader2 size={15} className="animate-spin text-blue-400" />
                    <span>Analyzing your workspace data...</span>
                  </div>
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>
          </div>

          {/* Input Area */}
          <div className="border-t border-white/10 bg-[#0b1020] px-4 py-4 md:px-8">
            <div className="mx-auto max-w-4xl space-y-2.5">
              {error && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
                  {error}
                </div>
              )}

              <div className="flex items-end gap-2.5 rounded-2xl border border-white/10 bg-[#151c30] p-2.5 shadow-xl focus-within:border-blue-400/60">
                <textarea
                  rows={2}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="Ask about your projects, tasks, overdue items, meetings, decisions, or blockers... (Enter to send, Shift+Enter for new line)"
                  className="max-h-40 min-h-[48px] flex-1 resize-y bg-transparent px-2 py-1.5 text-sm text-white placeholder:text-gray-400 outline-none"
                />
                <button
                  type="button"
                  onClick={() => void sendQuestion()}
                  disabled={
                    sending ||
                    !input.trim() ||
                    Boolean(backendError) ||
                    Boolean(aiStatus && !aiStatus.configured)
                  }
                  className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-blue-600 px-4 text-xs font-semibold text-white transition hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {sending ? (
                    <Loader2 size={15} className="animate-spin" />
                  ) : (
                    <Send size={15} />
                  )}
                  Send
                </button>
              </div>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
