import assert from "node:assert/strict";
import test from "node:test";
import {
  fetchAccessibleProjects,
  normalizeProjectOptions,
  resolveValidWorkspaceScope,
  type SupabaseProjectsClient,
} from "./assistant";

test("normalizeProjectOptions filters empty entries, deduplicates, and sorts alphabetically", () => {
  const result = normalizeProjectOptions([
    { id: "p-2", name: "Zeta Release", status: "on_hold" },
    { id: "p-1", name: "Alpha Launch", status: null },
    { id: "p-1", name: "Duplicate Alpha", status: "active" },
    { id: "", name: "Missing Id", status: "active" },
    { id: "p-3", name: "   ", status: "active" },
  ]);

  assert.deepEqual(result, [
    { id: "p-1", name: "Alpha Launch", status: "active" },
    { id: "p-2", name: "Zeta Release", status: "on_hold" },
  ]);
});

test("resolveValidWorkspaceScope preserves default All Projects and rejects unknown IDs", () => {
  const projects = [
    { id: "proj-1", name: "Mini Project", status: "active" },
    { id: "proj-2", name: "Beta", status: "active" },
  ];

  assert.equal(resolveValidWorkspaceScope("", projects), "");
  assert.equal(resolveValidWorkspaceScope(null, projects), "");
  assert.equal(resolveValidWorkspaceScope("proj-2", projects), "proj-2");
  assert.equal(resolveValidWorkspaceScope("proj-deleted", projects), "");
});

test("fetchAccessibleProjects queries owner-scoped projects and handles multiple projects, fallback, and errors", async () => {
  const okClient: SupabaseProjectsClient = {
    from: () => ({
      select: () => ({
        eq: (col: string, val: string) => ({
          order: async () => {
            assert.equal(col, "owner_id");
            assert.equal(val, "user-1");
            return {
              data: [
                { id: "p-2", name: "mini project", status: "active" },
                { id: "p-1", name: "Capstone", status: "completed" },
              ],
              error: null,
            };
          },
          select: () => {
            throw new Error("unexpected");
          },
          eq: () => {
            throw new Error("unexpected");
          },
        }),
        select: () => {
          throw new Error("unexpected");
        },
        order: () => {
          throw new Error("unexpected");
        },
      }),
      eq: () => {
        throw new Error("unexpected");
      },
      order: () => {
        throw new Error("unexpected");
      },
    }),
  } as unknown as SupabaseProjectsClient;

  const okRes = await fetchAccessibleProjects(okClient, "user-1");
  assert.equal(okRes.error, null);
  assert.deepEqual(
    okRes.projects.map((p) => p.name),
    ["Capstone", "mini project"]
  );

  // Legacy schema fallback if status column errors
  let calls = 0;
  const fallbackClient: SupabaseProjectsClient = {
    from: () => ({
      select: (cols: string) => ({
        eq: () => ({
          order: async () => {
            calls += 1;
            if (cols.includes("status")) {
              return { data: null, error: { message: "column projects.status does not exist" } };
            }
            return {
              data: [{ id: "p-legacy", name: "Legacy Project" }],
              error: null,
            };
          },
        }),
      }),
    }),
  } as unknown as SupabaseProjectsClient;

  const fbRes = await fetchAccessibleProjects(fallbackClient, "user-1");
  assert.equal(calls, 2);
  assert.equal(fbRes.error, null);
  assert.deepEqual(fbRes.projects, [
    { id: "p-legacy", name: "Legacy Project", status: "active" },
  ]);

  // API error propagation
  const errClient: SupabaseProjectsClient = {
    from: () => ({
      select: () => ({
        eq: () => ({
          order: async () => ({ data: null, error: { message: "JWT expired" } }),
        }),
      }),
    }),
  } as unknown as SupabaseProjectsClient;

  const errRes = await fetchAccessibleProjects(errClient, "user-1");
  assert.deepEqual(errRes.projects, []);
  assert.equal(errRes.error, "JWT expired");
});
