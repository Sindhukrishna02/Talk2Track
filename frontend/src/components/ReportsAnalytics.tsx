"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  ArrowRight,
  BarChart3,
  Bot,
  BrainCircuit,
  CalendarDays,
  CheckCircle2,
  Clock3,
  Download,
  FileSpreadsheet,
  Filter,
  FolderCheck,
  FolderKanban,
  Gauge,
  LayoutDashboard,
  ListChecks,
  ListTodo,
  Loader2,
  Menu,
  Mic,
  Printer,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  TrendingUp,
  Users,
  Video,
  X,
} from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import UserProfile from "@/components/UserProfile";
import {
  AiStatusResponse,
  ExecutiveReportResponse,
  generateExecutiveReport,
  getAiStatus,
} from "@/lib/api";
import {
  ActionItemRow,
  buildAnalyticsCsv,
  computeWorkspaceAnalytics,
  DateRangePreset,
  formatHealthLabel,
  HEALTH_SCORING_RULES,
  HealthTier,
  InsightRow,
  MeetingRow,
  ProjectRow,
  TaskRow,
  TranscriptRow,
} from "@/lib/reports";
import { createClient } from "@/lib/supabase/client";

type PostgrestErrorLike =
  | { code?: string | null; message?: string | null }
  | null
  | undefined;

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

function healthBadgeClasses(tier: HealthTier): string {
  switch (tier) {
    case "Healthy":
      return "border-emerald-200 bg-emerald-50 text-emerald-700";
    case "At Risk":
      return "border-amber-200 bg-amber-50 text-amber-700";
    case "Critical":
      return "border-rose-200 bg-rose-50 text-rose-700";
    default:
      return "border-slate-200 bg-slate-100 text-slate-600";
  }
}

function priorityBadgeClasses(priority: string): string {
  switch (priority.toLowerCase()) {
    case "urgent":
      return "bg-rose-100 text-rose-700";
    case "high":
      return "bg-orange-100 text-orange-700";
    case "medium":
      return "bg-indigo-100 text-indigo-700";
    default:
      return "bg-slate-100 text-slate-600";
  }
}

function statusBadgeClasses(status: string): string {
  switch (status) {
    case "completed":
      return "bg-emerald-50 text-emerald-700";
    case "active":
    case "in_progress":
      return "bg-indigo-50 text-indigo-700";
    case "on_hold":
      return "bg-amber-50 text-amber-700";
    default:
      return "bg-slate-100 text-slate-600";
  }
}

const SIDEBAR_GROUPS = [
  {
    section: "WORKSPACE",
    items: [
      { name: "Overview", href: "/", icon: LayoutDashboard },
      { name: "Meetings", href: "/meetings", icon: Video },
      { name: "Live Transcription", href: "/live-transcription", icon: Mic },
      { name: "Calendar", href: "/calendar", icon: CalendarDays },
    ],
  },
  {
    section: "MANAGEMENT",
    items: [
      { name: "Projects", href: "/projects", icon: FolderKanban },
      { name: "Tasks", href: "/tasks", icon: ListTodo },
      { name: "AI Insights", href: "/ai-insights", icon: BrainCircuit },
      { name: "Project Assistant", href: "/project-assistant", icon: Bot },
      { name: "Reports & Analytics", href: "/reports", icon: BarChart3 },
    ],
  },
];

