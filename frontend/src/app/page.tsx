"use client";

import UserProfile from "@/components/UserProfile";
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import {
  fetchWithFreshAuth,
  type SupabaseAuthClientLike,
} from "@/lib/supabase/session";
import {
  getNotificationsStatus,
  listNotifications,
  markAllNotificationsRead,
  NotificationRow,
} from "@/lib/api";
import {
  Activity,
  ArrowRight,
  BarChart3,
  Bell,
  Bot,
  BrainCircuit,
  CalendarDays,
  CheckCircle2,
  Clock3,
  Command,
  Film,
  FolderKanban,
  LayoutDashboard,
  Link2,
  ListTodo,
  Loader2,
  Menu,
  Mic,
  Plus,
  Search,
  Settings,
  Sparkles,
  Video,
  X,
  Zap,
} from "lucide-react";

type ModalType = "create" | "join" | null;

type DashboardMeeting = {
  id: string;
  title: string;
  project_id: string | null;
  scheduled_at: string;
  duration_minutes: number | null;
  status: string | null;
  meeting_link?: string | null;
};

type DashboardTask = {
  id: string;
  title: string;
  status: string | null;
  priority: string | null;
  due_date: string | null;
};

type DashboardProject = {
  id: string;
  name: string;
};

type DashboardInsight = {
  id: string;
  meeting_id: string;
  summary: string;
  decisions?: unknown[] | null;
  created_at: string;
  meeting_title: string;
};

type DashboardPendingAction = {
  id: string;
  insight_id: string;
  meeting_id: string;
  title: string;
  priority: string;
  due_date: string | null;
  meeting_title: string;
};

function getGreeting(hour: number) {
  if (hour < 12) return "Good morning!";
  if (hour < 18) return "Good afternoon!";
  return "Good evening!";
}

function extractInvitePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/join/")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const match = parsed.pathname.match(/\/join\/([A-Za-z0-9_-]+)/);
    if (match) return `/join/${match[1]}`;
  } catch {
    // Fall back to raw invite code.
  }
  const cleanCode = trimmed.replace(/^\/+|\/+$/g, "");
  if (/^[A-Za-z0-9_-]+$/.test(cleanCode)) {
    return `/join/${cleanCode}`;
  }
  return null;
}

