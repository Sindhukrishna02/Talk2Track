export type WorkspaceFieldSpec = {
  name: string;
  type:
    | "text"
    | "textarea"
    | "datetime-local"
    | "date"
    | "number"
    | "select"
    | "project";
};

export type WorkspaceWriteRow = Record<
  string,
  string | number | boolean | null | undefined
>;

export function buildWorkspaceWritePayload(
  ownerId: string,
  fields: WorkspaceFieldSpec[],
  values: Record<string, string>
): WorkspaceWriteRow {
  const payload: WorkspaceWriteRow = { owner_id: ownerId };

  fields.forEach((f) => {
    const v = values[f.name] || "";

    if (f.type === "number") {
      payload[f.name] = v ? Number(v) : 30;
    } else if (f.type === "datetime-local") {
      payload[f.name] = v ? new Date(v).toISOString() : null;
    } else if (f.name === "description") {
      payload[f.name] = v.trim();
    } else {
      payload[f.name] = v.trim() || null;
    }
  });

  return payload;
}
