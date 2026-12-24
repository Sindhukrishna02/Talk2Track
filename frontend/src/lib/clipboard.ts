export function extractMeetingInviteCode(
  inviteOrLink?: string | null
): string | null {
  if (typeof inviteOrLink !== "string") return null;
  const trimmed = inviteOrLink.trim();
  if (!trimmed) return null;

  let candidatePath = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      candidatePath = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  }

  if (candidatePath.startsWith("/join/")) {
    const rawCode = candidatePath.slice("/join/".length).split(/[/?#]/)[0]?.trim();
    if (!rawCode) return null;
    try {
      const decoded = decodeURIComponent(rawCode).trim();
      if (!decoded || decoded === "." || decoded === "..") return null;
      return decoded;
    } catch {
      return rawCode === "." || rawCode === ".." ? null : rawCode;
    }
  }

  // Accept a bare URL-safe invite code without slashes, colons, or query separators.
  if (trimmed !== "." && trimmed !== ".." && !/[/:?#\s]/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

function normalizeHttpOrigin(candidate?: string | null): string | null {
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function buildMeetingJoinPath(inviteOrLink?: string | null): string | null {
  const code = extractMeetingInviteCode(inviteOrLink);
  if (!code) return null;
  return `/join/${encodeURIComponent(code)}`;
}

export function buildMeetingInviteUrl(options: {
  inviteCode?: string | null;
  meetingLink?: string | null;
  inviteUrl?: string | null;
  origin?: string | null;
}): string | null {
  const joinPath =
    buildMeetingJoinPath(options.inviteCode) ||
    buildMeetingJoinPath(options.meetingLink) ||
    buildMeetingJoinPath(options.inviteUrl);

  if (!joinPath) return null;

  const explicitOrigin = normalizeHttpOrigin(options.origin);
  if (explicitOrigin) {
    return `${explicitOrigin}${joinPath}`;
  }

  const browserOrigin =
    typeof window !== "undefined" ? normalizeHttpOrigin(window.location?.origin) : null;
  if (browserOrigin) {
    return `${browserOrigin}${joinPath}`;
  }

  // Fallback to backend-provided full URL origin only when running outside browser window.
  const backendOrigin = normalizeHttpOrigin(options.inviteUrl);
  if (backendOrigin) {
    return `${backendOrigin}${joinPath}`;
  }

  return joinPath;
}

export type ClipboardEnvironment = {
  clipboardWrite?: ((text: string) => Promise<void>) | null;
  execCommandCopy?: ((text: string) => boolean) | null;
};

function defaultExecCommandCopy(text: string): boolean {
  if (typeof document === "undefined" || !document.body) {
    return false;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";

  const activeEl =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;

  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
    if (activeEl && typeof activeEl.focus === "function") {
      try {
        activeEl.focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors.
      }
    }
  }
}

export async function copyTextToClipboard(
  text: string,
  env?: ClipboardEnvironment
): Promise<boolean> {
  if (!text) return false;

  const clipboardWrite =
    env && "clipboardWrite" in env
      ? env.clipboardWrite
      : typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function"
        ? (value: string) => navigator.clipboard.writeText(value)
        : null;

  if (clipboardWrite) {
    try {
      await clipboardWrite(text);
      return true;
    } catch {
      // Fall back to execCommand when Clipboard API permission is unavailable or denied.
    }
  }

  const fallbackCopy =
    env && "execCommandCopy" in env ? env.execCommandCopy : defaultExecCommandCopy;
  if (!fallbackCopy) {
    return false;
  }

  try {
    return Boolean(fallbackCopy(text));
  } catch {
    return false;
  }
}
