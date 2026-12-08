import { test, expect, describe } from "bun:test";
import { deriveStates, deriveCi, type DeriveConfig } from "../src/daemon/pr-derive.ts";

const HEAD = "deadbeef1234";
const CFG: DeriveConfig = {
  greenlightSubstring: "greenlight", ciIgnore: [], operatorLogin: "me",
};

function basePr(over: Record<string, any> = {}): Record<string, any> {
  return {
    number: 1, title: "Fix", url: "u", state: "OPEN", isDraft: false,
    updatedAt: "2026-01-01T00:00:00Z", headRefName: "me/HOS-1", mergeable: "MERGEABLE",
    commits: { nodes: [{ commit: { oid: HEAD, committedDate: "2026-01-01T00:00:00Z" } }] },
    reviewRequests: { totalCount: 0, nodes: [] },
    comments: { totalCount: 0, nodes: [] },
    reviewThreads: { totalCount: 0, nodes: [] },
    statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [
      { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
    ] } },
    ...over,
  };
}

describe("deriveCi (design §12.4)", () => {
  const ci = (nodes: any[]) => deriveCi({ statusCheckRollup: { state: "X", contexts: { nodes } } }, CFG);
  test("a failed non-ignored check -> failure with the name", () => {
    expect(ci([{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "FAILURE" }]))
      .toEqual({ ciState: "failure", failedChecks: ["build"] });
  });
  test("a failed check that is ALL ignored downgrades (greenlight)", () => {
    expect(ci([{ __typename: "CheckRun", name: "greenlight", status: "COMPLETED", conclusion: "FAILURE" }]))
      .toEqual({ ciState: "success", failedChecks: [] });
  });
  test("an in-progress check -> pending", () => {
    expect(ci([{ __typename: "CheckRun", name: "build", status: "IN_PROGRESS" }]))
      .toEqual({ ciState: "pending", failedChecks: [] });
  });
  test("StatusContext state is handled", () => {
    expect(ci([{ __typename: "StatusContext", context: "ci/ext", state: "FAILURE" }]))
      .toEqual({ ciState: "failure", failedChecks: ["ci/ext"] });
  });
});

describe("deriveStates end to end (design §12.4)", () => {
  test("a clean PR derives CI success / greenlight converged / grade A / 1 unresolved", () => {
    const pr = basePr({
      comments: { totalCount: 2, nodes: [
        { author: { login: "me" }, body: "THERMO GRADE: A", createdAt: "2026-01-01T03:00:00Z" },
      ] },
      reviewThreads: { totalCount: 2, nodes: [{ isResolved: true }, { isResolved: false }] },
      statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [
        { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
        { __typename: "CheckRun", name: "greenlight", status: "COMPLETED", conclusion: "SUCCESS" },
      ] } },
    });
    const d = deriveStates(pr, CFG);
    expect(d.headSha).toBe(HEAD);
    expect(d.ciState).toBe("success");
    expect(d.greenlightState).toBe("converged");
    expect(d.thermoGrade).toBe("A");
    expect(d.thermoCycles).toBe(1);
    expect(d.unresolvedComments).toBe(1);
    expect(d.mergeable).toBe("MERGEABLE");
    expect(d.operatorAckedAt).toBe(Date.parse("2026-01-01T03:00:00Z"));
  });

  test("outstanding reviewer tags list pending requested reviewers", () => {
    const pr = basePr({
      reviewRequests: { totalCount: 1, nodes: [{ requestedReviewer: { __typename: "User", login: "dev" } }] },
    });
    expect(deriveStates(pr, CFG).outstandingReviewerTags).toEqual(["dev"]);
  });
});
