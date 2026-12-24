import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMeetingInviteUrl,
  buildMeetingJoinPath,
  copyTextToClipboard,
  extractMeetingInviteCode,
} from "./clipboard";

test("extractMeetingInviteCode and buildMeetingJoinPath normalize codes, relative paths, and full URLs", () => {
  assert.equal(extractMeetingInviteCode("abc_123-XYZ"), "abc_123-XYZ");
  assert.equal(extractMeetingInviteCode("/join/abc_123-XYZ"), "abc_123-XYZ");
  assert.equal(
    extractMeetingInviteCode("https://talk2-track.vercel.app/join/abc_123-XYZ?foo=bar"),
    "abc_123-XYZ"
  );
  assert.equal(extractMeetingInviteCode(""), null);
  assert.equal(extractMeetingInviteCode("/meetings"), null);
  assert.equal(extractMeetingInviteCode("/join/"), null);
  assert.equal(extractMeetingInviteCode("javascript:alert(1)"), null);
  assert.equal(extractMeetingInviteCode(".."), null);
  assert.equal(extractMeetingInviteCode("/join/.."), null);

  assert.equal(buildMeetingJoinPath("/join/room-token-1"), "/join/room-token-1");
  assert.equal(
    buildMeetingJoinPath("http://localhost:3000/join/room-token-2"),
    "/join/room-token-2"
  );
});

test("buildMeetingInviteUrl preserves per-meeting invite code and uses active origin", () => {
  const urlA = buildMeetingInviteUrl({
    inviteCode: "meeting-A-code",
    inviteUrl: "http://localhost:3000/join/meeting-A-code",
    origin: "https://talk2-track.vercel.app/",
  });
  const urlB = buildMeetingInviteUrl({
    meetingLink: "/join/meeting-B-code",
    origin: "https://talk2-track.vercel.app",
  });
  const badOriginFallback = buildMeetingInviteUrl({
    inviteCode: "meeting-C-code",
    inviteUrl: "https://talk2-track.vercel.app/join/meeting-C-code",
    origin: "javascript:alert(1)",
  });

  assert.equal(urlA, "https://talk2-track.vercel.app/join/meeting-A-code");
  assert.equal(urlB, "https://talk2-track.vercel.app/join/meeting-B-code");
  assert.equal(badOriginFallback, "https://talk2-track.vercel.app/join/meeting-C-code");
  assert.notEqual(urlA, urlB);
});

test("copyTextToClipboard uses Clipboard API first and falls back cleanly on failure or missing API", async () => {
  const copiedValues: string[] = [];
  const okPrimary = await copyTextToClipboard("https://talk2-track.vercel.app/join/m1", {
    clipboardWrite: async (value) => {
      copiedValues.push(value);
    },
    execCommandCopy: () => {
      throw new Error("should not call fallback when Clipboard API succeeds");
    },
  });
  assert.equal(okPrimary, true);
  assert.deepEqual(copiedValues, ["https://talk2-track.vercel.app/join/m1"]);

  let fallbackValue = "";
  const okFallbackOnReject = await copyTextToClipboard("https://talk2-track.vercel.app/join/m2", {
    clipboardWrite: async () => {
      throw new Error("NotAllowedError");
    },
    execCommandCopy: (value) => {
      fallbackValue = value;
      return true;
    },
  });
  assert.equal(okFallbackOnReject, true);
  assert.equal(fallbackValue, "https://talk2-track.vercel.app/join/m2");

  let mobileFallbackValue = "";
  const okMissingClipboardApi = await copyTextToClipboard(
    "https://talk2-track.vercel.app/join/m3",
    {
      clipboardWrite: null,
      execCommandCopy: (value) => {
        mobileFallbackValue = value;
        return true;
      },
    }
  );
  assert.equal(okMissingClipboardApi, true);
  assert.equal(mobileFallbackValue, "https://talk2-track.vercel.app/join/m3");

  const failedCopy = await copyTextToClipboard("https://talk2-track.vercel.app/join/m4", {
    clipboardWrite: async () => {
      throw new Error("NotAllowedError");
    },
    execCommandCopy: () => false,
  });
  assert.equal(failedCopy, false);

  assert.equal(await copyTextToClipboard(""), false);
});
