/**
 * Autonomy policy — a PURE, deterministic decision function (design §13.1, §13.4).
 *
 * Over (work item, field changes since last tick, agent activity, session, now, injected store-backed
 * lookups) -> EXACTLY ONE decision per item per tick, FIRST MATCHING RULE WINS. No model votes on
 * typing into an agent; models only word human alerts.
 *
 * Bias toward inaction: suppressing a nudge costs one tick; a duplicate instruction typed mid-fix
 * corrupts work that cannot be undone. Cost of first-match-wins = STARVATION, so a large fraction of the
 * design is anti-starvation machinery (handover stamps, attempt backoffs, act-time freshness).
 *
 * The store-backed lookups (handover stamps, attempted backoffs) are INJECTED so the function stays
 * pure and unit-testable. Rule order below IS the design.
 */

import { badStanding, isReadyToMerge } from "../../shared/focus.ts";
import type { AutonomyDecision, WorkItem, Session } from "../../shared/types.ts";
import { dedupeKey } from "./keys.ts";

export const THRESHOLDS = {
  monitorTaskEvidenceMs: 20 * 60 * 1000,
  prLinkEvidenceMs: 10 * 60 * 1000,
  idleEvidenceMs: 5 * 60 * 1000,
  waitingSustainedMs: 3 * 60 * 1000,
  stallMs: 45 * 60 * 1000,
  followupRetryBackoffMs: 20 * 60 * 1000, // == the actuator cooldown
  thermoCycleCap: 3,
} as const;

export type ActivityFidelity = "authoritative" | "inferred" | "none";

export interface AgentActivity {
  fidelity: ActivityFidelity;
  state: "busy" | "idle" | "waiting" | "unknown";
  endedWithQuestion: boolean;
  statusSince: number;
  /** §13.3 predicate result: is the owning agent actively handling THIS PR? */
  handlingThisPr: boolean;
}

export interface FieldChanges {
  ciToFailure: boolean;
  unresolvedRising: boolean;
  mergeableToConflicting: boolean;
}

export interface PolicyInputs {
  now: number;
  item: WorkItem;
  session: Session;
  activity: AgentActivity;
  changes: FieldChanges;
  /** transition-stamped "bad state entered at" clock for stalled (fixes the §21 updatedAt gap). */
  badStateSince: number | null;
  /** the newest focus evidence is at/after the change clock (evidence-postdates-change gate, §13.4). */
  evidencePostdatesChange?: boolean;
}

export interface PolicyResult {
  decision: AutonomyDecision;
  dedupeKey: string;
  message?: string;
  reason: string;
}

const none = (reason: string): PolicyResult => ({ decision: "none", dedupeKey: "", reason });

/** §13.3: is the owning agent handling this PR? (injected via activity.handlingThisPr). */
export function isAgentHandling(inputs: PolicyInputs): boolean {
  if (inputs.activity.fidelity === "none") return false; // blind
  return inputs.activity.handlingThisPr;
}

function anyBadTransition(c: FieldChanges): boolean {
  return c.ciToFailure || c.unresolvedRising || c.mergeableToConflicting;
}

function faultMessage(item: WorkItem, c: FieldChanges): string {
  if (c.mergeableToConflicting || item.mergeable === "CONFLICTING") {
    return "This PR has a merge conflict. MERGE the base branch — do NOT rebase (rebasing rewrites pushed commits and invalidates every review anchor).";
  }
  if (c.ciToFailure || (item.ciState === "failure" && item.failedChecks.length)) {
    return `CI is failing: ${item.failedChecks.join(", ") || "see checks"}. Fix it and push.`;
  }
  if (c.unresolvedRising || item.unresolvedComments > 0) {
    return "There are unresolved review threads. Address each AND mark it resolved (use the paginated GraphQL resolve).";
  }
  return "This PR needs attention.";
}

/**
 * Decide the single action for one work item this tick (design §13.4). Rule order is the design.
 */
export function decide(inputs: PolicyInputs): PolicyResult {
  const { item, activity, changes, now } = inputs;
  const key = (a: AutonomyDecision) => dedupeKey(a, item);
  const bad = anyBadTransition(changes);

  // Rule 0 — cannot see the agent.
  if (activity.state === "unknown") {
    return bad
      ? { decision: "alert-human", dedupeKey: `agent-dead:${item.externalKey}:${item.headSha}`, reason: "agent not running on a bad transition" }
      : none("agent activity unknown, no bad transition");
  }
  // fidelity `none` (codex/copilot): fall through so their one-shot nudges still fire (§13.4 r0).

  // Rule 1 — draft.
  if (item.isDraft) return none("draft: red CI is expected");

  // Rules 2/3/4 — fault nudge.
  if (bad || badStanding(item)) {
    if (isAgentHandling(inputs)) {
      if (inputs.badStateSince != null && now - inputs.badStateSince >= THRESHOLDS.stallMs) {
        return { decision: "alert-human", dedupeKey: `stalled:${item.externalKey}:${item.headSha}`, reason: "stalled while the agent is handling it" };
      }
      return none("agent is handling this PR");
    }
    if (inputs.evidencePostdatesChange) return none("focus evidence postdates the change");
    // (activity.state === "unknown" is already handled by rule 0's early return.)
    return { decision: "nudge-agent", dedupeKey: key("nudge-agent"), reason: "fault, agent idle", message: faultMessage(item, changes) };
  }

  // Rule 5 — agent blocked on a question.
  if (activity.fidelity === "authoritative" && now - activity.statusSince >= THRESHOLDS.waitingSustainedMs &&
      (activity.state === "waiting" || activity.endedWithQuestion)) {
    return { decision: "alert-human", dedupeKey: `needs-input:${item.externalKey}:${activity.statusSince}`, reason: "agent blocked on a question" };
  }

  // Rule 5.5: thermo regrade (CI green but the graded self-review has not reached A). This is the
  // pre-merge quality gate: it runs before ready-to-merge so grade A is reached first, capped at
  // thermoCycleCap.
  if (item.ciState === "success" && item.thermoGrade !== "A" && item.thermoCycles < THRESHOLDS.thermoCycleCap) {
    const last = item.thermoCycles >= THRESHOLDS.thermoCycleCap - 1 ? " This is the LAST pass." : "";
    return { decision: "thermo-regrade", dedupeKey: key("thermo-regrade"), reason: "CI green but grade != A",
      message: `Run the graded self-review, fix, and post the new THERMO GRADE line.${last}` };
  }

  // Rule 7 — ready to merge (alert).
  if (isReadyToMerge(item)) {
    return { decision: "alert-human", dedupeKey: `ready-to-merge:${item.externalKey}:${item.remoteUpdatedAt}:${item.unresolvedComments}`, reason: "ready to merge" };
  }

  // Rule 9 — stalled (transition-stamped clock, fixing the §21 gap).
  if (item.ciState === "failure" &&
      inputs.badStateSince != null && now - inputs.badStateSince >= THRESHOLDS.stallMs) {
    return { decision: "alert-human", dedupeKey: `stalled:${item.externalKey}:${item.headSha}`, reason: "stalled" };
  }

  return none("nothing to do");
}
