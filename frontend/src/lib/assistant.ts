export type AssistantProjectOption = {
  id: string;
  name: string;
  status: string;
};

export function normalizeProjectOptions(
  rows: Array<{ id?: unknown; name?: unknown; status?: unknown }> | null | undefined
): AssistantProjectOption[] {
  if (!Array.isArray(rows)) return [];
  const seen = new Set<string>();
  const normalized: AssistantProjectOption[] = [];

  for (const row of rows) {
    const id = typeof row.id === "string" ? row.id.trim() : "";
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const rawStatus =
      typeof row.status === "string" && row.status.trim()
        ? row.status.trim()
        : "active";
    normalized.push({ id, name, status: rawStatus });
  }

  normalized.sort((a, b) => a.name.localeCompare(b.name));
  return normalized;
}

export function resolveValidWorkspaceScope(
  requestedScope: string | null | undefined,
  projects: AssistantProjectOption[]
): string {
  const cleaned = typeof requestedScope === "string" ? requestedScope.trim() : "";
  if (!cleaned) return "";
  return projects.some((p) => p.id === cleaned) ? cleaned : "";
}

type ProjectsQueryBuilder = {
  select: (columns: string) => ProjectsQueryBuilder;
  eq: (column: string, value: string) => ProjectsQueryBuilder;
  order: (column: string, opts: { ascending: boolean }) => Promise<{
    data: Array<{ id?: unknown; name?: unknown; status?: unknown }> | null;
    error: { message?: string } | null;
  }>;
};

export type SupabaseProjectsClient = {
  from: (table: "projects") => ProjectsQueryBuilder;
};

export async function fetchAccessibleProjects(
  client: SupabaseProjectsClient,
  userId: string
): Promise<{ projects: AssistantProjectOption[]; error: string | null }> {
  const cleanedUserId = userId.trim();
  if (!cleanedUserId) {
    return { projects: [], error: "Authentication session is missing." };
  }

  const primary = await client
    .from("projects")
    .select("id,name,status")
    .eq("owner_id", cleanedUserId)
    .order("name", { ascending: true });

  if (!primary.error) {
    return { projects: normalizeProjectOptions(primary.data), error: null };
  }

  // Fallback query when optional status column is absent on legacy schemas.
  const msg = String(primary.error.message || "").toLowerCase();
  if (msg.includes("status") || msg.includes("column")) {
    const fallback = await client
      .from("projects")
      .select("id,name")
      .eq("owner_id", cleanedUserId)
      .order("name", { ascending: true });

    if (!fallback.error) {
      return { projects: normalizeProjectOptions(fallback.data), error: null };
    }
    return {
      projects: [],
      error: fallback.error.message || "Unable to load your projects.",
    };
  }

  return {
    projects: [],
    error: primary.error.message || "Unable to load your projects.",
  };
}