export default function Home() {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [modal, setModal] = useState<ModalType>(null);
  const [meetingTitle, setMeetingTitle] = useState("");
  const [creatingRoom, setCreatingRoom] = useState(false);
  const [meetingCode, setMeetingCode] = useState("");
  const [notice, setNotice] = useState("");
  const [errorBanner, setErrorBanner] = useState("");

  const [loadingData, setLoadingData] = useState(true);
  const [loadedAtMs, setLoadedAtMs] = useState(0);
  const [meetings, setMeetings] = useState<DashboardMeeting[]>([]);
  const [tasks, setTasks] = useState<DashboardTask[]>([]);
  const [projects, setProjects] = useState<DashboardProject[]>([]);
  const [recentInsights, setRecentInsights] = useState<DashboardInsight[]>([]);
  const [pendingActions, setPendingActions] = useState<DashboardPendingAction[]>([]);

  const [unreadCount, setUnreadCount] = useState(0);
  const [bellOpen, setBellOpen] = useState(false);
  const [recentNotifications, setRecentNotifications] = useState<NotificationRow[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);

  const loadWorkspaceSnapshot = useCallback(async () => {
    const {
      data: { session },
    } = await supabase.auth.getSession();

    const [meetingsRes, projectsRes, tasksRes, insightsRes, actionsRes] =
      await Promise.all([
        supabase
          .from("meetings")
          .select("id,title,project_id,scheduled_at,duration_minutes,status,meeting_link")
          .order("scheduled_at", { ascending: true }),
        supabase.from("projects").select("id,name").order("name"),
        supabase
          .from("tasks")
          .select("id,title,status,priority,due_date")
          .order("created_at", { ascending: false }),
        supabase
          .from("meeting_insights")
          .select("id,meeting_id,summary,decisions,created_at")
          .order("created_at", { ascending: false })
          .limit(10),
        supabase
          .from("meeting_action_items")
          .select("id,insight_id,meeting_id,title,priority,due_date")
          .eq("status", "pending")
          .order("created_at", { ascending: false })
          .limit(5),
      ]);

    const loadedMeetings = (meetingsRes.data || []) as DashboardMeeting[];
    const loadedProjects = (projectsRes.data || []) as DashboardProject[];
    const loadedTasks = (tasksRes.data || []) as DashboardTask[];
    const meetingTitles = new Map(loadedMeetings.map((m) => [m.id, m.title]));

    const mappedInsights: DashboardInsight[] =
      !insightsRes.error && insightsRes.data
        ? (
            insightsRes.data as {
              id: string;
              meeting_id: string;
              summary: string;
              decisions?: unknown[] | null;
              created_at: string;
            }[]
          ).map((row) => ({
            ...row,
            meeting_title: meetingTitles.get(row.meeting_id) || "Meeting",
          }))
        : [];

    const mappedActions: DashboardPendingAction[] =
      !actionsRes.error && actionsRes.data
        ? (
            actionsRes.data as {
              id: string;
              insight_id: string;
              meeting_id: string;
              title: string;
              priority: string;
              due_date: string | null;
            }[]
          ).map((row) => ({
            ...row,
            meeting_title: meetingTitles.get(row.meeting_id) || "Meeting",
          }))
        : [];

    let nextUnread = 0;
    let nextNotifs: NotificationRow[] = [];
    if (session?.access_token) {
      const [statusRes, listRes] = await Promise.all([
        getNotificationsStatus({ accessToken: session.access_token }).catch(() => null),
        listNotifications({ accessToken: session.access_token }).catch(() => null),
      ]);
      if (statusRes) nextUnread = statusRes.unread_count || 0;
      if (listRes) nextNotifs = (listRes.notifications || []).slice(0, 6);
    }

    return {
      meetings: loadedMeetings,
      projects: loadedProjects,
      tasks: loadedTasks,
      insights: mappedInsights,
      actions: mappedActions,
      unreadCount: nextUnread,
      notifications: nextNotifs,
      loadedAtMs: Date.now(),
    };
  }, [supabase]);

  useEffect(() => {
    let active = true;
    loadWorkspaceSnapshot()
      .then((snap) => {
        if (!active) return;
        setMeetings(snap.meetings);
        setProjects(snap.projects);
        setTasks(snap.tasks);
        setRecentInsights(snap.insights);
        setPendingActions(snap.actions);
        setUnreadCount(snap.unreadCount);
        setRecentNotifications(snap.notifications);
        setLoadedAtMs(snap.loadedAtMs);
      })
      .finally(() => {
        if (active) setLoadingData(false);
      });
    return () => {
      active = false;
    };
  }, [loadWorkspaceSnapshot]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const projectNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of projects) map[p.id] = p.name;
    return map;
  }, [projects]);

  const insightMeetingIds = useMemo(
    () => new Set(recentInsights.map((i) => i.meeting_id)),
    [recentInsights]
  );

  const upcomingMeetings = useMemo(() => {
    const now = loadedAtMs;
    return meetings
      .filter((m) => {
        if (m.status === "cancelled" || m.status === "completed") return false;
        const ts = new Date(m.scheduled_at).getTime();
        return Number.isNaN(ts) || now === 0 || ts >= now - 30 * 60 * 1000;
      })
      .slice(0, 4);
  }, [meetings, loadedAtMs]);

  const pastMeetings = useMemo(() => {
    const now = loadedAtMs;
    return [...meetings]
      .filter((m) => {
        const ts = new Date(m.scheduled_at).getTime();
        return (
          m.status === "completed" ||
          (now > 0 && !Number.isNaN(ts) && ts < now - 30 * 60 * 1000)
        );
      })
      .sort(
        (a, b) =>
          new Date(b.scheduled_at).getTime() - new Date(a.scheduled_at).getTime()
      )
      .slice(0, 4);
  }, [meetings, loadedAtMs]);

  const metrics = useMemo(() => {
    const totalMeetings = meetings.length;
    const totalMinutes = meetings.reduce(
      (sum, m) => sum + (Number(m.duration_minutes) || 0),
      0
    );
    const totalHours = (totalMinutes / 60).toFixed(1);

    const totalTasks = tasks.length;
    const completedTasks = tasks.filter((t) => t.status === "completed").length;
    const pendingTasks = totalTasks - completedTasks;
    const completionPct =
      totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

    const decisionsTracked = recentInsights.reduce(
      (sum, ins) => sum + (Array.isArray(ins.decisions) ? ins.decisions.length : 0),
      0
    );

    return {
      totalMeetings,
      totalHours,
      totalTasks,
      completedTasks,
      pendingTasks,
      completionPct,
      decisionsTracked,
      activeProjects: projects.length,
    };
  }, [meetings, tasks, recentInsights, projects]);

  const searchResults = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    const results: { label: string; kind: string; href: string }[] = [];
    for (const m of meetings) {
      if (m.title.toLowerCase().includes(q)) {
        results.push({ label: m.title, kind: "Meeting", href: "/meetings" });
      }
    }
    for (const p of projects) {
      if (p.name.toLowerCase().includes(q)) {
        results.push({ label: p.name, kind: "Project", href: "/projects" });
      }
    }
    for (const t of tasks) {
      if (t.title.toLowerCase().includes(q)) {
        results.push({ label: t.title, kind: "Task", href: "/tasks" });
      }
    }
    for (const ins of recentInsights) {
      if (ins.summary.toLowerCase().includes(q)) {
        results.push({
          label: `${ins.meeting_title} insight`,
          kind: "AI Insight",
          href: `/ai-insights?insightId=${ins.id}`,
        });
      }
    }
    return results.slice(0, 7);
  }, [searchQuery, meetings, projects, tasks, recentInsights]);

  const navigation = [
    {
      section: "WORKSPACE",
      items: [
        { name: "Overview", icon: LayoutDashboard, href: "/" },
        { name: "Meetings", icon: Video, href: "/meetings" },
        { name: "Live Transcription", icon: Mic, href: "/live-transcription" },
        { name: "Calendar", icon: CalendarDays, href: "/calendar" },
        { name: "Recordings", icon: Film, href: "/recordings" },
        {
          name: "Notifications",
          icon: Bell,
          href: "/notifications",
          badge: unreadCount > 0 ? unreadCount : undefined,
        },
      ],
    },
    {
      section: "MANAGEMENT",
      items: [
        { name: "Projects", icon: FolderKanban, href: "/projects" },
        { name: "Tasks", icon: ListTodo, href: "/tasks" },
        { name: "AI Insights", icon: BrainCircuit, href: "/ai-insights" },
        { name: "Project Assistant", icon: Bot, href: "/project-assistant" },
        { name: "Reports & Analytics", icon: BarChart3, href: "/reports" },
      ],
    },
  ];

  async function handleCreateMeeting(e: FormEvent) {
    e.preventDefault();
    if (!meetingTitle.trim()) return;
    setCreatingRoom(true);
    setErrorBanner("");
    try {
      const apiUrl = (
        process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000"
      ).replace(/\/$/, "");

      const { response: res } = await fetchWithFreshAuth(
        supabase as unknown as SupabaseAuthClientLike,
        `${apiUrl}/api/video-rooms`,
        (accessToken) => ({
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            title: meetingTitle.trim(),
            description: "",
            waiting_room_enabled: true,
            participant_chat_enabled: true,
          }),
        })
      );

      if (!res) {
        router.push("/login?next=/meetings");
        return;
      }

      if (res.status === 401) {
        router.push("/login?next=/meetings");
        throw new Error("Your session expired. Please sign in again.");
      }

      const body = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(body?.detail || "Unable to create video room.");
      }

      setMeetingTitle("");
      setModal(null);
      if (body?.invite_code) {
        router.push(`/join/${body.invite_code}`);
      } else {
        setNotice("Video meeting room created.");
        router.push("/meetings");
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : "Failed to create meeting.");
    } finally {
      setCreatingRoom(false);
    }
  }

  function handleJoinMeeting(e: FormEvent) {
    e.preventDefault();
    const path = extractInvitePath(meetingCode);
    if (!path) {
      setErrorBanner("Enter a valid invitation code or /join/ link.");
      return;
    }
    setMeetingCode("");
    setModal(null);
    router.push(path);
  }

  async function handleMarkAllReadInline() {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session?.access_token) return;
    await markAllNotificationsRead({ accessToken: session.access_token }).catch(
      () => undefined
    );
    setUnreadCount(0);
    setRecentNotifications((prev) => prev.map((n) => ({ ...n, is_read: true })));
  }

  const nowDate = new Date();
  const formattedDateHeading = nowDate
    .toLocaleDateString("en-US", {
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric",
    })
    .toUpperCase();

  return (
    <main className="min-h-screen bg-[#f7f8fc] text-slate-900">
      <div className="flex min-h-screen">
        {/* Desktop Sidebar */}
        <aside className="hidden w-[250px] shrink-0 flex-col bg-[#111827] text-slate-300 lg:flex">
          <div className="flex items-center gap-3 border-b border-white/10 px-5 py-6">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-500 text-white shadow-lg shadow-indigo-500/30">
              <Activity size={21} />
            </div>
            <div>
              <h1 className="text-[17px] font-bold tracking-tight text-white">Talk2Track</h1>
              <p className="text-[10px] text-slate-400">Meeting Intelligence</p>
            </div>
          </div>

          <nav className="flex-1 space-y-6 overflow-y-auto px-3 py-5">
            {navigation.map((group) => (
              <div key={group.section}>
                <p className="mb-2 px-3 text-[10px] font-semibold tracking-wider text-slate-500">
                  {group.section}
                </p>
                <div className="space-y-1">
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    const active = item.href === "/";
                    return (
                      <Link
                        key={item.name}
                        href={item.href}
                        className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-[13px] font-medium transition ${
                          active
                            ? "bg-indigo-600/20 text-white shadow-[inset_3px_0_0_0_#6366f1]"
                            : "text-slate-400 hover:bg-white/5 hover:text-white"
                        }`}
                      >
                        <Icon
                          size={17}
                          className={active ? "text-indigo-400" : "text-slate-400"}
                        />
                        <span className="flex-1 text-left">{item.name}</span>
                        {"badge" in item && typeof item.badge === "number" && (
                          <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
                            {item.badge}
                          </span>
                        )}
                      </Link>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>

          <div className="space-y-2 border-t border-white/10 p-3">
            <Link
              href="/settings"
              className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-[13px] text-slate-400 hover:bg-white/5 hover:text-white"
            >
              <Settings size={17} /> Settings
            </Link>
            <UserProfile variant="sidebar" />
          </div>
        </aside>

        {/* Mobile Drawer */}
        {mobileMenuOpen && (
          <div className="fixed inset-0 z-50 flex lg:hidden">
            <div
              className="fixed inset-0 bg-slate-950/60"
              onClick={() => setMobileMenuOpen(false)}
            />
            <aside className="relative z-10 flex w-64 flex-col bg-[#111827] text-slate-300">
              <div className="flex items-center justify-between border-b border-white/10 px-5 py-5">
                <span className="text-base font-bold text-white">Talk2Track</span>
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  className="text-slate-400 hover:text-white"
                >
                  <X size={18} />
                </button>
              </div>
              <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-4">
                {navigation.map((group) => (
                  <div key={group.section}>
                    <p className="mb-2 px-3 text-[10px] font-semibold tracking-wider text-slate-500">
                      {group.section}
                    </p>
                    <div className="space-y-1">
                      {group.items.map((item) => {
                        const Icon = item.icon;
                        return (
                          <Link
                            key={item.name}
                            href={item.href}
                            onClick={() => setMobileMenuOpen(false)}
                            className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm text-slate-300 hover:bg-white/10 hover:text-white"
                          >
                            <Icon size={16} />
                            <span className="flex-1">{item.name}</span>
                            {"badge" in item && typeof item.badge === "number" && (
                              <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
                                {item.badge}
                              </span>
                            )}
                          </Link>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </nav>
              <div className="border-t border-white/10 p-3">
                <Link
                  href="/settings"
                  onClick={() => setMobileMenuOpen(false)}
                  className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm text-slate-300 hover:bg-white/10"
                >
                  <Settings size={16} /> Settings
                </Link>
              </div>
            </aside>
          </div>
        )}

        {/* Main workspace */}
        <section className="min-w-0 flex-1">
          {/* Topbar */}
          <header className="sticky top-0 z-20 flex h-[78px] items-center justify-between border-b border-slate-200 bg-white/95 px-5 backdrop-blur md:px-8">
            <div className="flex items-center gap-3">
              <button
                type="button"
                aria-label="Open navigation"
                onClick={() => setMobileMenuOpen(true)}
                className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 text-slate-700 lg:hidden"
              >
                <Menu size={18} />
              </button>
              <div>
                <p className="text-sm font-semibold text-slate-800">Overview</p>
                <p className="hidden text-[11px] text-slate-400 sm:block">
                  Your workspace / Live Overview
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <div className="relative hidden md:block">
                <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                  <Search size={15} className="text-slate-400" />
                  <input
                    ref={searchInputRef}
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onFocus={() => setSearchFocused(true)}
                    onBlur={() => setTimeout(() => setSearchFocused(false), 180)}
                    placeholder="Search meetings, tasks..."
                    className="w-44 bg-transparent text-xs outline-none placeholder:text-slate-400"
                  />
                  <kbd className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[9px] text-slate-400">
                    ⌘K
                  </kbd>
                </div>

                {searchFocused && searchQuery.trim() && (
                  <div className="absolute right-0 mt-2 w-80 rounded-xl border border-slate-200 bg-white p-2 shadow-xl">
                    {searchResults.length === 0 ? (
                      <p className="px-3 py-4 text-center text-xs text-slate-400">
                        No matches for &ldquo;{searchQuery}&rdquo;
                      </p>
                    ) : (
                      searchResults.map((res, idx) => (
                        <Link
                          key={`${res.href}-${idx}`}
                          href={res.href}
                          className="flex items-center justify-between rounded-lg px-3 py-2 text-xs hover:bg-slate-50"
                        >
                          <span className="truncate font-medium text-slate-800">
                            {res.label}
                          </span>
                          <span className="ml-2 shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                            {res.kind}
                          </span>
                        </Link>
                      ))
                    )}
                  </div>
                )}
              </div>

              <div className="relative">
                <button
                  type="button"
                  aria-label="Notifications"
                  onClick={() => setBellOpen((open) => !open)}
                  className="relative rounded-lg border border-slate-200 p-2.5 text-slate-500 hover:bg-slate-50"
                >
                  <Bell size={18} />
                  {unreadCount > 0 && (
                    <span className="absolute right-1.5 top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-rose-500 px-1 text-[9px] font-bold text-white">
                      {unreadCount > 9 ? "9+" : unreadCount}
                    </span>
                  )}
                </button>

                {bellOpen && (
                  <div className="absolute right-0 mt-2 w-80 rounded-2xl border border-slate-200 bg-white p-3 shadow-2xl">
                    <div className="mb-2 flex items-center justify-between px-1">
                      <span className="text-xs font-semibold text-slate-800">
                        Notifications ({unreadCount} unread)
                      </span>
                      {unreadCount > 0 && (
                        <button
                          type="button"
                          onClick={handleMarkAllReadInline}
                          className="text-[11px] font-medium text-indigo-600 hover:underline"
                        >
                          Mark all read
                        </button>
                      )}
                    </div>
                    {recentNotifications.length === 0 ? (
                      <p className="py-6 text-center text-xs text-slate-400">
                        No notifications yet.
                      </p>
                    ) : (
                      <div className="max-h-64 space-y-1.5 overflow-y-auto">
                        {recentNotifications.map((item) => (
                          <Link
                            key={item.id}
                            href="/notifications"
                            onClick={() => setBellOpen(false)}
                            className={`block rounded-lg p-2.5 text-xs ${
                              item.is_read ? "hover:bg-slate-50" : "bg-indigo-50/50"
                            }`}
                          >
                            <p className="font-semibold text-slate-800">{item.title}</p>
                            <p className="mt-0.5 line-clamp-2 text-[11px] text-slate-500">
                              {item.message}
                            </p>
                          </Link>
                        ))}
                      </div>
                    )}
                    <Link
                      href="/notifications"
                      onClick={() => setBellOpen(false)}
                      className="mt-2 block rounded-lg bg-slate-100 py-2 text-center text-xs font-semibold text-slate-700 hover:bg-slate-200"
                    >
                      Open Notification Center
                    </Link>
                  </div>
                )}
              </div>

              <UserProfile variant="avatar" />
            </div>
          </header>

          <div className="mx-auto max-w-[1450px] space-y-7 p-5 md:p-8">
            {errorBanner && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                {errorBanner}
              </div>
            )}

            {/* Welcome */}
            <div className="flex flex-col justify-between gap-5 sm:flex-row sm:items-center">
              <div>
                <p className="mb-1 text-xs font-medium text-slate-400">
                  {formattedDateHeading}
                </p>
                <h2 className="text-2xl font-bold tracking-tight text-slate-900 md:text-[28px]">
                  {getGreeting(nowDate.getHours())}
                </h2>
                <p className="mt-1 text-sm text-slate-500">
                  Turn your conversations into meaningful progress.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setModal("join")}
                  className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50"
                >
                  <Link2 size={16} /> Join Meeting
                </button>
                <button
                  type="button"
                  onClick={() => setModal("create")}
                  className="flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-lg shadow-indigo-200 transition hover:bg-indigo-700"
                >
                  <Plus size={17} /> Create Video Meeting
                </button>
              </div>
            </div>

            {/* AI banner */}
            <div className="relative overflow-hidden rounded-2xl bg-gradient-to-r from-[#24245a] via-[#38378b] to-[#5551c7] p-5 text-white shadow-lg shadow-indigo-100 md:p-7">
              <div className="absolute -right-8 -top-16 h-64 w-64 rounded-full border-[35px] border-white/5" />
              <div className="absolute right-32 top-12 h-28 w-28 rounded-full bg-indigo-300/10 blur-2xl" />
              <div className="relative flex flex-col justify-between gap-5 md:flex-row md:items-center">
                <div className="max-w-xl">
                  <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-indigo-200">
                    <Sparkles size={15} /> YOUR AI MEETING ASSISTANT
                  </div>
                  <h3 className="text-xl font-bold md:text-2xl">
                    Every conversation has a next step.
                  </h3>
                  <p className="mt-2 text-sm leading-6 text-indigo-100">
                    Talk2Track records meetings with consent, transcribes audio, extracts
                    decisions and assigns tracked action items.
                  </p>
                  <div className="mt-4 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => router.push("/ai-insights")}
                      className="flex items-center gap-2 rounded-lg bg-white px-4 py-2.5 text-xs font-bold text-indigo-700 transition hover:bg-indigo-50"
                    >
                      Explore AI Intelligence <ArrowRight size={15} />
                    </button>
                    <button
                      type="button"
                      onClick={() => router.push("/live-transcription")}
                      className="flex items-center gap-2 rounded-lg border border-white/25 bg-white/10 px-4 py-2.5 text-xs font-bold text-white transition hover:bg-white/20"
                    >
                      <Mic size={15} /> Live Transcription
                    </button>
                  </div>
                </div>
                <div className="hidden h-28 w-28 shrink-0 items-center justify-center rounded-3xl border border-white/20 bg-white/10 md:flex">
                  <BrainCircuit size={65} strokeWidth={1.2} className="text-indigo-100" />
                </div>
              </div>
            </div>

            {/* Live KPIs */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
              {[
                {
                  label: "Total Meetings",
                  value: loadingData ? "..." : String(metrics.totalMeetings),
                  sub: `${upcomingMeetings.length} upcoming`,
                  icon: Video,
                  iconBg: "bg-indigo-50 text-indigo-600",
                },
                {
                  label: "Scheduled Hours",
                  value: loadingData ? "..." : `${metrics.totalHours}h`,
                  sub: `${metrics.activeProjects} active projects`,
                  icon: Clock3,
                  iconBg: "bg-sky-50 text-sky-600",
                },
                {
                  label: "Tracked Tasks",
                  value: loadingData ? "..." : String(metrics.totalTasks),
                  sub: `${metrics.pendingTasks} pending`,
                  icon: ListTodo,
                  iconBg: "bg-amber-50 text-amber-600",
                },
                {
                  label: "Decisions Tracked",
                  value: loadingData ? "..." : String(metrics.decisionsTracked),
                  sub: `${recentInsights.length} AI analyses`,
                  icon: CheckCircle2,
                  iconBg: "bg-emerald-50 text-emerald-600",
                },
              ].map((stat) => {
                const Icon = stat.icon;
                return (
                  <div
                    key={stat.label}
                    className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm transition hover:-translate-y-0.5 hover:shadow-md"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-slate-500">
                        {stat.label}
                      </span>
                      <div
                        className={`flex h-9 w-9 items-center justify-center rounded-xl ${stat.iconBg}`}
                      >
                        <Icon size={18} />
                      </div>
                    </div>
                    <div className="mt-4 flex items-end justify-between">
                      <span className="text-[27px] font-bold tracking-tight">
                        {stat.value}
                      </span>
                      <span className="mb-1 text-[11px] font-semibold text-slate-500">
                        {stat.sub}
                      </span>
                    </div>
                    <p className="mt-1 text-[10px] text-slate-400">
                      Live Supabase workspace metrics
                    </p>
                  </div>
                );
              })}
            </div>

            {/* Meetings and AI panel */}
            <div className="grid grid-cols-1 gap-6 xl:grid-cols-[1.55fr_1fr]">
              <div className="space-y-6">
                {/* Upcoming meetings */}
                <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm md:p-6">
                  <div className="mb-5 flex items-center justify-between">
                    <div>
                      <h3 className="text-base font-bold">Upcoming Meetings</h3>
                      <p className="mt-1 text-xs text-slate-400">
                        Scheduled sessions from your workspace
                      </p>
                    </div>
                    <Link
                      href="/meetings"
                      className="text-xs font-semibold text-indigo-600 hover:underline"
                    >
                      Manage meetings
                    </Link>
                  </div>

                  {loadingData ? (
                    <div className="flex items-center justify-center py-8 text-xs text-slate-400">
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading meetings...
                    </div>
                  ) : upcomingMeetings.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
                      No upcoming meetings scheduled. Click{" "}
                      <strong>Create Video Meeting</strong> above to start one.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {upcomingMeetings.map((m) => (
                        <div
                          key={m.id}
                          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-100 p-3.5 transition hover:border-slate-200 hover:bg-slate-50/70"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-slate-900">
                              {m.title}
                            </p>
                            <p className="mt-0.5 text-xs text-slate-500">
                              {new Date(m.scheduled_at).toLocaleString()} ·{" "}
                              {m.duration_minutes || 30} min
                              {m.project_id && projectNames[m.project_id]
                                ? ` · ${projectNames[m.project_id]}`
                                : ""}
                            </p>
                          </div>
                          <div className="flex items-center gap-2">
                            {m.meeting_link && m.meeting_link.startsWith("/join/") ? (
                              <Link
                                href={m.meeting_link}
                                className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                              >
                                Join Video
                              </Link>
                            ) : (
                              <Link
                                href="/meetings"
                                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                              >
                                Open
                              </Link>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Recent meetings */}
                <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm md:p-6">
                  <div className="mb-5 flex items-center justify-between">
                    <div>
                      <h3 className="text-base font-bold">Recent Meetings</h3>
                      <p className="mt-1 text-xs text-slate-400">
                        Transcripts and AI processing status
                      </p>
                    </div>
                    <Link
                      href="/recordings"
                      className="text-xs font-semibold text-indigo-600 hover:underline"
                    >
                      All recordings
                    </Link>
                  </div>

                  {loadingData ? (
                    <div className="py-6 text-center text-xs text-slate-400">
                      Loading recent history...
                    </div>
                  ) : pastMeetings.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
                      No completed or past meetings yet.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {pastMeetings.map((m) => {
                        const hasInsight = insightMeetingIds.has(m.id);
                        return (
                          <div
                            key={m.id}
                            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-100 p-3.5"
                          >
                            <div>
                              <p className="text-sm font-semibold text-slate-900">
                                {m.title}
                              </p>
                              <p className="mt-0.5 text-xs text-slate-500">
                                {new Date(m.scheduled_at).toLocaleString()} ·{" "}
                                {m.duration_minutes || 30} min
                              </p>
                            </div>
                            <Link
                              href={
                                hasInsight
                                  ? "/ai-insights"
                                  : `/live-transcription?meetingId=${encodeURIComponent(m.id)}`
                              }
                              className={`rounded-full px-3 py-1 text-[11px] font-semibold ${
                                hasInsight
                                  ? "bg-emerald-50 text-emerald-700"
                                  : "bg-slate-100 text-slate-600 hover:bg-indigo-50 hover:text-indigo-700"
                              }`}
                            >
                              {hasInsight ? "AI Summary Ready" : "Add Transcript"}
                            </Link>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              <div className="space-y-6">
                {/* AI Insights */}
                <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm md:p-6">
                  <div className="mb-4 flex items-center justify-between">
                    <div>
                      <h3 className="text-base font-bold">Recent AI Insights</h3>
                      <p className="mt-1 text-xs text-slate-400">
                        Live summaries &amp; pending approvals
                      </p>
                    </div>
                    <BrainCircuit size={18} className="text-indigo-600" />
                  </div>

                  <div className="space-y-3">
                    {loadingData ? (
                      <div className="rounded-xl bg-slate-50 p-4 text-xs text-slate-400">
                        Loading saved insights...
                      </div>
                    ) : recentInsights.length === 0 && pendingActions.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-slate-200 p-4 text-xs text-slate-500">
                        No meeting insights analyzed yet. Visit{" "}
                        <Link
                          href="/ai-insights"
                          className="font-semibold text-indigo-600 hover:underline"
                        >
                          AI Insights
                        </Link>{" "}
                        to analyze a transcript.
                      </div>
                    ) : (
                      <>
                        {recentInsights.slice(0, 3).map((insight) => (
                          <Link
                            key={insight.id}
                            href={`/ai-insights?insightId=${insight.id}`}
                            className="block rounded-xl border border-slate-100 p-3.5 transition hover:border-indigo-200 hover:bg-indigo-50/40"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-bold text-slate-900">
                                {insight.meeting_title}
                              </span>
                              <span className="text-[10px] text-slate-400">
                                {new Date(insight.created_at).toLocaleDateString()}
                              </span>
                            </div>
                            <p className="mt-1 line-clamp-2 text-xs leading-5 text-slate-600">
                              {insight.summary}
                            </p>
                          </Link>
                        ))}
                        {pendingActions.length > 0 && (
                          <div className="rounded-xl border border-amber-100 bg-amber-50/70 p-3.5">
                            <p className="text-[11px] font-bold text-amber-800">
                              Pending Action Approvals ({pendingActions.length})
                            </p>
                            <ul className="mt-2 space-y-1.5">
                              {pendingActions.map((action) => (
                                <li
                                  key={action.id}
                                  className="flex items-center justify-between gap-2 text-xs text-slate-700"
                                >
                                  <Link
                                    href={`/ai-insights?insightId=${action.insight_id}`}
                                    className="truncate font-medium hover:text-indigo-700"
                                  >
                                    • {action.title}
                                  </Link>
                                  <span className="shrink-0 text-[10px] text-slate-500">
                                    {action.meeting_title}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => router.push("/ai-insights")}
                    className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-slate-900 py-3 text-xs font-semibold text-white hover:bg-slate-800"
                  >
                    Explore AI insights <ArrowRight size={14} />
                  </button>
                </div>

                {/* Live Task Progress */}
                <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm md:p-6">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-base font-bold">Task Progress</h3>
                      <p className="mt-1 text-xs text-slate-400">
                        Workspace completion rate
                      </p>
                    </div>
                    <span className="rounded-full bg-amber-50 px-2.5 py-1 text-[10px] font-bold text-amber-700">
                      {metrics.pendingTasks} pending
                    </span>
                  </div>
                  <div className="mt-5 flex items-end justify-between">
                    <div>
                      <p className="text-3xl font-bold">{metrics.completionPct}%</p>
                      <p className="mt-1 text-[10px] text-slate-400">
                        Overall completion
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-xs font-bold text-emerald-600">
                        {metrics.completedTasks} completed
                      </p>
                      <p className="mt-1 text-[10px] text-slate-400">
                        of {metrics.totalTasks} tasks
                      </p>
                    </div>
                  </div>
                  <div className="mt-4 h-2 overflow-hidden rounded-full bg-slate-100">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-violet-500 transition-all"
                      style={{ width: `${metrics.completionPct}%` }}
                    />
                  </div>
                  <Link
                    href="/tasks"
                    className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl border border-slate-200 py-2.5 text-xs font-semibold text-slate-600 hover:bg-slate-50"
                  >
                    View all tasks <ArrowRight size={14} />
                  </Link>
                </div>

                <div className="rounded-2xl border border-indigo-100 bg-indigo-50/70 p-5">
                  <div className="flex items-center gap-2 text-indigo-700">
                    <Zap size={16} />
                    <span className="text-xs font-bold">Meeting Memory</span>
                  </div>
                  <p className="mt-2 text-xs leading-5 text-indigo-900/70">
                    Ask what your team decided, which tasks are overdue, or revisit prior
                    commitments using{" "}
                    <Link
                      href="/project-assistant"
                      className="font-semibold text-indigo-700 underline"
                    >
                      Project Assistant
                    </Link>
                    .
                  </p>
                </div>
              </div>
            </div>

            <footer className="flex flex-col items-center justify-between gap-2 border-t border-slate-200 pt-5 text-[10px] text-slate-400 sm:flex-row">
              <p>© 2026 Talk2Track. From Meeting Conversations to Project Intelligence.</p>
              <p className="flex items-center gap-1">
                <Command size={11} /> Built for teams that move work forward.
              </p>
            </footer>
          </div>
        </section>
      </div>

      {/* Notice toast */}
      {notice && (
        <div className="fixed bottom-5 right-5 z-50 flex max-w-sm items-start gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xl">
          <CheckCircle2 size={19} className="mt-0.5 shrink-0 text-emerald-500" />
          <p className="flex-1 text-xs leading-5 text-slate-700">{notice}</p>
          <button
            type="button"
            onClick={() => setNotice("")}
            className="text-slate-400 hover:text-slate-700"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {/* Create / Join modal */}
      {modal && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl">
            <div className="mb-5 flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold">
                  {modal === "create" ? "Create a video meeting" : "Join a video meeting"}
                </h3>
                <p className="mt-1 text-xs text-slate-400">
                  {modal === "create"
                    ? "Creates a LiveKit room and redirects you as the host."
                    : "Enter the invitation code or full /join/ link."}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModal(null)}
                className="rounded-lg p-2 text-slate-400 hover:bg-slate-100"
              >
                <X size={18} />
              </button>
            </div>
            {modal === "create" ? (
              <form onSubmit={handleCreateMeeting} className="space-y-4">
                <label className="block text-xs font-semibold text-slate-700">
                  Meeting title
                  <input
                    autoFocus
                    value={meetingTitle}
                    onChange={(e) => setMeetingTitle(e.target.value)}
                    placeholder="e.g. Weekly project review"
                    className="mt-2 w-full rounded-xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100"
                    required
                  />
                </label>
                <button
                  type="submit"
                  disabled={creatingRoom}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 py-3 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
                >
                  {creatingRoom ? (
                    <Loader2 size={17} className="animate-spin" />
                  ) : (
                    <Video size={17} />
                  )}
                  {creatingRoom ? "Creating room..." : "Launch Video Room"}
                </button>
              </form>
            ) : (
              <form onSubmit={handleJoinMeeting} className="space-y-4">
                <label className="block text-xs font-semibold text-slate-700">
                  Invitation code or URL
                  <input
                    autoFocus
                    value={meetingCode}
                    onChange={(e) => setMeetingCode(e.target.value)}
                    placeholder="Paste invite code or https://.../join/..."
                    className="mt-2 w-full rounded-xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100"
                    required
                  />
                </label>
                <button
                  type="submit"
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 py-3 text-sm font-semibold text-white hover:bg-indigo-700"
                >
                  <ArrowRight size={17} /> Join meeting
                </button>
              </form>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
