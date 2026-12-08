/**
 * Focus classification — shared, pure, over WorkItem fields alone (design §14).
 *
 * Used by BOTH the daemon's autonomy rule 7 and the client's focus view, so it lives in shared and
 * stays a pure function of its inputs.
 */

import type { WorkItem, Session } from "./types.ts";

export type WorkItemFocus =
  | "final-ready"
  | "ready-to-merge"
  | "needs-attention"
  | "in-progress";

export type SessionFocus = "planning" | "needs-attention" | "working";

export interface FocusOptions {
  /** grace after GitHub silence before a bad-standing PR is "needs attention" (default 20 min). */
  githubSilenceGraceMs?: number;
}

const GITHUB_SILENCE_GRACE_MS = 20 * 60 * 1000;

/**
 * badStanding (ordered, design §14): CI failed with a NON-EMPTY failed-check list (a failure whose
 * checks were all filtered is a phantom); merge conflict (UNKNOWN stays silent); unresolved threads > 0
 * unless the PR is otherwise finished (an unclicked resolve button is not work).
 */
export function badStanding(item: WorkItem): boolean {
  if (item.ciState === "failure" && item.failedChecks.length > 0) return true;
  if (item.mergeable === "CONFLICTING") return true; // UNKNOWN stays silent
  if (item.unresolvedComments > 0 && !otherwiseFinished(item)) return true;
  return false;
}

function otherwiseFinished(item: WorkItem): boolean {
  return item.ciState === "success" && item.mergeable === "MERGEABLE";
}

/**
 * isReadyToMerge (design §14): PR, OPEN, not draft, mergeable exactly MERGEABLE, CI success. Open
 * threads are a CAVEAT, not a disqualifier.
 */
export function isReadyToMerge(item: WorkItem): boolean {
  return item.kind === "pr" &&
    item.prState === "OPEN" &&
    !item.isDraft &&
    item.mergeable === "MERGEABLE" &&
    item.ciState === "success";
}

/** classifyWorkItem (design §14). */
export function classifyWorkItem(
  item: WorkItem,
  now: number,
  opts: FocusOptions = {},
): WorkItemFocus {
  if (item.kind !== "pr" || item.lifecycle !== "active" || item.prState !== "OPEN" || item.isDraft) {
    return "in-progress";
  }
  if (badStanding(item)) {
    const silence = opts.githubSilenceGraceMs ?? GITHUB_SILENCE_GRACE_MS;
    const quietSince = item.remoteUpdatedAt ?? item.updatedAt;
    return now - quietSince >= silence ? "needs-attention" : "in-progress";
  }
  if (isReadyToMerge(item)) {
    const finalReady =
      item.operatorAckedAt != null &&
      item.outstandingReviewerTags.length === 0 &&
      item.unresolvedComments === 0;
    return finalReady ? "final-ready" : "ready-to-merge";
  }
  return "in-progress";
}

/**
 * classifySession (design §14): planning wins; needs-input/done/error/stuck -> needs-attention; a live
 * (working/starting) agent silent >= agentSilenceMs -> needs-attention; else working.
 */
export function classifySession(session: Session, now: number, agentSilenceMs: number): SessionFocus {
  if (session.planning) return "planning";
  const status = session.status ?? "exited";
  if (status === "needs-input" || status === "done" || status === "error" || status === "stuck") {
    return "needs-attention";
  }
  if ((status === "working" || status === "starting") &&
      session.lastActivityAt != null && now - session.lastActivityAt >= agentSilenceMs) {
    return "needs-attention";
  }
  return "working";
}
