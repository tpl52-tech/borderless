import { test, expect, describe } from "bun:test";
import { dedupeKey, nudgeKey } from "../src/daemon/autonomy/keys.ts";
import type { WorkItem } from "../src/shared/types.ts";

function item(over: Partial<WorkItem> = {}): WorkItem {
  return {
    id: "w", sessionId: "s", kind: "pr", externalKey: "o/r#5", repo: "o/r", number: 5, url: null,
    title: null, branch: null, lifecycle: "active", prState: "OPEN", isDraft: false, ciState: "failure",
    failedChecks: ["build"], reviewState: null, mergeable: "MERGEABLE", headSha: "abc1234", headCommittedAt: 0,
    headObservedAt: 0, thermoGrade: null, thermoCycles: 0,
    greenlightState: "absent", unresolvedComments: 0, operatorAckedAt: null, outstandingReviewerTags: [],
    tickets: [], source: "auto", createdAt: 0, updatedAt: 0, remoteUpdatedAt: null, retiredAt: null,
    lastPolledAt: 0, ...over,
  };
}

describe("dedupe keys (design §13.5)", () => {
  test("nudge key is state-suffixed (red->green->red is a NEW event) and PR-scoped", () => {
    const red = nudgeKey(item({ ciState: "failure" }));
    const green = nudgeKey(item({ ciState: "success", failedChecks: [] }));
    expect(red).not.toBe(green);
    expect(red).toContain("o/r#5");
  });
  test("other actions default to <action>:<PR>:<headSha>", () => {
    expect(dedupeKey("thermo-regrade", item())).toBe("thermo-regrade:o/r#5:abc1234");
  });
});
