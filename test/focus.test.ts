import { test, expect, describe } from "bun:test";
import {
  badStanding, isReadyToMerge, classifyWorkItem, classifySession,
} from "../src/shared/focus.ts";
import type { WorkItem, Session } from "../src/shared/types.ts";

const HEAD = "abc1234def";

function item(over: Partial<WorkItem> = {}): WorkItem {
  return {
    id: "w1", sessionId: "s1", kind: "pr", externalKey: "o/r#1", repo: "o/r", number: 1,
    url: "u", title: "t", branch: "b", lifecycle: "active", prState: "OPEN", isDraft: false,
    ciState: "success", failedChecks: [], reviewState: null, mergeable: "MERGEABLE",
    headSha: HEAD, headCommittedAt: 800, headObservedAt: 800, thermoGrade: "A", thermoCycles: 1,
    greenlightState: "converged", unresolvedComments: 0, operatorAckedAt: null,
    outstandingReviewerTags: [], tickets: [], source: "auto", createdAt: 0, updatedAt: 0,
    remoteUpdatedAt: 0, retiredAt: null, lastPolledAt: 0, ...over,
  };
}

describe("badStanding (design §14)", () => {
  test("CI failure needs a non-empty failed-check list (else it's a phantom)", () => {
    expect(badStanding(item({ ciState: "failure", failedChecks: ["build"] }))).toBe(true);
    expect(badStanding(item({ ciState: "failure", failedChecks: [] }))).toBe(false);
  });
  test("merge conflict flags; UNKNOWN stays silent", () => {
    expect(badStanding(item({ mergeable: "CONFLICTING" }))).toBe(true);
    expect(badStanding(item({ mergeable: "UNKNOWN" }))).toBe(false);
  });
  test("unresolved threads unless the PR is otherwise finished", () => {
    expect(badStanding(item({ unresolvedComments: 3, mergeable: "UNKNOWN" }))).toBe(true);
    expect(badStanding(item({ unresolvedComments: 3 }))).toBe(false); // otherwise finished (green + mergeable)
  });
});

describe("isReadyToMerge (design §14)", () => {
  test("a clean PR is ready; open threads are a caveat, not a disqualifier", () => {
    expect(isReadyToMerge(item())).toBe(true);
    expect(isReadyToMerge(item({ unresolvedComments: 5 }))).toBe(true); // caveat
  });
  test("isReadyToMerge disqualifiers", () => {
    expect(isReadyToMerge(item({ isDraft: true }))).toBe(false);
    expect(isReadyToMerge(item({ ciState: "pending" }))).toBe(false);
    expect(isReadyToMerge(item({ mergeable: "CONFLICTING" }))).toBe(false);
    expect(isReadyToMerge(item({ prState: "MERGED" }))).toBe(false);
  });
});

describe("classifyWorkItem (design §14)", () => {
  const now = 10_000_000;
  test("final-ready needs acked + no tags + 0 unresolved", () => {
    expect(classifyWorkItem(item({ operatorAckedAt: 5 }), now)).toBe("final-ready");
    expect(classifyWorkItem(item({ operatorAckedAt: null }), now)).toBe("ready-to-merge");
    expect(classifyWorkItem(item({ operatorAckedAt: 5, outstandingReviewerTags: ["dev"] }), now)).toBe("ready-to-merge");
  });
  test("bad standing -> needs-attention only after the GitHub-silence grace", () => {
    const bad = { ciState: "failure" as const, failedChecks: ["x"], remoteUpdatedAt: now - 30 * 60_000 };
    expect(classifyWorkItem(item(bad), now)).toBe("needs-attention");
    expect(classifyWorkItem(item({ ...bad, remoteUpdatedAt: now - 60_000 }), now)).toBe("in-progress");
  });
});

describe("classifySession (design §14)", () => {
  const s = (over: Partial<Session>): Session => ({
    id: "s", taskId: "t", title: "", tool: "claude", location: "local", cwd: "/x", usesWorktree: false,
    worktreePath: null, model: "auto", permissions: "ask", effort: null, resumeHandle: null,
    tmuxSession: null, closed: false, createdAt: 0, closedAt: null, worktreeBranch: null,
    profileId: "legacy", codexTranscriptPath: null, codexSessionId: null, planning: false,
    draftMayBeStranded: false, ...over,
  });
  test("planning wins; attention states; silence threshold", () => {
    expect(classifySession(s({ planning: true, status: "working" }), 0, 600000)).toBe("planning");
    expect(classifySession(s({ status: "done" }), 0, 600000)).toBe("needs-attention");
    expect(classifySession(s({ status: "working", lastActivityAt: 1000 }), 1000, 600000)).toBe("working");
    expect(classifySession(s({ status: "working", lastActivityAt: 0 }), 700000, 600000)).toBe("needs-attention");
  });
});
