import {
  differenceInCalendarDays,
  format,
  parseISO,
  startOfWeek,
  subDays,
  subWeeks,
} from "date-fns";

export type ProjectStatus = "active" | "on_hold" | "completed";
export type TaskPriority = "low" | "medium" | "high" | "urgent";
export type TaskStatus = "todo" | "in_progress" | "completed";
export type MeetingStatus = "scheduled" | "completed" | "cancelled";
export type ActionItemStatus = "pending" | "approved" | "dismissed";

export interface ProjectRow {
  id: string;
  name: string;
  description: string;
  status: ProjectStatus | string;
  created_at: string;
}

export interface TaskRow {
  id: string;
  project_id: string | null;
  title: string;
  description: string;
  assigned_to: string | null;
  assignee_name?: string | null;
  priority: TaskPriority | string;
  status: TaskStatus | string;
  due_date: string | null;
  created_at: string;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function resolveTaskAssigneeLabel(
  task: Pick<TaskRow, "assignee_name" | "assigned_to">
): string {
  const named = task.assignee_name?.trim();
  if (named) return named;
  const raw = task.assigned_to?.trim();
  if (!raw) return "Unassigned";
  if (UUID_PATTERN.test(raw)) return `Member (${raw.slice(0, 8)})`;
  return raw;
}

export interface MeetingRow {
  id: string;
  project_id: string | null;
  title: string;
  description: string;
  scheduled_at: string;
  duration_minutes: number;
  status: MeetingStatus | string;
  created_at: string;
}

export interface InsightDecision {
  decision?: string;
  owner?: string | null;
  context?: string | null;
}

export interface InsightRisk {
  risk?: string;
  kind?: "risk" | "blocker" | "question" | string;
  severity?: "low" | "medium" | "high" | string;
  owner?: string | null;
}

export interface InsightRow {
  id: string;
  meeting_id: string;
  project_id: string | null;
  transcript_id: string | null;
  summary: string;
  key_points: unknown[];
  decisions: InsightDecision[];
  risks: InsightRisk[];
  provider: string;
  model: string;
  created_at: string;
}

export interface ActionItemRow {
  id: string;
  insight_id: string;
  meeting_id: string;
  project_id: string | null;
  title: string;
  description: string;
  suggested_owner: string | null;
  priority: TaskPriority | string;
  due_date: string | null;
  status: ActionItemStatus | string;
  task_id: string | null;
  created_at: string;
  approved_at: string | null;
}

export interface TranscriptRow {
  id: string;
  meeting_id: string;
  project_id: string | null;
  word_count: number;
  created_at: string;
}

export type DateRangePreset = "all" | "7d" | "30d" | "90d";

export type HealthTier = "Healthy" | "At Risk" | "Critical" | "No Tasks";

export const HEALTH_SCORING_RULES =
  "Starts at 100%; deducts up to 55 pts by overdue ratio, 12 pts per high-severity risk (max 30 pts), and up to 10 pts for remaining pending backlog. Healthy ≥ 80% with 0 overdue & 0 high risks; At Risk 50–79% or any overdue/high risk; Critical < 50% or ≥ 50% overdue.";

export interface CoreKpis {
  totalProjects: number;
  activeProjects: number;
  onHoldProjects: number;
  completedProjects: number;
  totalTasks: number;
  completedTasks: number;
  pendingTasks: number;
  todoTasks: number;
  inProgressTasks: number;
  overdueTasks: number;
  completionPercentage: number;
}

export interface MeetingOutcomeMetrics {
  totalMeetings: number;
  completedMeetings: number;
  scheduledMeetings: number;
  cancelledMeetings: number;
  totalMeetingMinutes: number;
  totalMeetingHours: number;
  totalTranscripts: number;
  totalTranscriptWords: number;
  totalInsights: number;
  totalDecisions: number;
  totalRisks: number;
  highSeverityRisks: number;
  blockersCount: number;
  actionItemsTotal: number;
  actionItemsApproved: number;
  actionItemsPending: number;
  actionItemsDismissed: number;
  actionConversionRate: number;
}

export interface ProjectReportItem {
  id: string;
  name: string;
  status: string;
  isUnlinkedBucket?: boolean;
  totalTasks: number;
  completedTasks: number;
  inProgressTasks: number;
  todoTasks: number;
  pendingTasks: number;
  overdueTasks: number;
  completionPercentage: number;
  meetingsCount: number;
  meetingHours: number;
  insightsCount: number;
  decisionsCount: number;
  risksCount: number;
  highRisksCount: number;
  pendingActionItems: number;
  healthScore: number | null;
  healthTier: HealthTier;
}

export interface ReconciliationSummary {
  projectLinkedTasks: number;
  unlinkedTasks: number;
  totalTasks: number;
  projectLinkedCompleted: number;
  unlinkedCompleted: number;
  projectLinkedPending: number;
  unlinkedPending: number;
  projectLinkedOverdue: number;
  unlinkedOverdue: number;
  isReconciled: boolean;
}

export interface AssigneeProductivityItem {
  assignee: string;
  isUnassigned: boolean;
  totalTasks: number;
  completedTasks: number;
  inProgressTasks: number;
  todoTasks: number;
  pendingTasks: number;
  overdueTasks: number;
  urgentOrHighPending: number;
  completionRate: number;
}

export interface OverdueTaskItem {
  id: string;
  title: string;
  projectId: string | null;
  projectName: string;
  assignedTo: string;
  priority: string;
  status: string;
  dueDate: string;
  daysOverdue: number;
}

export interface ChartDatum {
  name: string;
  value: number;
  color?: string;
}

export interface WeeklyTrendPoint {
  week: string;
  tasksCreated: number;
  tasksCompleted: number;
  meetingsHeld: number;
}

export interface DeterministicHighlight {
  tone: "positive" | "warning" | "critical" | "info";
  title: string;
  detail: string;
}

export interface AnalyticsBundle {
  kpis: CoreKpis;
  meetingMetrics: MeetingOutcomeMetrics;
  overallHealthScore: number | null;
  overallHealthTier: HealthTier;
  projectBreakdown: ProjectReportItem[];
  unlinkedProjectSummary: ProjectReportItem | null;
  reconciliation: ReconciliationSummary;
  assigneeProductivity: AssigneeProductivityItem[];
  overdueTaskList: OverdueTaskItem[];
  taskStatusChart: ChartDatum[];
  taskPriorityChart: ChartDatum[];
  meetingStatusChart: ChartDatum[];
  weeklyTrend: WeeklyTrendPoint[];
  highlights: DeterministicHighlight[];
}

function normalizeId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeTaskStatus(value: string | null | undefined): TaskStatus {
  const normalized = (value || "todo").trim().toLowerCase();
  if (normalized === "completed") return "completed";
  if (normalized === "in_progress") return "in_progress";
  return "todo";
}

function safeParseDate(value: string | null | undefined): Date | null {
  if (!value || !value.trim()) return null;
  const trimmed = value.trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? parseISO(trimmed)
    : new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function isWithinDateRange(
  value: string | null | undefined,
  cutoff: Date | null
): boolean {
  if (!cutoff) return true;
  const d = safeParseDate(value);
  if (!d) return false;
  return d >= cutoff;
}

function getCutoffDate(range: DateRangePreset, now: Date): Date | null {
  switch (range) {
    case "7d":
      return subDays(now, 7);
    case "30d":
      return subDays(now, 30);
    case "90d":
      return subDays(now, 90);
    case "all":
    default:
      return null;
  }
}

function startOfTodayLocal(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/**
 * Compute deterministic health score (0-100, or null when no tasks and no high risks)
 * using identical rules for both Workspace Health and Project Health.
 */
export function computeHealth(params: {
  totalTasks: number;
  pendingTasks: number;
  completionPercentage: number;
  overdueTasks: number;
  highRisksCount: number;
  projectStatus: string;
}): { score: number | null; tier: HealthTier } {
  const {
    totalTasks,
    pendingTasks,
    completionPercentage,
    overdueTasks,
    highRisksCount,
    projectStatus,
  } = params;

  const normalizedStatus = (projectStatus || "active").trim().toLowerCase();

  if (
    normalizedStatus === "completed" &&
    pendingTasks === 0 &&
    highRisksCount === 0
  ) {
    return { score: 100, tier: "Healthy" };
  }

  if (totalTasks === 0) {
    if (highRisksCount > 0) {
      const riskOnlyScore = Math.max(40, 100 - Math.min(40, highRisksCount * 15));
      return { score: riskOnlyScore, tier: "At Risk" };
    }
    return { score: null, tier: "No Tasks" };
  }

  const overdueRatio = overdueTasks / totalTasks;
  const overduePenalty = Math.min(55, Math.round(overdueRatio * 80));
  const riskPenalty = Math.min(30, highRisksCount * 12);
  const backlogDrag = Math.round(((100 - completionPercentage) / 100) * 10);
  const score = Math.max(
    0,
    Math.min(100, 100 - overduePenalty - riskPenalty - backlogDrag)
  );

  let tier: HealthTier = "Healthy";
  if (score < 50 || overdueRatio >= 0.5) {
    tier = "Critical";
  } else if (score < 80 || overdueTasks > 0 || highRisksCount > 0) {
    tier = "At Risk";
  }

  return { score, tier };
}

function buildBucketMetrics(params: {
  id: string;
  name: string;
  status: string;
  isUnlinkedBucket?: boolean;
  tasks: TaskRow[];
  meetings: MeetingRow[];
  insights: InsightRow[];
  actionItems: ActionItemRow[];
  today: Date;
}): ProjectReportItem {
  const {
    id,
    name,
    status,
    isUnlinkedBucket = false,
    tasks,
    meetings,
    insights,
    actionItems,
    today,
  } = params;

  const totalTasks = tasks.length;
  let completedTasks = 0;
  let inProgressTasks = 0;
  let todoTasks = 0;
  let overdueTasks = 0;

  for (const t of tasks) {
    const taskStatus = normalizeTaskStatus(t.status);
    if (taskStatus === "completed") {
      completedTasks += 1;
    } else {
      if (taskStatus === "in_progress") inProgressTasks += 1;
      else todoTasks += 1;

      const due = safeParseDate(t.due_date);
      if (due && startOfTodayLocal(due) < today) {
        overdueTasks += 1;
      }
    }
  }

  const pendingTasks = totalTasks - completedTasks;
  const completionPercentage =
    totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

  const meetingMinutes = meetings.reduce(
    (sum, m) => sum + (Number(m.duration_minutes) || 0),
    0
  );

  let decisionsCount = 0;
  let risksCount = 0;
  let highRisksCount = 0;
  for (const ins of insights) {
    decisionsCount += Array.isArray(ins.decisions) ? ins.decisions.length : 0;
    const risks = Array.isArray(ins.risks) ? ins.risks : [];
    risksCount += risks.length;
    highRisksCount += risks.filter(
      (r) => String(r?.severity || "").toLowerCase() === "high"
    ).length;
  }

  const health = computeHealth({
    totalTasks,
    pendingTasks,
    completionPercentage,
    overdueTasks,
    highRisksCount,
    projectStatus: status,
  });

  return {
    id,
    name,
    status,
    isUnlinkedBucket,
    totalTasks,
    completedTasks,
    inProgressTasks,
    todoTasks,
    pendingTasks,
    overdueTasks,
    completionPercentage,
    meetingsCount: meetings.length,
    meetingHours: Math.round((meetingMinutes / 60) * 10) / 10,
    insightsCount: insights.length,
    decisionsCount,
    risksCount,
    highRisksCount,
    pendingActionItems: actionItems.filter(
      (a) => String(a.status || "").toLowerCase() === "pending"
    ).length,
    healthScore: health.score,
    healthTier: health.tier,
  };
}

export function computeWorkspaceAnalytics(input: {
  projects: ProjectRow[];
  tasks: TaskRow[];
  meetings: MeetingRow[];
  insights: InsightRow[];
  actionItems: ActionItemRow[];
  transcripts: TranscriptRow[];
  selectedProjectId: string;
  dateRange: DateRangePreset;
  searchQuery: string;
  now?: Date;
}): AnalyticsBundle {
  const now = input.now ?? new Date();
  const today = startOfTodayLocal(now);
  const cutoff = getCutoffDate(input.dateRange, now);
  const query = input.searchQuery.trim().toLowerCase();
  const scopedProjectId = normalizeId(input.selectedProjectId);

  const projectMap = new Map<string, ProjectRow>();
  for (const p of input.projects) {
    const pid = normalizeId(p.id);
    if (pid) projectMap.set(pid, p);
  }

  const meetingProjectMap = new Map<string, string | null>();
  for (const m of input.meetings) {
    const mid = normalizeId(m.id);
    if (mid) meetingProjectMap.set(mid, normalizeId(m.project_id));
  }

  const resolveProjectKey = (
    directProjectId: string | null | undefined,
    meetingId?: string | null | undefined
  ): string | null => {
    const direct = normalizeId(directProjectId);
    if (direct && projectMap.has(direct)) return direct;
    if (meetingId) {
      const fromMeeting = meetingProjectMap.get(normalizeId(meetingId) || "");
      if (fromMeeting && projectMap.has(fromMeeting)) return fromMeeting;
    }
    return null;
  };

  const filteredTasks = input.tasks.filter((t) => {
    const taskProjId = normalizeId(t.project_id);
    if (scopedProjectId && taskProjId !== scopedProjectId) return false;
    if (!isWithinDateRange(t.created_at, cutoff)) return false;
    if (query) {
      const projName = (taskProjId && projectMap.get(taskProjId)?.name) || "";
      const hay = `${t.title} ${t.description} ${t.assigned_to || ""} ${projName}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  const filteredMeetings = input.meetings.filter((m) => {
    const meetingProjId = normalizeId(m.project_id);
    if (scopedProjectId && meetingProjId !== scopedProjectId) return false;
    if (!isWithinDateRange(m.scheduled_at || m.created_at, cutoff)) return false;
    if (query) {
      const projName =
        (meetingProjId && projectMap.get(meetingProjId)?.name) || "";
      const hay = `${m.title} ${m.description} ${projName}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  const filteredInsights = input.insights.filter((ins) => {
    const resolvedProjectId = resolveProjectKey(ins.project_id, ins.meeting_id);
    if (scopedProjectId && resolvedProjectId !== scopedProjectId) return false;
    if (!isWithinDateRange(ins.created_at, cutoff)) return false;
    if (query) {
      const hay = `${ins.summary}`.toLowerCase();
      const mid = normalizeId(ins.meeting_id);
      if (
        !hay.includes(query) &&
        filteredMeetings.every((m) => normalizeId(m.id) !== mid)
      ) {
        return false;
      }
    }
    return true;
  });

  const filteredActionItems = input.actionItems.filter((ai) => {
    const resolvedProjectId = resolveProjectKey(ai.project_id, ai.meeting_id);
    if (scopedProjectId && resolvedProjectId !== scopedProjectId) return false;
    if (!isWithinDateRange(ai.created_at, cutoff)) return false;
    if (query) {
      const hay = `${ai.title} ${ai.description} ${ai.suggested_owner || ""}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  const filteredTranscripts = input.transcripts.filter((tr) => {
    const resolvedProjectId = resolveProjectKey(tr.project_id, tr.meeting_id);
    if (scopedProjectId && resolvedProjectId !== scopedProjectId) return false;
    if (!isWithinDateRange(tr.created_at, cutoff)) return false;
    return true;
  });

  const matchedProjectIdsFromItems = new Set<string>();
  if (query) {
    for (const t of filteredTasks) {
      const pid = normalizeId(t.project_id);
      if (pid) matchedProjectIdsFromItems.add(pid);
    }
    for (const m of filteredMeetings) {
      const pid = normalizeId(m.project_id);
      if (pid) matchedProjectIdsFromItems.add(pid);
    }
  }

  const filteredProjects = input.projects.filter((p) => {
    const pid = normalizeId(p.id);
    if (scopedProjectId && pid !== scopedProjectId) return false;
    if (query) {
      const matchesSelf =
        p.name.toLowerCase().includes(query) ||
        (p.description || "").toLowerCase().includes(query);
      if (!matchesSelf && !(pid && matchedProjectIdsFromItems.has(pid))) {
        return false;
      }
    }
    return true;
  });

  const filteredProjectIds = new Set(
    filteredProjects.map((p) => normalizeId(p.id)).filter((id): id is string => Boolean(id))
  );

  // Core Project KPIs
  const totalProjects = filteredProjects.length;
  const activeProjects = filteredProjects.filter(
    (p) => String(p.status || "").toLowerCase() === "active"
  ).length;
  const onHoldProjects = filteredProjects.filter(
    (p) => String(p.status || "").toLowerCase() === "on_hold"
  ).length;
  const completedProjects = filteredProjects.filter(
    (p) => String(p.status || "").toLowerCase() === "completed"
  ).length;

  // Core Task KPIs
  const totalTasks = filteredTasks.length;
  let completedTasks = 0;
  let todoTasks = 0;
  let inProgressTasks = 0;
  let overdueTasks = 0;

  const priorityCounts: Record<string, number> = {
    urgent: 0,
    high: 0,
    medium: 0,
    low: 0,
  };

  const overdueTaskList: OverdueTaskItem[] = [];

  for (const t of filteredTasks) {
    const status = normalizeTaskStatus(t.status);
    const priority = (t.priority || "medium").trim().toLowerCase();
    priorityCounts[priority] = (priorityCounts[priority] || 0) + 1;

    if (status === "completed") {
      completedTasks += 1;
    } else {
      if (status === "in_progress") inProgressTasks += 1;
      else todoTasks += 1;

      const due = safeParseDate(t.due_date);
      if (due) {
        const dueDay = startOfTodayLocal(due);
        if (dueDay < today) {
          overdueTasks += 1;
          const daysOverdue = differenceInCalendarDays(today, dueDay);
          const pid = normalizeId(t.project_id);
          overdueTaskList.push({
            id: t.id,
            title: t.title,
            projectId: t.project_id,
            projectName:
              (pid && projectMap.get(pid)?.name) || "No Project Assigned",
            assignedTo: resolveTaskAssigneeLabel(t),
            priority,
            status,
            dueDate: t.due_date || "",
            daysOverdue,
          });
        }
      }
    }
  }

  overdueTaskList.sort((a, b) => b.daysOverdue - a.daysOverdue);
  const pendingTasks = todoTasks + inProgressTasks;
  const completionPercentage =
    totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

  // Meeting & AI Outcomes Metrics
  const totalMeetings = filteredMeetings.length;
  const completedMeetings = filteredMeetings.filter(
    (m) => String(m.status || "").toLowerCase() === "completed"
  ).length;
  const scheduledMeetings = filteredMeetings.filter(
    (m) => String(m.status || "").toLowerCase() === "scheduled"
  ).length;
  const cancelledMeetings = filteredMeetings.filter(
    (m) => String(m.status || "").toLowerCase() === "cancelled"
  ).length;
  const totalMeetingMinutes = filteredMeetings.reduce(
    (sum, m) => sum + (Number(m.duration_minutes) || 0),
    0
  );
  const totalMeetingHours = Math.round((totalMeetingMinutes / 60) * 10) / 10;

  let totalDecisions = 0;
  let totalRisks = 0;
  let highSeverityRisks = 0;
  let blockersCount = 0;

  for (const ins of filteredInsights) {
    const decisions = Array.isArray(ins.decisions) ? ins.decisions : [];
    const risks = Array.isArray(ins.risks) ? ins.risks : [];
    totalDecisions += decisions.length;
    totalRisks += risks.length;
    for (const r of risks) {
      if (String(r?.severity || "").toLowerCase() === "high") {
        highSeverityRisks += 1;
      }
      if (String(r?.kind || "").toLowerCase() === "blocker") {
        blockersCount += 1;
      }
    }
  }

  const actionItemsTotal = filteredActionItems.length;
  const actionItemsApproved = filteredActionItems.filter(
    (a) => String(a.status || "").toLowerCase() === "approved"
  ).length;
  const actionItemsPending = filteredActionItems.filter(
    (a) => String(a.status || "").toLowerCase() === "pending"
  ).length;
  const actionItemsDismissed = filteredActionItems.filter(
    (a) => String(a.status || "").toLowerCase() === "dismissed"
  ).length;
  const decidedActionItems = actionItemsApproved + actionItemsDismissed;
  const actionConversionRate =
    decidedActionItems > 0
      ? Math.round((actionItemsApproved / decidedActionItems) * 100)
      : actionItemsTotal > 0
      ? Math.round((actionItemsApproved / actionItemsTotal) * 100)
      : 0;

  const meetingMetrics: MeetingOutcomeMetrics = {
    totalMeetings,
    completedMeetings,
    scheduledMeetings,
    cancelledMeetings,
    totalMeetingMinutes,
    totalMeetingHours,
    totalTranscripts: filteredTranscripts.length,
    totalTranscriptWords: filteredTranscripts.reduce(
      (sum, tr) => sum + (Number(tr.word_count) || 0),
      0
    ),
    totalInsights: filteredInsights.length,
    totalDecisions,
    totalRisks,
    highSeverityRisks,
    blockersCount,
    actionItemsTotal,
    actionItemsApproved,
    actionItemsPending,
    actionItemsDismissed,
    actionConversionRate,
  };

  // Per-Project Breakdown (strictly using exact project_id foreign key)
  const projectBreakdown: ProjectReportItem[] = filteredProjects.map((proj) => {
    const pid = normalizeId(proj.id);
    const projTasks = filteredTasks.filter((t) => normalizeId(t.project_id) === pid);
    const projMeetings = filteredMeetings.filter(
      (m) => normalizeId(m.project_id) === pid
    );
    const projInsights = filteredInsights.filter(
      (ins) => resolveProjectKey(ins.project_id, ins.meeting_id) === pid
    );
    const projActions = filteredActionItems.filter(
      (ai) => resolveProjectKey(ai.project_id, ai.meeting_id) === pid
    );

    return buildBucketMetrics({
      id: proj.id,
      name: proj.name,
      status: proj.status,
      tasks: projTasks,
      meetings: projMeetings,
      insights: projInsights,
      actionItems: projActions,
      today,
    });
  });

  projectBreakdown.sort((a, b) => {
    if (b.overdueTasks !== a.overdueTasks) return b.overdueTasks - a.overdueTasks;
    return b.totalTasks - a.totalTasks;
  });

  // Unlinked / No-Project Bucket (tasks, meetings, insights with missing or unknown project_id)
  const unlinkedTasks = filteredTasks.filter((t) => {
    const pid = normalizeId(t.project_id);
    return !pid || !filteredProjectIds.has(pid);
  });
  const unlinkedMeetings = filteredMeetings.filter((m) => {
    const pid = normalizeId(m.project_id);
    return !pid || !filteredProjectIds.has(pid);
  });
  const unlinkedInsights = filteredInsights.filter((ins) => {
    const pid = resolveProjectKey(ins.project_id, ins.meeting_id);
    return !pid || !filteredProjectIds.has(pid);
  });
  const unlinkedActionItems = filteredActionItems.filter((ai) => {
    const pid = resolveProjectKey(ai.project_id, ai.meeting_id);
    return !pid || !filteredProjectIds.has(pid);
  });

  const hasUnlinkedRecords =
    unlinkedTasks.length > 0 ||
    unlinkedMeetings.length > 0 ||
    unlinkedInsights.length > 0 ||
    unlinkedActionItems.length > 0;

  const unlinkedProjectSummary = hasUnlinkedRecords
    ? buildBucketMetrics({
        id: "__unassigned__",
        name: "No Project Assigned",
        status: "unlinked",
        isUnlinkedBucket: true,
        tasks: unlinkedTasks,
        meetings: unlinkedMeetings,
        insights: unlinkedInsights,
        actionItems: unlinkedActionItems,
        today,
      })
    : null;

  // Reconciliation check between project-level rows + unlinked bucket and workspace totals
  const projectLinkedTasks = projectBreakdown.reduce(
    (sum, p) => sum + p.totalTasks,
    0
  );
  const projectLinkedCompleted = projectBreakdown.reduce(
    (sum, p) => sum + p.completedTasks,
    0
  );
  const projectLinkedPending = projectBreakdown.reduce(
    (sum, p) => sum + p.pendingTasks,
    0
  );
  const projectLinkedOverdue = projectBreakdown.reduce(
    (sum, p) => sum + p.overdueTasks,
    0
  );
  const unlinkedTaskCount = unlinkedProjectSummary?.totalTasks ?? 0;
  const unlinkedCompletedCount = unlinkedProjectSummary?.completedTasks ?? 0;
  const unlinkedPendingCount = unlinkedProjectSummary?.pendingTasks ?? 0;
  const unlinkedOverdueCount = unlinkedProjectSummary?.overdueTasks ?? 0;

  const reconciliation: ReconciliationSummary = {
    projectLinkedTasks,
    unlinkedTasks: unlinkedTaskCount,
    totalTasks: projectLinkedTasks + unlinkedTaskCount,
    projectLinkedCompleted,
    unlinkedCompleted: unlinkedCompletedCount,
    projectLinkedPending,
    unlinkedPending: unlinkedPendingCount,
    projectLinkedOverdue,
    unlinkedOverdue: unlinkedOverdueCount,
    isReconciled:
      projectLinkedTasks + unlinkedTaskCount === totalTasks &&
      projectLinkedCompleted + unlinkedCompletedCount === completedTasks &&
      projectLinkedPending + unlinkedPendingCount === pendingTasks &&
      projectLinkedOverdue + unlinkedOverdueCount === overdueTasks,
  };

  // Assignee / Team Productivity Breakdown
  const assigneeMap = new Map<string, AssigneeProductivityItem>();
  for (const t of filteredTasks) {
    const hasAssignee = Boolean(t.assignee_name?.trim() || t.assigned_to?.trim());
    const key = resolveTaskAssigneeLabel(t);
    if (!assigneeMap.has(key)) {
      assigneeMap.set(key, {
        assignee: key,
        isUnassigned: !hasAssignee,
        totalTasks: 0,
        completedTasks: 0,
        inProgressTasks: 0,
        todoTasks: 0,
        pendingTasks: 0,
        overdueTasks: 0,
        urgentOrHighPending: 0,
        completionRate: 0,
      });
    }
    const bucket = assigneeMap.get(key)!;
    bucket.totalTasks += 1;
    const status = normalizeTaskStatus(t.status);
    if (status === "completed") {
      bucket.completedTasks += 1;
    } else {
      bucket.pendingTasks += 1;
      if (status === "in_progress") bucket.inProgressTasks += 1;
      else bucket.todoTasks += 1;

      const priority = (t.priority || "medium").trim().toLowerCase();
      if (priority === "urgent" || priority === "high") {
        bucket.urgentOrHighPending += 1;
      }
      const due = safeParseDate(t.due_date);
      if (due && startOfTodayLocal(due) < today) {
        bucket.overdueTasks += 1;
      }
    }
  }

  const assigneeProductivity = Array.from(assigneeMap.values())
    .map((item) => ({
      ...item,
      completionRate:
        item.totalTasks > 0
          ? Math.round((item.completedTasks / item.totalTasks) * 100)
          : 0,
    }))
    .sort((a, b) => {
      if (a.isUnassigned !== b.isUnassigned) return a.isUnassigned ? 1 : -1;
      return b.totalTasks - a.totalTasks;
    });

  // Overall Health (identical computeHealth rules as project health)
  const overallHealth = computeHealth({
    totalTasks,
    pendingTasks,
    completionPercentage,
    overdueTasks,
    highRisksCount: highSeverityRisks,
    projectStatus:
      totalProjects > 0 && completedProjects === totalProjects
        ? "completed"
        : "active",
  });

  // Charts
  const taskStatusChart: ChartDatum[] = [
    { name: "Completed", value: completedTasks, color: "#10b981" },
    { name: "In Progress", value: inProgressTasks, color: "#6366f1" },
    { name: "To Do", value: todoTasks, color: "#f59e0b" },
  ];

  const taskPriorityChart: ChartDatum[] = [
    { name: "Urgent", value: priorityCounts.urgent || 0, color: "#ef4444" },
    { name: "High", value: priorityCounts.high || 0, color: "#f97316" },
    { name: "Medium", value: priorityCounts.medium || 0, color: "#6366f1" },
    { name: "Low", value: priorityCounts.low || 0, color: "#94a3b8" },
  ];

  const meetingStatusChart: ChartDatum[] = [
    { name: "Completed", value: completedMeetings, color: "#10b981" },
    { name: "Scheduled", value: scheduledMeetings, color: "#6366f1" },
    { name: "Cancelled", value: cancelledMeetings, color: "#94a3b8" },
  ];

  // Weekly Trend (last 8 weeks)
  const currentWeekStart = startOfWeek(now, { weekStartsOn: 1 });
  const weekBuckets: {
    start: Date;
    label: string;
    tasksCreated: number;
    tasksCompleted: number;
    meetingsHeld: number;
  }[] = [];
  for (let i = 7; i >= 0; i--) {
    const start = subWeeks(currentWeekStart, i);
    weekBuckets.push({
      start,
      label: format(start, "MMM d"),
      tasksCreated: 0,
      tasksCompleted: 0,
      meetingsHeld: 0,
    });
  }

  for (const t of filteredTasks) {
    const created = safeParseDate(t.created_at);
    if (!created) continue;
    const wk = startOfWeek(created, { weekStartsOn: 1 }).getTime();
    const bucket = weekBuckets.find((b) => b.start.getTime() === wk);
    if (bucket) {
      bucket.tasksCreated += 1;
      if (normalizeTaskStatus(t.status) === "completed") {
        bucket.tasksCompleted += 1;
      }
    }
  }

  for (const m of filteredMeetings) {
    const dt = safeParseDate(m.scheduled_at || m.created_at);
    if (!dt) continue;
    const wk = startOfWeek(dt, { weekStartsOn: 1 }).getTime();
    const bucket = weekBuckets.find((b) => b.start.getTime() === wk);
    if (bucket) {
      bucket.meetingsHeld += 1;
    }
  }

  const weeklyTrend: WeeklyTrendPoint[] = weekBuckets.map(
    ({ label, tasksCreated, tasksCompleted, meetingsHeld }) => ({
      week: label,
      tasksCreated,
      tasksCompleted,
      meetingsHeld,
    })
  );

  // Deterministic Smart Highlights
  const highlights = generateDeterministicHighlights({
    kpis: {
      totalProjects,
      activeProjects,
      onHoldProjects,
      completedProjects,
      totalTasks,
      completedTasks,
      pendingTasks,
      todoTasks,
      inProgressTasks,
      overdueTasks,
      completionPercentage,
    },
    meetingMetrics,
    projectBreakdown,
    unlinkedProjectSummary,
    overdueTaskList,
  });

  return {
    kpis: {
      totalProjects,
      activeProjects,
      onHoldProjects,
      completedProjects,
      totalTasks,
      completedTasks,
      pendingTasks,
      todoTasks,
      inProgressTasks,
      overdueTasks,
      completionPercentage,
    },
    meetingMetrics,
    overallHealthScore: overallHealth.score,
    overallHealthTier: overallHealth.tier,
    projectBreakdown,
    unlinkedProjectSummary,
    reconciliation,
    assigneeProductivity,
    overdueTaskList,
    taskStatusChart,
    taskPriorityChart,
    meetingStatusChart,
    weeklyTrend,
    highlights,
  };
}

function generateDeterministicHighlights(params: {
  kpis: CoreKpis;
  meetingMetrics: MeetingOutcomeMetrics;
  projectBreakdown: ProjectReportItem[];
  unlinkedProjectSummary: ProjectReportItem | null;
  overdueTaskList: OverdueTaskItem[];
}): DeterministicHighlight[] {
  const {
    kpis,
    meetingMetrics,
    projectBreakdown,
    unlinkedProjectSummary,
    overdueTaskList,
  } = params;
  const notes: DeterministicHighlight[] = [];

  if (
    kpis.totalProjects === 0 &&
    kpis.totalTasks === 0 &&
    meetingMetrics.totalMeetings === 0
  ) {
    notes.push({
      tone: "info",
      title: "Workspace ready for data",
      detail:
        "Create projects, tasks, or meetings in your workspace to unlock live completion velocity, delay detection, and project health scoring.",
    });
    return notes;
  }

  if (kpis.totalTasks > 0) {
    if (kpis.completionPercentage >= 75) {
      notes.push({
        tone: "positive",
        title: `Strong task execution (${kpis.completionPercentage}% complete)`,
        detail: `${kpis.completedTasks} of ${kpis.totalTasks} tasks are completed across your workspace.`,
      });
    } else if (kpis.completionPercentage >= 40) {
      notes.push({
        tone: "info",
        title: `Steady progress (${kpis.completionPercentage}% complete)`,
        detail: `${kpis.completedTasks} tasks finished and ${kpis.pendingTasks} remaining (${kpis.inProgressTasks} in progress, ${kpis.todoTasks} to do).`,
      });
    } else {
      notes.push({
        tone: "warning",
        title: `Early execution stage (${kpis.completionPercentage}% complete)`,
        detail: `${kpis.pendingTasks} of ${kpis.totalTasks} tasks are still pending completion.`,
      });
    }
  }

  if (unlinkedProjectSummary && unlinkedProjectSummary.totalTasks > 0) {
    notes.push({
      tone: "info",
      title: `${unlinkedProjectSummary.totalTasks} task${
        unlinkedProjectSummary.totalTasks === 1 ? " is" : "s are"
      } not linked to a project`,
      detail:
        "Tasks without a project_id are tracked in the No Project Assigned bucket so workspace and matrix totals reconcile cleanly. Assign a project in Tasks to roll them into project health.",
    });
  }

  if (kpis.overdueTasks > 0) {
    const worst = overdueTaskList[0];
    notes.push({
      tone: "critical",
      title: `${kpis.overdueTasks} overdue task${
        kpis.overdueTasks === 1 ? "" : "s"
      } detected`,
      detail: worst
        ? `Most delayed: "${worst.title}" (${worst.projectName}) is ${worst.daysOverdue} day${
            worst.daysOverdue === 1 ? "" : "s"
          } past its due date.`
        : "Review overdue deadlines in the Delays & Risk Radar below.",
    });
  } else if (kpis.totalTasks > 0) {
    notes.push({
      tone: "positive",
      title: "Zero overdue tasks",
      detail: "All pending tasks with due dates are currently on schedule.",
    });
  }

  const atRiskProjects = projectBreakdown.filter(
    (p) => p.healthTier === "Critical" || p.healthTier === "At Risk"
  );
  if (atRiskProjects.length > 0) {
    const names = atRiskProjects
      .slice(0, 3)
      .map((p) =>
        p.healthScore !== null ? `${p.name} (${p.healthScore}%)` : p.name
      )
      .join(", ");
    notes.push({
      tone: "warning",
      title: `${atRiskProjects.length} project${
        atRiskProjects.length === 1 ? "" : "s"
      } need attention`,
      detail: `Projects flagged At Risk or Critical: ${names}.`,
    });
  }

  if (meetingMetrics.totalInsights > 0 || meetingMetrics.actionItemsTotal > 0) {
    notes.push({
      tone: "info",
      title: `Meeting-to-execution impact (${meetingMetrics.totalDecisions} decisions tracked)`,
      detail: `${meetingMetrics.actionItemsApproved} of ${meetingMetrics.actionItemsTotal} AI action items approved into tasks (${meetingMetrics.actionItemsPending} pending review, ${meetingMetrics.highSeverityRisks} high-severity risks).`,
    });
  }

  return notes;
}

function escapeCsvCell(value: string | number | null | undefined): string {
  const str = String(value ?? "");
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatHealthLabel(
  tier: HealthTier,
  score: number | null
): string {
  if (score === null) return tier;
  return `${tier} (${score}%)`;
}

export function buildAnalyticsCsv(bundle: AnalyticsBundle): string {
  const lines: string[] = [];

  lines.push("SECTION,METRIC,VALUE");
  lines.push(`Overview,Total Projects,${bundle.kpis.totalProjects}`);
  lines.push(`Overview,Active Projects,${bundle.kpis.activeProjects}`);
  lines.push(`Overview,On Hold Projects,${bundle.kpis.onHoldProjects}`);
  lines.push(`Overview,Completed Projects,${bundle.kpis.completedProjects}`);
  lines.push(`Tasks,Total Tasks,${bundle.kpis.totalTasks}`);
  lines.push(`Tasks,Completed Tasks,${bundle.kpis.completedTasks}`);
  lines.push(`Tasks,Pending Tasks,${bundle.kpis.pendingTasks}`);
  lines.push(`Tasks,Overdue Tasks,${bundle.kpis.overdueTasks}`);
  lines.push(`Tasks,Overall Completion %,${bundle.kpis.completionPercentage}%`);
  lines.push(
    `Health,Overall Health Score,${escapeCsvCell(
      formatHealthLabel(bundle.overallHealthTier, bundle.overallHealthScore)
    )}`
  );
  lines.push(`Meetings,Total Meetings,${bundle.meetingMetrics.totalMeetings}`);
  lines.push(
    `Meetings,Total Meeting Hours,${bundle.meetingMetrics.totalMeetingHours}`
  );
  lines.push(
    `Meetings,Decisions Extracted,${bundle.meetingMetrics.totalDecisions}`
  );
  lines.push(
    `Meetings,Risks & Blockers,${bundle.meetingMetrics.totalRisks}`
  );
  lines.push(
    `Meetings,AI Action Items Approved,${bundle.meetingMetrics.actionItemsApproved}`
  );
  lines.push(
    `Meetings,AI Action Items Pending,${bundle.meetingMetrics.actionItemsPending}`
  );
  lines.push("");

  lines.push(
    "PROJECT,STATUS,HEALTH_TIER,HEALTH_SCORE,TOTAL_TASKS,COMPLETED_TASKS,PENDING_TASKS,OVERDUE_TASKS,COMPLETION_PCT,MEETINGS,MEETING_HOURS,DECISIONS,RISKS"
  );

  const rowsToExport = bundle.unlinkedProjectSummary
    ? [...bundle.projectBreakdown, bundle.unlinkedProjectSummary]
    : bundle.projectBreakdown;

  for (const p of rowsToExport) {
    lines.push(
      [
        escapeCsvCell(p.name),
        escapeCsvCell(p.status),
        escapeCsvCell(p.healthTier),
        p.healthScore !== null ? `${p.healthScore}%` : "N/A",
        p.totalTasks,
        p.completedTasks,
        p.pendingTasks,
        p.overdueTasks,
        `${p.completionPercentage}%`,
        p.meetingsCount,
        p.meetingHours,
        p.decisionsCount,
        p.risksCount,
      ].join(",")
    );
  }

  return lines.join("\n");
}