export default function ReportsAnalytics() {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);

  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );
  const [sidebarOpen, setSidebarOpen] = useState(false);

  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [meetings, setMeetings] = useState<MeetingRow[]>([]);
  const [insights, setInsights] = useState<InsightRow[]>([]);
  const [actionItems, setActionItems] = useState<ActionItemRow[]>([]);
  const [transcripts, setTranscripts] = useState<TranscriptRow[]>([]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [aiTablesAvailable, setAiTablesAvailable] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [dateRange, setDateRange] = useState<DateRangePreset>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [currentUserInfo, setCurrentUserInfo] = useState<{
    id: string;
    label: string;
  } | null>(null);

  const [aiStatus, setAiStatus] = useState<AiStatusResponse | null>(null);
  const [aiReport, setAiReport] = useState<ExecutiveReportResponse | null>(null);
  const [aiReportLoading, setAiReportLoading] = useState(false);
  const [aiReportError, setAiReportError] = useState("");

  const fetchAnalyticsData = useCallback(async () => {
    const { data: userData, error: authErr } = await supabase.auth.getUser();
    if (authErr || !userData.user) {
      router.replace("/login?next=/reports");
      return null;
    }

    const [
      projectsRes,
      tasksRes,
      meetingsRes,
      insightsRes,
      actionItemsRes,
      transcriptsRes,
    ] = await Promise.all([
      supabase
        .from("projects")
        .select("id,name,description,status,created_at")
        .order("created_at", { ascending: false }),
      supabase
        .from("tasks")
        .select(
          "id,project_id,title,description,assigned_to,assignee_name,priority,status,due_date,created_at"
        )
        .order("created_at", { ascending: false }),
      supabase
        .from("meetings")
        .select(
          "id,project_id,title,description,scheduled_at,duration_minutes,status,created_at"
        )
        .order("scheduled_at", { ascending: false }),
      supabase
        .from("meeting_insights")
        .select(
          "id,meeting_id,project_id,transcript_id,summary,key_points,decisions,risks,provider,model,created_at"
        )
        .order("created_at", { ascending: false }),
      supabase
        .from("meeting_action_items")
        .select(
          "id,insight_id,meeting_id,project_id,title,description,suggested_owner,priority,due_date,status,task_id,created_at,approved_at"
        )
        .order("created_at", { ascending: false }),
      supabase
        .from("meeting_transcripts")
        .select("id,meeting_id,project_id,word_count,created_at")
        .order("created_at", { ascending: false }),
    ]);

    if (projectsRes.error) throw projectsRes.error;
    if (tasksRes.error) throw tasksRes.error;
    if (meetingsRes.error) throw meetingsRes.error;

    const aiTableMissing =
      isMissingTableError(insightsRes.error) ||
      isMissingTableError(actionItemsRes.error) ||
      isMissingTableError(transcriptsRes.error);

    const userLabel =
      (userData.user.user_metadata?.full_name as string | undefined)?.trim() ||
      userData.user.email ||
      "You";

    return {
      userInfo: { id: userData.user.id, label: userLabel },
      projects: (projectsRes.data || []) as ProjectRow[],
      tasks: (tasksRes.data || []) as TaskRow[],
      meetings: (meetingsRes.data || []) as MeetingRow[],
      aiTableMissing,
      insights: aiTableMissing ? [] : ((insightsRes.data || []) as InsightRow[]),
      actionItems: aiTableMissing
        ? []
        : ((actionItemsRes.data || []) as ActionItemRow[]),
      transcripts: aiTableMissing
        ? []
        : ((transcriptsRes.data || []) as TranscriptRow[]),
    };
  }, [router, supabase]);

  const applyFetchedData = useCallback(
    (result: Awaited<ReturnType<typeof fetchAnalyticsData>>) => {
      if (!result) return;
      setCurrentUserInfo(result.userInfo);
      setProjects(result.projects);
      setTasks(result.tasks);
      setMeetings(result.meetings);
      setAiTablesAvailable(!result.aiTableMissing);
      setInsights(result.insights);
      setActionItems(result.actionItems);
      setTranscripts(result.transcripts);
      setLastUpdated(new Date());
    },
    []
  );

  const handleRefresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await fetchAnalyticsData();
      applyFetchedData(result);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Unable to load workspace analytics from Supabase."
      );
    } finally {
      setLoading(false);
    }
  }, [applyFetchedData, fetchAnalyticsData]);

  useEffect(() => {
    let active = true;

    fetchAnalyticsData()
      .then((result) => {
        if (!active) return;
        applyFetchedData(result);
      })
      .catch((err) => {
        if (!active) return;
        setError(
          err instanceof Error
            ? err.message
            : "Unable to load workspace analytics from Supabase."
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    getAiStatus()
      .then((status) => {
        if (active) setAiStatus(status);
      })
      .catch(() => {
        if (active) setAiStatus(null);
      });

    return () => {
      active = false;
    };
  }, [applyFetchedData, fetchAnalyticsData]);

  const analytics = useMemo(
    () =>
      computeWorkspaceAnalytics({
        projects,
        tasks,
        meetings,
        insights,
        actionItems,
        transcripts,
        selectedProjectId,
        dateRange,
        searchQuery,
      }),
    [
      projects,
      tasks,
      meetings,
      insights,
      actionItems,
      transcripts,
      selectedProjectId,
      dateRange,
      searchQuery,
    ]
  );

  async function handleGenerateAiBrief() {
    setAiReportLoading(true);
    setAiReportError("");
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      if (!accessToken) {
        router.replace("/login?next=/reports");
        return;
      }
      const res = await generateExecutiveReport({
        accessToken,
        project_id: selectedProjectId || null,
      });
      setAiReport(res);
    } catch (err) {
      setAiReportError(
        err instanceof Error
          ? err.message
          : "AI Executive Brief is unavailable right now."
      );
    } finally {
      setAiReportLoading(false);
    }
  }

  function handleExportCsv() {
    const csv = buildAnalyticsCsv(analytics);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `talk2track-report-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  }

  const { kpis, meetingMetrics } = analytics;
  const chartProjectBuckets =
    analytics.unlinkedProjectSummary && analytics.unlinkedProjectSummary.totalTasks > 0
      ? [...analytics.projectBreakdown, analytics.unlinkedProjectSummary]
      : analytics.projectBreakdown;

  const projectChartData = chartProjectBuckets.slice(0, 8).map((p) => ({
    name: p.isUnlinkedBucket
      ? "No Project"
      : p.name.length > 18
      ? `${p.name.slice(0, 17)}…`
      : p.name,
    Completed: p.completedTasks,
    "In Progress": p.inProgressTasks,
    "To Do": p.todoTasks,
    Overdue: p.overdueTasks,
  }));

  const coreKpiCards = [
    {
      label: "Total Projects",
      value: kpis.totalProjects,
      sub: `${kpis.onHoldProjects} on hold`,
      icon: FolderKanban,
      iconBg: "bg-indigo-50 text-indigo-600",
    },
    {
      label: "Active Projects",
      value: kpis.activeProjects,
      sub:
        kpis.totalProjects > 0
          ? `${Math.round((kpis.activeProjects / kpis.totalProjects) * 100)}% of portfolio`
          : "No projects yet",
      icon: Activity,
      iconBg: "bg-sky-50 text-sky-600",
    },
    {
      label: "Completed Projects",
      value: kpis.completedProjects,
      sub:
        kpis.totalProjects > 0
          ? `${Math.round((kpis.completedProjects / kpis.totalProjects) * 100)}% finished`
          : "No projects yet",
      icon: FolderCheck,
      iconBg: "bg-emerald-50 text-emerald-600",
    },
    {
      label: "Total Tasks",
      value: kpis.totalTasks,
      sub: `${kpis.inProgressTasks} in progress · ${kpis.todoTasks} to do`,
      icon: ListTodo,
      iconBg: "bg-violet-50 text-violet-600",
    },
    {
      label: "Completed Tasks",
      value: kpis.completedTasks,
      sub: `${kpis.completionPercentage}% completion rate`,
      icon: CheckCircle2,
      iconBg: "bg-emerald-50 text-emerald-600",
    },
    {
      label: "Pending Tasks",
      value: kpis.pendingTasks,
      sub: `${kpis.inProgressTasks} active · ${kpis.todoTasks} queued`,
      icon: Clock3,
      iconBg: "bg-amber-50 text-amber-600",
    },
    {
      label: "Overdue Tasks",
      value: kpis.overdueTasks,
      sub: kpis.overdueTasks > 0 ? "Requires immediate follow-up" : "All deadlines on track",
      icon: AlertOctagon,
      iconBg:
        kpis.overdueTasks > 0
          ? "bg-rose-50 text-rose-600"
          : "bg-emerald-50 text-emerald-600",
      highlightDanger: kpis.overdueTasks > 0,
    },
    {
      label: "Overall Completion",
      value: `${kpis.completionPercentage}%`,
      sub: `${kpis.completedTasks} of ${kpis.totalTasks} tasks done`,
      icon: TrendingUp,
      iconBg: "bg-indigo-50 text-indigo-600",
      showProgress: true,
    },
  ];

  return (
    <main className="min-h-screen bg-[#f7f8fc] text-slate-900">
      <div className="flex min-h-screen">
        {/* Sidebar */}
        <aside
          className={`${
            sidebarOpen ? "fixed inset-y-0 left-0 z-40 flex" : "hidden"
          } w-[250px] shrink-0 flex-col bg-[#111827] text-white print:hidden lg:static lg:flex`}
        >
          <div className="flex h-[78px] items-center justify-between border-b border-white/10 px-6">
            <Link href="/" className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-500">
                <Activity size={23} />
              </div>
              <div>
                <h1 className="text-[19px] font-bold tracking-tight">Talk2Track</h1>
                <p className="text-[10px] tracking-[2px] text-slate-400">
                  MEETING INTELLIGENCE
                </p>
              </div>
            </Link>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white lg:hidden"
              aria-label="Close sidebar"
            >
              <X size={18} />
            </button>
          </div>

          <nav className="flex-1 space-y-7 px-4 pt-7">
            {SIDEBAR_GROUPS.map((group) => (
              <div key={group.section}>
                <p className="mb-3 px-3 text-[10px] font-bold tracking-[1.8px] text-slate-500">
                  {group.section}
                </p>
                <div className="space-y-1">
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    const isActive = item.href === "/reports";
                    return (
                      <Link
                        key={item.href}
                        href={item.href}
                        onClick={() => setSidebarOpen(false)}
                        className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-[13px] transition ${
                          isActive
                            ? "bg-indigo-500/20 font-semibold text-indigo-300"
                            : "text-slate-400 hover:bg-white/5 hover:text-white"
                        }`}
                      >
                        <Icon size={18} /> {item.name}
                      </Link>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>

          <div className="border-t border-white/10 p-4">
            <UserProfile variant="sidebar" />
          </div>
        </aside>

        {/* Mobile backdrop */}
        {sidebarOpen && (
          <div
            onClick={() => setSidebarOpen(false)}
            className="fixed inset-0 z-30 bg-slate-950/50 lg:hidden"
          />
        )}

        {/* Main Workspace */}
        <section className="min-w-0 flex-1">
          {/* Topbar */}
          <header className="sticky top-0 z-20 flex min-h-[78px] flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white/95 px-5 py-3 backdrop-blur print:static print:border-none md:px-8">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setSidebarOpen(true)}
                className="rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-50 print:hidden lg:hidden"
                aria-label="Open navigation menu"
              >
                <Menu size={18} />
              </button>
              <div>
                <p className="text-sm font-semibold text-slate-800">
                  Reports &amp; Analytics
                </p>
                <p className="text-[11px] text-slate-400">
                  Workspace / Smart Project Health &amp; Productivity
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 print:hidden">
              <div className="hidden items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 sm:flex">
                <Search size={14} className="text-slate-400" />
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter tasks, projects..."
                  className="w-40 bg-transparent text-xs outline-none placeholder:text-slate-400"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    className="text-slate-400 hover:text-slate-700"
                    aria-label="Clear search"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => void handleRefresh()}
                disabled={loading}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
              >
                <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
                Refresh
              </button>

              <button
                type="button"
                onClick={handleExportCsv}
                disabled={loading}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
              >
                <Download size={14} /> Export CSV
              </button>

              <button
                type="button"
                onClick={() => window.print()}
                className="hidden items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-indigo-700 sm:inline-flex"
              >
                <Printer size={14} /> Print / PDF
              </button>

              <UserProfile variant="avatar" />
            </div>
          </header>

          <div className="mx-auto max-w-[1450px] space-y-6 p-5 md:p-8">
            {/* Page Heading + Filters */}
            <div className="flex flex-col justify-between gap-4 rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm lg:flex-row lg:items-center">
              <div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="text-xl font-bold tracking-tight text-slate-900 md:text-2xl">
                    Smart Project Reports &amp; Analytics
                  </h2>
                  <span
                    title={HEALTH_SCORING_RULES}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${healthBadgeClasses(
                      analytics.overallHealthTier
                    )}`}
                  >
                    <Gauge size={13} /> Health:{" "}
                    {formatHealthLabel(
                      analytics.overallHealthTier,
                      analytics.overallHealthScore
                    )}
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  Live metrics calculated directly from your Supabase projects, tasks,
                  meetings, and AI insights.
                  {lastUpdated && (
                    <span className="ml-2 text-slate-400">
                      · Updated {lastUpdated.toLocaleTimeString()}
                    </span>
                  )}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 print:hidden">
                <div className="flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                  <Filter size={14} className="text-slate-400" />
                  <select
                    value={selectedProjectId}
                    onChange={(e) => setSelectedProjectId(e.target.value)}
                    aria-label="Filter by project"
                    className="bg-transparent font-medium text-slate-800 outline-none"
                  >
                    <option value="">All Projects ({projects.length})</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex items-center rounded-xl border border-slate-200 bg-slate-50 p-1 text-xs">
                  {(
                    [
                      { id: "all", label: "All Time" },
                      { id: "90d", label: "90d" },
                      { id: "30d", label: "30d" },
                      { id: "7d", label: "7d" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setDateRange(opt.id)}
                      className={`rounded-lg px-2.5 py-1 font-semibold transition ${
                        dateRange === opt.id
                          ? "bg-white text-indigo-700 shadow-sm"
                          : "text-slate-500 hover:text-slate-800"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {error && (
              <div className="flex items-center gap-3 rounded-2xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">
                <AlertTriangle size={18} className="shrink-0" />
                <p>{error}</p>
              </div>
            )}

            {!aiTablesAvailable && (
              <div className="flex items-center gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-800">
                <AlertTriangle size={16} className="shrink-0" />
                <p>
                  AI Meeting Intelligence tables (<code>meeting_insights</code>,{" "}
                  <code>meeting_action_items</code>) are not applied yet. Core project,
                  task, and meeting metrics are shown accurately.
                </p>
              </div>
            )}

            {loading ? (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                {Array.from({ length: 8 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="h-32 animate-pulse rounded-2xl border border-slate-200/80 bg-white p-5"
                  />
                ))}
              </div>
            ) : (
              <>
                {/* 8 Required Core KPI Cards */}
                <section aria-label="Core workspace KPIs">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                    {coreKpiCards.map((card) => {
                      const Icon = card.icon;
                      return (
                        <div
                          key={card.label}
                          className={`rounded-2xl border bg-white p-5 shadow-sm transition hover:-translate-y-0.5 hover:shadow-md ${
                            card.highlightDanger
                              ? "border-rose-200 bg-rose-50/20"
                              : "border-slate-200/80"
                          }`}
                        >
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-medium text-slate-500">
                              {card.label}
                            </span>
                            <div
                              className={`flex h-9 w-9 items-center justify-center rounded-xl ${card.iconBg}`}
                            >
                              <Icon size={18} />
                            </div>
                          </div>
                          <div className="mt-3 flex items-baseline justify-between">
                            <span
                              className={`text-3xl font-bold tracking-tight ${
                                card.highlightDanger ? "text-rose-600" : "text-slate-900"
                              }`}
                            >
                              {card.value}
                            </span>
                          </div>
                          {card.showProgress ? (
                            <div className="mt-3">
                              <div className="h-2 overflow-hidden rounded-full bg-slate-100">
                                <div
                                  className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-emerald-500 transition-all"
                                  style={{ width: `${kpis.completionPercentage}%` }}
                                />
                              </div>
                              <p className="mt-1.5 text-[11px] text-slate-500">
                                {card.sub}
                              </p>
                            </div>
                          ) : (
                            <p className="mt-2 text-[11px] text-slate-500">{card.sub}</p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>

                {/* Smart Executive Highlights + Optional AI Brief */}
                <section className="grid grid-cols-1 gap-6 xl:grid-cols-[1.35fr_1fr]">
                  <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm md:p-6">
                    <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h3 className="flex items-center gap-2 text-base font-bold text-slate-900">
                          <Sparkles size={17} className="text-indigo-600" />
                          Smart Workspace Insights
                        </h3>
                        <p className="mt-0.5 text-xs text-slate-400">
                          Automated health diagnostics from your live Supabase metrics
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleGenerateAiBrief()}
                        disabled={aiReportLoading}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50 print:hidden"
                      >
                        {aiReportLoading ? (
                          <Loader2 size={14} className="animate-spin" />
                        ) : (
                          <BrainCircuit size={14} />
                        )}
                        {aiReportLoading
                          ? "Generating AI Brief..."
                          : "Generate AI Executive Brief"}
                      </button>
                    </div>

                    <div className="space-y-2.5">
                      {analytics.highlights.map((note, idx) => {
                        const toneStyle =
                          note.tone === "positive"
                            ? "border-emerald-200 bg-emerald-50/70 text-emerald-900"
                            : note.tone === "critical"
                            ? "border-rose-200 bg-rose-50/80 text-rose-900"
                            : note.tone === "warning"
                            ? "border-amber-200 bg-amber-50/70 text-amber-900"
                            : "border-indigo-200 bg-indigo-50/60 text-indigo-900";
                        return (
                          <div
                            key={idx}
                            className={`rounded-xl border px-4 py-3 ${toneStyle}`}
                          >
                            <p className="text-xs font-bold">{note.title}</p>
                            <p className="mt-1 text-xs opacity-90">{note.detail}</p>
                          </div>
                        );
                      })}
                    </div>

                    {aiReportError && (
                      <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
                        {aiReportError}
                        {aiStatus && !aiStatus.configured && (
                          <span className="ml-1">
                            (Configure an AI key in <code>backend/.env</code> to enable
                            AI narrative briefs.)
                          </span>
                        )}
                      </p>
                    )}

                    {aiReport && (
                      <div className="mt-4 rounded-xl border border-indigo-200 bg-gradient-to-br from-indigo-50/70 to-white p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-bold text-indigo-700">
                            AI Executive Brief ({aiReport.provider} · {aiReport.model})
                          </span>
                        </div>
                        <p className="mt-1.5 text-sm font-bold text-slate-900">
                          {aiReport.report.headline}
                        </p>
                        <p className="mt-1.5 text-xs leading-5 text-slate-700">
                          {aiReport.report.executive_summary}
                        </p>
                        <div className="mt-3 grid gap-3 sm:grid-cols-3">
                          {aiReport.report.key_wins.length > 0 && (
                            <div className="rounded-lg bg-white/80 p-2.5">
                              <p className="text-[11px] font-bold text-emerald-700">
                                Key Wins
                              </p>
                              <ul className="mt-1 space-y-1 text-[11px] text-slate-600">
                                {aiReport.report.key_wins.map((w, i) => (
                                  <li key={i}>• {w}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {aiReport.report.risks_and_delays.length > 0 && (
                            <div className="rounded-lg bg-white/80 p-2.5">
                              <p className="text-[11px] font-bold text-rose-700">
                                Risks &amp; Delays
                              </p>
                              <ul className="mt-1 space-y-1 text-[11px] text-slate-600">
                                {aiReport.report.risks_and_delays.map((r, i) => (
                                  <li key={i}>• {r}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {aiReport.report.recommended_actions.length > 0 && (
                            <div className="rounded-lg bg-white/80 p-2.5">
                              <p className="text-[11px] font-bold text-indigo-700">
                                Recommended Next Steps
                              </p>
                              <ul className="mt-1 space-y-1 text-[11px] text-slate-600">
                                {aiReport.report.recommended_actions.map((a, i) => (
                                  <li key={i}>• {a}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Meeting Outcomes & AI Conversion Card */}
                  <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm md:p-6">
                    <div className="mb-4 flex items-center justify-between">
                      <div>
                        <h3 className="flex items-center gap-2 text-base font-bold text-slate-900">
                          <Video size={17} className="text-indigo-600" />
                          Meeting Outcomes
                        </h3>
                        <p className="mt-0.5 text-xs text-slate-400">
                          Meetings, decisions, risks &amp; AI action item tracking
                        </p>
                      </div>
                      <Link
                        href="/ai-insights"
                        className="text-xs font-semibold text-indigo-600 hover:underline print:hidden"
                      >
                        AI Insights →
                      </Link>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div className="rounded-xl bg-slate-50 p-3.5">
                        <p className="text-[11px] font-medium text-slate-500">
                          Total Meetings
                        </p>
                        <p className="mt-1 text-2xl font-bold text-slate-900">
                          {meetingMetrics.totalMeetings}
                        </p>
                        <p className="mt-1 text-[11px] text-slate-500">
                          {meetingMetrics.completedMeetings} completed ·{" "}
                          {meetingMetrics.totalMeetingHours}h total
                        </p>
                      </div>

                      <div className="rounded-xl bg-slate-50 p-3.5">
                        <p className="text-[11px] font-medium text-slate-500">
                          Decisions Logged
                        </p>
                        <p className="mt-1 text-2xl font-bold text-indigo-600">
                          {meetingMetrics.totalDecisions}
                        </p>
                        <p className="mt-1 text-[11px] text-slate-500">
                          Across {meetingMetrics.totalInsights} AI insight
                          {meetingMetrics.totalInsights === 1 ? "" : "s"}
                        </p>
                      </div>

                      <div className="rounded-xl bg-slate-50 p-3.5">
                        <p className="text-[11px] font-medium text-slate-500">
                          Risks &amp; Blockers
                        </p>
                        <p
                          className={`mt-1 text-2xl font-bold ${
                            meetingMetrics.highSeverityRisks > 0
                              ? "text-rose-600"
                              : "text-slate-900"
                          }`}
                        >
                          {meetingMetrics.totalRisks}
                        </p>
                        <p className="mt-1 text-[11px] text-slate-500">
                          {meetingMetrics.highSeverityRisks} high severity ·{" "}
                          {meetingMetrics.blockersCount} blockers
                        </p>
                      </div>

                      <div className="rounded-xl bg-slate-50 p-3.5">
                        <p className="text-[11px] font-medium text-slate-500">
                          AI Action Approval
                        </p>
                        <p className="mt-1 text-2xl font-bold text-emerald-600">
                          {meetingMetrics.actionConversionRate}%
                        </p>
                        <p className="mt-1 text-[11px] text-slate-500">
                          {meetingMetrics.actionItemsApproved} approved ·{" "}
                          {meetingMetrics.actionItemsPending} pending
                        </p>
                      </div>
                    </div>

                    <div className="mt-4 rounded-xl border border-slate-100 bg-slate-50/60 px-3.5 py-2.5 text-xs text-slate-600">
                      <span className="font-semibold text-slate-800">
                        Transcript coverage:
                      </span>{" "}
                      {meetingMetrics.totalTranscripts} transcript
                      {meetingMetrics.totalTranscripts === 1 ? "" : "s"} (
                      {meetingMetrics.totalTranscriptWords.toLocaleString()} words analyzed)
                    </div>
                  </div>
                </section>

                {/* Charts Grid */}
                <section className="grid grid-cols-1 gap-6 xl:grid-cols-3">
                  {/* Project Progress & Delays Chart */}
                  <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm xl:col-span-2">
                    <div className="mb-4 flex items-center justify-between">
                      <div>
                        <h3 className="text-base font-bold text-slate-900">
                          Project Progress &amp; Task Breakdown
                        </h3>
                        <p className="mt-0.5 text-xs text-slate-400">
                          Completed, active, queued, and overdue tasks per project
                        </p>
                      </div>
                      <span className="rounded-lg bg-slate-100 px-2.5 py-1 text-[11px] font-semibold text-slate-600">
                        Top {projectChartData.length} projects
                      </span>
                    </div>

                    {!mounted ? (
                      <div className="h-72 animate-pulse rounded-xl bg-slate-50" />
                    ) : projectChartData.length === 0 ? (
                      <div className="flex h-72 flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50/50 text-center">
                        <FolderKanban size={28} className="text-slate-300" />
                        <p className="mt-2 text-sm font-semibold text-slate-600">
                          No project task data yet
                        </p>
                        <Link
                          href="/projects"
                          className="mt-2 text-xs font-semibold text-indigo-600 hover:underline"
                        >
                          Create a project →
                        </Link>
                      </div>
                    ) : (
                      <div className="h-72 w-full">
                        <ResponsiveContainer width="100%" height="100%">
                          <BarChart
                            data={projectChartData}
                            margin={{ top: 10, right: 12, left: -12, bottom: 5 }}
                          >
                            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                            <XAxis
                              dataKey="name"
                              tick={{ fontSize: 11, fill: "#64748b" }}
                            />
                            <YAxis
                              allowDecimals={false}
                              tick={{ fontSize: 11, fill: "#64748b" }}
                            />
                            <Tooltip
                              contentStyle={{
                                borderRadius: "12px",
                                borderColor: "#e2e8f0",
                                fontSize: "12px",
                              }}
                            />
                            <Bar
                              dataKey="Completed"
                              stackId="tasks"
                              fill="#10b981"
                              radius={[0, 0, 0, 0]}
                            />
                            <Bar
                              dataKey="In Progress"
                              stackId="tasks"
                              fill="#6366f1"
                            />
                            <Bar
                              dataKey="To Do"
                              stackId="tasks"
                              fill="#f59e0b"
                              radius={[4, 4, 0, 0]}
                            />
                            <Bar
                              dataKey="Overdue"
                              fill="#ef4444"
                              radius={[4, 4, 0, 0]}
                            />
                          </BarChart>
                        </ResponsiveContainer>
                      </div>
                    )}
                  </div>

                  {/* Task Status Donut */}
                  <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm">
                    <div className="mb-4">
                      <h3 className="text-base font-bold text-slate-900">
                        Task Status Split
                      </h3>
                      <p className="mt-0.5 text-xs text-slate-400">
                        Distribution across workflow stages
                      </p>
                    </div>

                    {!mounted ? (
                      <div className="h-56 animate-pulse rounded-xl bg-slate-50" />
                    ) : kpis.totalTasks === 0 ? (
                      <div className="flex h-56 flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50/50 text-center">
                        <ListChecks size={26} className="text-slate-300" />
                        <p className="mt-2 text-xs font-semibold text-slate-500">
                          No tasks in current filter
                        </p>
                      </div>
                    ) : (
                      <>
                        <div className="h-52 w-full">
                          <ResponsiveContainer width="100%" height="100%">
                            <PieChart>
                              <Pie
                                data={analytics.taskStatusChart}
                                dataKey="value"
                                nameKey="name"
                                cx="50%"
                                cy="50%"
                                innerRadius={50}
                                outerRadius={78}
                                paddingAngle={3}
                              >
                                {analytics.taskStatusChart.map((entry) => (
                                  <Cell key={entry.name} fill={entry.color} />
                                ))}
                              </Pie>
                              <Tooltip
                                contentStyle={{
                                  borderRadius: "12px",
                                  borderColor: "#e2e8f0",
                                  fontSize: "12px",
                                }}
                              />
                            </PieChart>
                          </ResponsiveContainer>
                        </div>
                        <div className="mt-2 grid grid-cols-3 gap-2 text-center">
                          {analytics.taskStatusChart.map((item) => (
                            <div
                              key={item.name}
                              className="rounded-xl bg-slate-50 px-2 py-2"
                            >
                              <div className="flex items-center justify-center gap-1.5 text-[11px] font-medium text-slate-600">
                                <span
                                  className="h-2 w-2 rounded-full"
                                  style={{ backgroundColor: item.color }}
                                />
                                {item.name}
                              </div>
                              <p className="mt-0.5 text-sm font-bold text-slate-900">
                                {item.value}
                              </p>
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                </section>

                {/* Weekly Activity Trend + Priority Breakdown */}
                <section className="grid grid-cols-1 gap-6 xl:grid-cols-3">
                  <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm xl:col-span-2">
                    <div className="mb-4">
                      <h3 className="text-base font-bold text-slate-900">
                        Weekly Activity &amp; Delivery Trend
                      </h3>
                      <p className="mt-0.5 text-xs text-slate-400">
                        Tasks created, completed tasks, and meetings held over the last 8
                        weeks
                      </p>
                    </div>
                    {!mounted ? (
                      <div className="h-64 animate-pulse rounded-xl bg-slate-50" />
                    ) : (
                      <div className="h-64 w-full">
                        <ResponsiveContainer width="100%" height="100%">
                          <AreaChart
                            data={analytics.weeklyTrend}
                            margin={{ top: 10, right: 12, left: -12, bottom: 5 }}
                          >
                            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                            <XAxis
                              dataKey="week"
                              tick={{ fontSize: 11, fill: "#64748b" }}
                            />
                            <YAxis
                              allowDecimals={false}
                              tick={{ fontSize: 11, fill: "#64748b" }}
                            />
                            <Tooltip
                              contentStyle={{
                                borderRadius: "12px",
                                borderColor: "#e2e8f0",
                                fontSize: "12px",
                              }}
                            />
                            <Area
                              type="monotone"
                              dataKey="tasksCreated"
                              name="Tasks Created"
                              stroke="#6366f1"
                              fill="#6366f1"
                              fillOpacity={0.14}
                              strokeWidth={2}
                            />
                            <Area
                              type="monotone"
                              dataKey="tasksCompleted"
                              name="Tasks Completed"
                              stroke="#10b981"
                              fill="#10b981"
                              fillOpacity={0.14}
                              strokeWidth={2}
                            />
                            <Area
                              type="monotone"
                              dataKey="meetingsHeld"
                              name="Meetings"
                              stroke="#f59e0b"
                              fill="#f59e0b"
                              fillOpacity={0.1}
                              strokeWidth={2}
                            />
                          </AreaChart>
                        </ResponsiveContainer>
                      </div>
                    )}
                  </div>

                  {/* Priority Breakdown */}
                  <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm">
                    <div className="mb-4">
                      <h3 className="text-base font-bold text-slate-900">
                        Tasks by Priority
                      </h3>
                      <p className="mt-0.5 text-xs text-slate-400">
                        Workload urgency distribution
                      </p>
                    </div>
                    {!mounted ? (
                      <div className="h-64 animate-pulse rounded-xl bg-slate-50" />
                    ) : kpis.totalTasks === 0 ? (
                      <div className="flex h-64 items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50/50 text-xs text-slate-500">
                        No tasks to classify
                      </div>
                    ) : (
                      <div className="h-64 w-full">
                        <ResponsiveContainer width="100%" height="100%">
                          <BarChart
                            data={analytics.taskPriorityChart}
                            layout="vertical"
                            margin={{ top: 5, right: 16, left: 4, bottom: 5 }}
                          >
                            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                            <XAxis
                              type="number"
                              allowDecimals={false}
                              tick={{ fontSize: 11, fill: "#64748b" }}
                            />
                            <YAxis
                              dataKey="name"
                              type="category"
                              width={62}
                              tick={{ fontSize: 11, fill: "#475569" }}
                            />
                            <Tooltip
                              contentStyle={{
                                borderRadius: "12px",
                                borderColor: "#e2e8f0",
                                fontSize: "12px",
                              }}
                            />
                            <Bar dataKey="value" name="Tasks" radius={[0, 6, 6, 0]}>
                              {analytics.taskPriorityChart.map((entry) => (
                                <Cell key={entry.name} fill={entry.color} />
                              ))}
                            </Bar>
                          </BarChart>
                        </ResponsiveContainer>
                      </div>
                    )}
                  </div>
                </section>

                {/* Delays & Risk Radar + Team Productivity */}
                <section className="grid grid-cols-1 gap-6 xl:grid-cols-2">
                  {/* Delays & Overdue Tasks */}
                  <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm md:p-6">
                    <div className="mb-4 flex items-center justify-between">
                      <div>
                        <h3 className="flex items-center gap-2 text-base font-bold text-slate-900">
                          <ShieldAlert size={17} className="text-rose-600" />
                          Delays &amp; Overdue Tasks
                        </h3>
                        <p className="mt-0.5 text-xs text-slate-400">
                          Pending tasks past their scheduled due date
                        </p>
                      </div>
                      <Link
                        href="/tasks"
                        className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:underline print:hidden"
                      >
                        Manage tasks <ArrowRight size={13} />
                      </Link>
                    </div>

                    {analytics.overdueTaskList.length === 0 ? (
                      <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-emerald-200 bg-emerald-50/40 px-4 py-10 text-center">
                        <CheckCircle2 size={28} className="text-emerald-500" />
                        <p className="mt-2 text-sm font-semibold text-emerald-900">
                          No overdue tasks
                        </p>
                        <p className="mt-1 text-xs text-emerald-700/80">
                          All tasks with due dates are either completed or on schedule.
                        </p>
                      </div>
                    ) : (
                      <div className="max-h-80 space-y-2.5 overflow-y-auto pr-1">
                        {analytics.overdueTaskList.map((task) => (
                          <div
                            key={task.id}
                            className="flex flex-col justify-between gap-2 rounded-xl border border-rose-100 bg-rose-50/30 p-3.5 sm:flex-row sm:items-center"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <p className="truncate text-sm font-semibold text-slate-900">
                                  {task.title}
                                </p>
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${priorityBadgeClasses(
                                    task.priority
                                  )}`}
                                >
                                  {task.priority}
                                </span>
                              </div>
                              <p className="mt-1 text-xs text-slate-500">
                                {task.projectName} · Assignee: {task.assignedTo} · Due{" "}
                                {task.dueDate}
                              </p>
                            </div>
                            <span className="shrink-0 self-start rounded-lg bg-rose-100 px-2.5 py-1 text-xs font-bold text-rose-700 sm:self-center">
                              {task.daysOverdue}d overdue
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Team / Assignee Productivity */}
                  <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm md:p-6">
                    <div className="mb-4 flex items-center justify-between">
                      <div>
                        <h3 className="flex items-center gap-2 text-base font-bold text-slate-900">
                          <Users size={17} className="text-indigo-600" />
                          Team &amp; Assignee Productivity
                        </h3>
                        <p className="mt-0.5 text-xs text-slate-400">
                          Completion velocity and active workload by assignee
                        </p>
                      </div>
                      <span className="rounded-lg bg-slate-100 px-2.5 py-1 text-[11px] font-semibold text-slate-600">
                        {analytics.assigneeProductivity.length} group
                        {analytics.assigneeProductivity.length === 1 ? "" : "s"}
                      </span>
                    </div>

                    {analytics.assigneeProductivity.length === 0 ? (
                      <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50/50 px-4 py-10 text-center">
                        <Users size={26} className="text-slate-300" />
                        <p className="mt-2 text-xs font-semibold text-slate-600">
                          No task assignments found
                        </p>
                      </div>
                    ) : (
                      <div className="max-h-80 space-y-3 overflow-y-auto pr-1">
                        {analytics.assigneeProductivity.map((person) => {
                          const displayName =
                            currentUserInfo &&
                            person.assignee.toLowerCase() ===
                              currentUserInfo.id.toLowerCase()
                              ? `${currentUserInfo.label} (You)`
                              : person.assignee;
                          return (
                          <div
                            key={person.assignee}
                            className="rounded-xl border border-slate-100 bg-slate-50/50 p-3.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <div
                                  className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                                    person.isUnassigned
                                      ? "bg-slate-200 text-slate-600"
                                      : "bg-indigo-100 text-indigo-700"
                                  }`}
                                >
                                  {displayName.slice(0, 2).toUpperCase()}
                                </div>
                                <div className="min-w-0">
                                  <p className="truncate text-sm font-semibold text-slate-900">
                                    {displayName}
                                  </p>
                                  <p className="text-[11px] text-slate-500">
                                    {person.completedTasks}/{person.totalTasks} done ·{" "}
                                    {person.pendingTasks} pending
                                    {person.overdueTasks > 0 && (
                                      <span className="ml-1 font-semibold text-rose-600">
                                        · {person.overdueTasks} overdue
                                      </span>
                                    )}
                                  </p>
                                </div>
                              </div>
                              <span className="text-sm font-bold text-indigo-700">
                                {person.completionRate}%
                              </span>
                            </div>
                            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-slate-200">
                              <div
                                className="h-full rounded-full bg-indigo-600 transition-all"
                                style={{ width: `${person.completionRate}%` }}
                              />
                            </div>
                          </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </section>

                {/* Project Health Matrix Table */}
                <section className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm md:p-6">
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="flex items-center gap-2 text-base font-bold text-slate-900">
                        <FileSpreadsheet size={17} className="text-indigo-600" />
                        Project Health Matrix
                      </h3>
                      <p className="mt-0.5 text-xs text-slate-400">
                        Comprehensive health score, completion progress, meeting cadence,
                        and risk count per project
                      </p>
                    </div>
                    <Link
                      href="/projects"
                      className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:underline print:hidden"
                    >
                      Open Projects <ArrowRight size={13} />
                    </Link>
                  </div>

                  {analytics.projectBreakdown.length === 0 &&
                  !analytics.unlinkedProjectSummary ? (
                    <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/50 p-8 text-center">
                      <p className="text-sm font-semibold text-slate-600">
                        No projects match your current filter.
                      </p>
                      <p className="mt-1 text-xs text-slate-400">
                        Create a project or clear filters to inspect project health.
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="overflow-x-auto">
                        <table className="w-full min-w-[780px] text-left text-xs">
                          <thead>
                            <tr className="border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-400">
                              <th className="py-3 pr-4">Project</th>
                              <th className="px-3 py-3">Status</th>
                              <th className="px-3 py-3">Health</th>
                              <th className="px-3 py-3">Task Progress</th>
                              <th className="px-3 py-3 text-center">Pending / Overdue</th>
                              <th className="px-3 py-3 text-center">Meetings</th>
                              <th className="pl-3 py-3 text-center">Decisions / Risks</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {analytics.projectBreakdown.map((proj) => (
                              <tr key={proj.id} className="hover:bg-slate-50/70">
                                <td className="py-3.5 pr-4 font-semibold text-slate-900">
                                  {proj.name}
                                </td>
                                <td className="px-3 py-3.5">
                                  <span
                                    className={`inline-block rounded-full px-2.5 py-0.5 text-[11px] font-semibold capitalize ${statusBadgeClasses(
                                      proj.status
                                    )}`}
                                  >
                                    {proj.status.replaceAll("_", " ")}
                                  </span>
                                </td>
                                <td className="px-3 py-3.5">
                                  <span
                                    title={HEALTH_SCORING_RULES}
                                    className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${healthBadgeClasses(
                                      proj.healthTier
                                    )}`}
                                  >
                                    {formatHealthLabel(
                                      proj.healthTier,
                                      proj.healthScore
                                    )}
                                  </span>
                                </td>
                                <td className="px-3 py-3.5">
                                  <div className="flex items-center gap-2.5">
                                    <div className="h-2 w-24 overflow-hidden rounded-full bg-slate-100">
                                      <div
                                        className="h-full rounded-full bg-indigo-600"
                                        style={{ width: `${proj.completionPercentage}%` }}
                                      />
                                    </div>
                                    <span className="font-semibold text-slate-700">
                                      {proj.completionPercentage}% ({proj.completedTasks}/
                                      {proj.totalTasks})
                                    </span>
                                  </div>
                                </td>
                                <td className="px-3 py-3.5 text-center">
                                  <span className="font-medium text-slate-700">
                                    {proj.pendingTasks}
                                  </span>
                                  {" / "}
                                  <span
                                    className={
                                      proj.overdueTasks > 0
                                        ? "font-bold text-rose-600"
                                        : "text-slate-500"
                                    }
                                  >
                                    {proj.overdueTasks}
                                  </span>
                                </td>
                                <td className="px-3 py-3.5 text-center text-slate-600">
                                  {proj.meetingsCount} ({proj.meetingHours}h)
                                </td>
                                <td className="pl-3 py-3.5 text-center text-slate-600">
                                  <span className="font-medium text-indigo-700">
                                    {proj.decisionsCount}
                                  </span>{" "}
                                  /{" "}
                                  <span
                                    className={
                                      proj.highRisksCount > 0
                                        ? "font-bold text-rose-600"
                                        : "text-slate-600"
                                    }
                                  >
                                    {proj.risksCount}
                                  </span>
                                </td>
                              </tr>
                            ))}

                            {analytics.unlinkedProjectSummary && (
                              <tr className="bg-amber-50/35 hover:bg-amber-50/60">
                                <td className="py-3.5 pr-4">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-semibold text-slate-900">
                                      {analytics.unlinkedProjectSummary.name}
                                    </span>
                                    <Link
                                      href="/tasks"
                                      className="rounded-md border border-amber-200 bg-white px-2 py-0.5 text-[10px] font-semibold text-amber-800 hover:bg-amber-50 print:hidden"
                                    >
                                      Link in Tasks →
                                    </Link>
                                  </div>
                                </td>
                                <td className="px-3 py-3.5">
                                  <span className="inline-block rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                                    Unlinked
                                  </span>
                                </td>
                                <td className="px-3 py-3.5">
                                  <span
                                    title={HEALTH_SCORING_RULES}
                                    className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${healthBadgeClasses(
                                      analytics.unlinkedProjectSummary.healthTier
                                    )}`}
                                  >
                                    {formatHealthLabel(
                                      analytics.unlinkedProjectSummary.healthTier,
                                      analytics.unlinkedProjectSummary.healthScore
                                    )}
                                  </span>
                                </td>
                                <td className="px-3 py-3.5">
                                  <div className="flex items-center gap-2.5">
                                    <div className="h-2 w-24 overflow-hidden rounded-full bg-slate-100">
                                      <div
                                        className="h-full rounded-full bg-amber-500"
                                        style={{
                                          width: `${analytics.unlinkedProjectSummary.completionPercentage}%`,
                                        }}
                                      />
                                    </div>
                                    <span className="font-semibold text-slate-700">
                                      {analytics.unlinkedProjectSummary.completionPercentage}% (
                                      {analytics.unlinkedProjectSummary.completedTasks}/
                                      {analytics.unlinkedProjectSummary.totalTasks})
                                    </span>
                                  </div>
                                </td>
                                <td className="px-3 py-3.5 text-center">
                                  <span className="font-medium text-slate-700">
                                    {analytics.unlinkedProjectSummary.pendingTasks}
                                  </span>
                                  {" / "}
                                  <span
                                    className={
                                      analytics.unlinkedProjectSummary.overdueTasks > 0
                                        ? "font-bold text-rose-600"
                                        : "text-slate-500"
                                    }
                                  >
                                    {analytics.unlinkedProjectSummary.overdueTasks}
                                  </span>
                                </td>
                                <td className="px-3 py-3.5 text-center text-slate-600">
                                  {analytics.unlinkedProjectSummary.meetingsCount} (
                                  {analytics.unlinkedProjectSummary.meetingHours}h)
                                </td>
                                <td className="pl-3 py-3.5 text-center text-slate-600">
                                  <span className="font-medium text-indigo-700">
                                    {analytics.unlinkedProjectSummary.decisionsCount}
                                  </span>{" "}
                                  /{" "}
                                  <span
                                    className={
                                      analytics.unlinkedProjectSummary.highRisksCount > 0
                                        ? "font-bold text-rose-600"
                                        : "text-slate-600"
                                    }
                                  >
                                    {analytics.unlinkedProjectSummary.risksCount}
                                  </span>
                                </td>
                              </tr>
                            )}
                          </tbody>
                          <tfoot>
                            <tr className="border-t-2 border-slate-200 bg-slate-50/80 font-semibold text-slate-800">
                              <td className="py-3 pr-4">
                                Reconciled Workspace Total
                              </td>
                              <td className="px-3 py-3 text-[11px] text-slate-500">
                                {analytics.reconciliation.isReconciled
                                  ? "Matches KPIs"
                                  : "Check filter"}
                              </td>
                              <td className="px-3 py-3">
                                <span
                                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${healthBadgeClasses(
                                    analytics.overallHealthTier
                                  )}`}
                                >
                                  {formatHealthLabel(
                                    analytics.overallHealthTier,
                                    analytics.overallHealthScore
                                  )}
                                </span>
                              </td>
                              <td className="px-3 py-3">
                                {kpis.completionPercentage}% ({kpis.completedTasks}/
                                {analytics.reconciliation.totalTasks})
                              </td>
                              <td className="px-3 py-3 text-center">
                                {analytics.reconciliation.projectLinkedPending +
                                  analytics.reconciliation.unlinkedPending}{" "}
                                /{" "}
                                {analytics.reconciliation.projectLinkedOverdue +
                                  analytics.reconciliation.unlinkedOverdue}
                              </td>
                              <td className="px-3 py-3 text-center">
                                {meetingMetrics.totalMeetings} (
                                {meetingMetrics.totalMeetingHours}h)
                              </td>
                              <td className="pl-3 py-3 text-center">
                                {meetingMetrics.totalDecisions} /{" "}
                                {meetingMetrics.totalRisks}
                              </td>
                            </tr>
                          </tfoot>
                        </table>
                      </div>
                      <p className="mt-3 text-[11px] text-slate-400">
                        Health scoring rule: {HEALTH_SCORING_RULES}
                      </p>
                    </>
                  )}
                </section>
              </>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}
