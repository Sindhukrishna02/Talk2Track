import assert from "node:assert/strict";
import test from "node:test";
import {
  buildWorkspaceWritePayload,
  type WorkspaceFieldSpec,
} from "./workspacePayload";

const PROJECT_FIELDS: WorkspaceFieldSpec[] = [
  { name: "name", type: "text" },
  { name: "description", type: "textarea" },
  { name: "status", type: "select" },
];

const TASK_FIELDS: WorkspaceFieldSpec[] = [
  { name: "title", type: "text" },
  { name: "description", type: "textarea" },
  { name: "priority", type: "select" },
  { name: "status", type: "select" },
  { name: "due_date", type: "date" },
  { name: "project_id", type: "project" },
];

const MEETING_FIELDS: WorkspaceFieldSpec[] = [
  { name: "title", type: "text" },
  { name: "description", type: "textarea" },
  { name: "scheduled_at", type: "datetime-local" },
  { name: "duration_minutes", type: "number" },
  { name: "status", type: "select" },
  { name: "project_id", type: "project" },
];

test("blank description sends empty string across projects, tasks, and meetings", () => {
  const projPayload = buildWorkspaceWritePayload("owner-1", PROJECT_FIELDS, {
    name: "Blank Desc Project",
    description: "   ",
    status: "active",
  });
  assert.equal(projPayload.description, "");
  assert.equal(projPayload.name, "Blank Desc Project");

  const taskPayload = buildWorkspaceWritePayload("owner-1", TASK_FIELDS, {
    title: "Blank Desc Task",
    description: "",
    priority: "medium",
    status: "todo",
    due_date: "",
    project_id: "",
  });
  assert.equal(taskPayload.description, "");
  assert.equal(taskPayload.due_date, null);
  assert.equal(taskPayload.project_id, null);

  const meetingPayload = buildWorkspaceWritePayload("owner-1", MEETING_FIELDS, {
    title: "Blank Desc Meeting",
    description: "   ",
    scheduled_at: "",
    duration_minutes: "",
    status: "scheduled",
    project_id: "   ",
  });
  assert.equal(meetingPayload.description, "");
  assert.equal(meetingPayload.scheduled_at, null);
  assert.equal(meetingPayload.duration_minutes, 30);
  assert.equal(meetingPayload.project_id, null);
});

test("non-empty description is trimmed cleanly and other optional fields stay nullable", () => {
  const payload = buildWorkspaceWritePayload("owner-1", TASK_FIELDS, {
    title: "  Trimmed Task  ",
    description: "  Scope notes here  ",
    priority: "high",
    status: "in_progress",
    due_date: "",
    project_id: "",
  });

  assert.equal(payload.title, "Trimmed Task");
  assert.equal(payload.description, "Scope notes here");
  assert.equal(payload.due_date, null);
  assert.equal(payload.project_id, null);
});
