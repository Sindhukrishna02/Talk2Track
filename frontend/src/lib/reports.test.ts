import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAnalyticsCsv,
  computeWorkspaceAnalytics,
  formatHealthLabel,
  ProjectRow,
  TaskRow,
} from "./reports";

const NOW = new Date("2026-12-16T12:00:00Z");

function makeProject(overrides: Partial<ProjectRow> & { id: string; name: string }): ProjectRow {
  return {
    description: "",
    status: "active",
    created_at: "2026-12-01T10:00:00Z",
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskRow> & { id: string; title: string }): TaskRow {
  return {
    project_id: null,
    description: "",
    assigned_to: null,
    priority: "medium",
    status: "todo",
    due_date: null,
    created_at: "2026-12-05T10:00:00Z",
    ...overrides,
  };
}

test("project with three pending tasks reconciles workspace and project health identically", () => {
  const projects = [makeProject({ id: "p1", name: "Core Platform" })];
  const tasks = [
    makeTask({ id: "t1", project_id: "p1", title: "Task 1", status: "todo", due_date: "2026-12-20" }),
    makeTask({ id: "t2", project_id: "p1", title: "Task 2", status: "in_progress", due_date: "2026-12-22" }),
    makeTask({ id: "t3", project_id: "p1", title: "Task 3", status: "todo" }),
  ];

  const bundle = computeWorkspaceAnalytics({
    projects,
    tasks,
    meetings: [],
    insights: [],
    actionItems: [],
    transcripts: [],
    selectedProjectId: "",
    dateRange: "all",
    searchQuery: "",
    now: NOW,
  });

  assert.equal(bundle.kpis.totalProjects, 1);
  assert.equal(bundle.kpis.totalTasks, 3);
  assert.equal(bundle.kpis.completedTasks, 0);
  assert.equal(bundle.kpis.pendingTasks, 3);
  assert.equal(bundle.kpis.todoTasks, 2);
  assert.equal(bundle.kpis.inProgressTasks, 1);
  assert.equal(bundle.kpis.overdueTasks, 0);
  assert.equal(bundle.kpis.completionPercentage, 0);

  assert.equal(bundle.projectBreakdown.length, 1);
  const proj = bundle.projectBreakdown[0];
  assert.equal(proj.totalTasks, 3);
  assert.equal(proj.completedTasks, 0);
  assert.equal(proj.pendingTasks, 3);
  assert.equal(proj.overdueTasks, 0);

  // Workspace health and single-project health use the exact same rules
  assert.equal(bundle.overallHealthScore, proj.healthScore);
  assert.equal(bundle.overallHealthTier, proj.healthTier);
  assert.equal(proj.healthTier, "Healthy");
  assert.equal(proj.healthScore, 90);

  assert.equal(bundle.unlinkedProjectSummary, null);
  assert.equal(bundle.reconciliation.isReconciled, true);
  assert.equal(bundle.reconciliation.projectLinkedTasks, 3);
  assert.equal(bundle.reconciliation.unlinkedTasks, 0);
});

test("project with completed tasks reports 100% completion and Healthy score", () => {
  const projects = [makeProject({ id: "p1", name: "Website Launch", status: "completed" })];
  const tasks = [
    makeTask({ id: "t1", project_id: "p1", title: "Design", status: "completed", assigned_to: "Alice" }),
    makeTask({ id: "t2", project_id: "p1", title: "Deploy", status: "completed", assigned_to: "Bob" }),
  ];

  const bundle = computeWorkspaceAnalytics({
    projects,
    tasks,
    meetings: [],
    insights: [],
    actionItems: [],
    transcripts: [],
    selectedProjectId: "",
    dateRange: "all",
    searchQuery: "",
    now: NOW,
  });

  assert.equal(bundle.kpis.completedProjects, 1);
  assert.equal(bundle.kpis.totalTasks, 2);
  assert.equal(bundle.kpis.completedTasks, 2);
  assert.equal(bundle.kpis.pendingTasks, 0);
  assert.equal(bundle.kpis.completionPercentage, 100);
  assert.equal(bundle.overallHealthScore, 100);
  assert.equal(bundle.overallHealthTier, "Healthy");
  assert.equal(bundle.projectBreakdown[0].healthScore, 100);
  assert.equal(bundle.projectBreakdown[0].healthTier, "Healthy");
  assert.equal(bundle.reconciliation.isReconciled, true);
});

test("tasks with missing project_id are not assigned to unrelated projects and still reconcile", () => {
  const projects = [makeProject({ id: "p1", name: "Alpha" })];
  const tasks = [
    makeTask({ id: "t1", project_id: null, title: "Unlinked 1", status: "todo" }),
    makeTask({ id: "t2", project_id: null, title: "Unlinked 2", status: "in_progress" }),
    makeTask({ id: "t3", project_id: null, title: "Unlinked 3", status: "todo", due_date: "2026-12-10" }),
  ];

  const bundle = computeWorkspaceAnalytics({
    projects,
    tasks,
    meetings: [],
    insights: [],
    actionItems: [],
    transcripts: [],
    selectedProjectId: "",
    dateRange: "all",
    searchQuery: "",
    now: NOW,
  });

  // Alpha must remain 0/0 without inventing project_id links
  assert.equal(bundle.projectBreakdown.length, 1);
  const alpha = bundle.projectBreakdown[0];
  assert.equal(alpha.totalTasks, 0);
  assert.equal(alpha.completedTasks, 0);
  assert.equal(alpha.pendingTasks, 0);
  assert.equal(alpha.healthTier, "No Tasks");
  assert.equal(alpha.healthScore, null);
  assert.equal(formatHealthLabel(alpha.healthTier, alpha.healthScore), "No Tasks");

  // Unlinked tasks are accounted for in unlinkedProjectSummary and reconciliation
  assert.ok(bundle.unlinkedProjectSummary);
  assert.equal(bundle.unlinkedProjectSummary.totalTasks, 3);
  assert.equal(bundle.unlinkedProjectSummary.pendingTasks, 3);
  assert.equal(bundle.unlinkedProjectSummary.overdueTasks, 1);

  assert.equal(bundle.kpis.totalTasks, 3);
  assert.equal(bundle.kpis.pendingTasks, 3);
  assert.equal(bundle.kpis.overdueTasks, 1);
  assert.equal(bundle.reconciliation.isReconciled, true);
  assert.equal(bundle.reconciliation.projectLinkedTasks, 0);
  assert.equal(bundle.reconciliation.unlinkedTasks, 3);
  assert.equal(bundle.reconciliation.totalTasks, 3);

  const csv = buildAnalyticsCsv(bundle);
  assert.ok(csv.includes("Alpha,active,No Tasks,N/A,0,0,0,0"));
  assert.ok(csv.includes("No Project Assigned,unlinked"));
});

test("multiple projects with separate tasks isolate counts and reconcile totals", () => {
  const projects = [
    makeProject({ id: "P1", name: "Mobile App", status: "active" }),
    makeProject({ id: "p2", name: "Backend API", status: "active" }),
  ];
  const tasks = [
    // Uppercase project_id verifies case-insensitive UUID matching
    makeTask({ id: "t1", project_id: "p1", title: "UI Polish", status: "completed", assigned_to: "Alice" }),
    makeTask({ id: "t2", project_id: "P1", title: "Push Notifications", status: "todo", due_date: "2026-12-10", assigned_to: "Alice" }),
    makeTask({ id: "t3", project_id: "p2", title: "Rate Limiter", status: "in_progress", due_date: "2026-12-25", assigned_to: "Bob" }),
    makeTask({ id: "t4", project_id: null, title: "General Admin", status: "todo" }),
  ];

  const bundle = computeWorkspaceAnalytics({
    projects,
    tasks,
    meetings: [],
    insights: [],
    actionItems: [],
    transcripts: [],
    selectedProjectId: "",
    dateRange: "all",
    searchQuery: "",
    now: NOW,
  });

  assert.equal(bundle.kpis.totalProjects, 2);
  assert.equal(bundle.kpis.totalTasks, 4);
  assert.equal(bundle.kpis.completedTasks, 1);
  assert.equal(bundle.kpis.pendingTasks, 3);
  assert.equal(bundle.kpis.overdueTasks, 1);
  assert.equal(bundle.kpis.completionPercentage, 25);

  const mobile = bundle.projectBreakdown.find((p) => p.name === "Mobile App");
  const backend = bundle.projectBreakdown.find((p) => p.name === "Backend API");
  assert.ok(mobile && backend);

  assert.equal(mobile.totalTasks, 2);
  assert.equal(mobile.completedTasks, 1);
  assert.equal(mobile.pendingTasks, 1);
  assert.equal(mobile.overdueTasks, 1);
  assert.equal(mobile.completionPercentage, 50);

  assert.equal(backend.totalTasks, 1);
  assert.equal(backend.completedTasks, 0);
  assert.equal(backend.pendingTasks, 1);
  assert.equal(backend.overdueTasks, 0);
  assert.equal(backend.healthTier, "Healthy");

  assert.equal(bundle.unlinkedProjectSummary?.totalTasks, 1);
  assert.equal(bundle.reconciliation.isReconciled, true);
  assert.equal(bundle.reconciliation.projectLinkedTasks, 3);
  assert.equal(bundle.reconciliation.unlinkedTasks, 1);
  assert.equal(bundle.reconciliation.totalTasks, 4);

  // Scoped filter isolates Mobile App cleanly
  const scoped = computeWorkspaceAnalytics({
    projects,
    tasks,
    meetings: [],
    insights: [],
    actionItems: [],
    transcripts: [],
    selectedProjectId: "p1",
    dateRange: "all",
    searchQuery: "",
    now: NOW,
  });
  assert.equal(scoped.kpis.totalProjects, 1);
  assert.equal(scoped.kpis.totalTasks, 2);
  assert.equal(scoped.unlinkedProjectSummary, null);
  assert.equal(scoped.reconciliation.isReconciled, true);
});

test("empty workspace handles zero records without misleading percentages", () => {
  const bundle = computeWorkspaceAnalytics({
    projects: [],
    tasks: [],
    meetings: [],
    insights: [],
    actionItems: [],
    transcripts: [],
    selectedProjectId: "",
    dateRange: "all",
    searchQuery: "",
    now: NOW,
  });

  assert.equal(bundle.kpis.totalProjects, 0);
  assert.equal(bundle.kpis.activeProjects, 0);
  assert.equal(bundle.kpis.completedProjects, 0);
  assert.equal(bundle.kpis.totalTasks, 0);
  assert.equal(bundle.kpis.completedTasks, 0);
  assert.equal(bundle.kpis.pendingTasks, 0);
  assert.equal(bundle.kpis.overdueTasks, 0);
  assert.equal(bundle.kpis.completionPercentage, 0);
  assert.equal(bundle.overallHealthScore, null);
  assert.equal(bundle.overallHealthTier, "No Tasks");
  assert.equal(
    formatHealthLabel(bundle.overallHealthTier, bundle.overallHealthScore),
    "No Tasks"
  );
  assert.equal(bundle.projectBreakdown.length, 0);
  assert.equal(bundle.unlinkedProjectSummary, null);
  assert.equal(bundle.reconciliation.isReconciled, true);
});

test("uses human assignee_name instead of raw user UUID in productivity and overdue lists", () => {
  const bundle = computeWorkspaceAnalytics({
    projects: [makeProject({ id: "p1", name: "Mini Project" })],
    tasks: [
      makeTask({
        id: "t1",
        project_id: "p1",
        title: "Prepare demo",
        assigned_to: "22222222-2222-4222-8222-222222222222",
        assignee_name: "Priya Nair",
        priority: "high",
        status: "todo",
        due_date: "2026-12-10",
      }),
    ],
    meetings: [],
    insights: [],
    actionItems: [],
    transcripts: [],
    selectedProjectId: "",
    dateRange: "all",
    searchQuery: "",
    now: NOW,
  });

  assert.equal(bundle.overdueTaskList[0]?.assignedTo, "Priya Nair");
  assert.equal(bundle.assigneeProductivity[0]?.assignee, "Priya Nair");
  assert.equal(bundle.assigneeProductivity[0]?.isUnassigned, false);
});
