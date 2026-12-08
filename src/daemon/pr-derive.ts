/**
 * Derived PR states (design §12.4) — PURE over a fetched GitHub GraphQL PR object.
 *
 * A lookup failure is never "empty" (a wrong PR number must not read as review-clean) — that guard is
 * the caller's; this function assumes it was handed a real PR object.
 *
 * The org-specific vocabulary (the greenlight check name, ignored checks, the operator login) is
 * parametrized via {@link DeriveConfig} (design §22).
 */

import type { CiState, GreenlightState, ThermoGrade } from "../shared/types.ts";

export interface DeriveConfig {
  greenlightSubstring: string; // e.g. "greenlight"
  ciIgnore: string[]; // additional ignored check-name substrings
  operatorLogin?: string;
}

export interface DerivedPr {
  prState: string;
  isDraft: boolean;
  title: string;
  url: string;
  branch: string;
  mergeable: string;
  headSha: string | null;
  headCommittedAt: number | null;
  ciState: CiState;
  failedChecks: string[];
  greenlightState: GreenlightState;
  thermoGrade: ThermoGrade | null;
  thermoCycles: number;
  unresolvedComments: number;
  operatorAckedAt: number | null;
  outstandingReviewerTags: string[];
  remoteUpdatedAt: number | null;
}

type Any = Record<string, any>;
const ts = (s: string | null | undefined): number | null => (s ? Date.parse(s) : null);
const lc = (s: unknown): string => String(s ?? "").toLowerCase();
const nodes = (x: Any | undefined): Any[] => (Array.isArray(x?.nodes) ? x!.nodes : []);

// --- CI ---------------------------------------------------------------------

const FAILED_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR"]);
const FAILED_STATES = new Set(["FAILURE", "ERROR"]);

export function deriveCi(pr: Any, cfg: DeriveConfig): { ciState: CiState; failedChecks: string[] } {
  const rollup = pr.statusCheckRollup;
  const ctx = nodes(rollup?.contexts);
  const ignore = [cfg.greenlightSubstring, ...cfg.ciIgnore].map((s) => s.toLowerCase()).filter(Boolean);
  const isIgnored = (name: string) => ignore.some((s) => lc(name).includes(s));

  if (ctx.length === 0) {
    const st = String(rollup?.state ?? "");
    if (st === "FAILURE" || st === "ERROR") return { ciState: "failure", failedChecks: [] };
    if (st === "PENDING" || st === "EXPECTED") return { ciState: "pending", failedChecks: [] };
    return { ciState: "success", failedChecks: [] };
  }

  const failedChecks: string[] = [];
  let anyPending = false;
  for (const c of ctx) {
    const name = c.name ?? c.context ?? "";
    if (isIgnored(name)) continue;
    if (c.__typename === "CheckRun" || c.status != null || c.conclusion != null) {
      if (c.status !== "COMPLETED") { anyPending = true; continue; }
      if (FAILED_CONCLUSIONS.has(String(c.conclusion))) failedChecks.push(name);
    } else {
      const state = String(c.state ?? "");
      if (state === "PENDING" || state === "EXPECTED") anyPending = true;
      else if (FAILED_STATES.has(state)) failedChecks.push(name);
    }
  }
  if (failedChecks.length > 0) return { ciState: "failure", failedChecks };
  return { ciState: anyPending ? "pending" : "success", failedChecks: [] };
}

// --- greenlight -------------------------------------------------------------

export function deriveGreenlight(pr: Any, cfg: DeriveConfig): GreenlightState {
  const ctx = nodes(pr.statusCheckRollup?.contexts).filter((c) =>
    lc(c.name ?? c.context).includes(cfg.greenlightSubstring.toLowerCase()));
  if (ctx.length === 0) return "absent"; // no pull_request trigger after a push => absent, never converged
  const failing = ctx.some((c) =>
    FAILED_CONCLUSIONS.has(String(c.conclusion)) || FAILED_STATES.has(String(c.state)));
  if (failing) return "failing";
  const success = ctx.some((c) => c.conclusion === "SUCCESS" || c.state === "SUCCESS");
  return success ? "converged" : "absent";
}

// --- thermo grade -----------------------------------------------------------

const THERMO_LINE = /^THERMO GRADE:\s*([A-F])\s*$/m;

export function deriveThermo(comments: Any[]): { thermoGrade: ThermoGrade | null; thermoCycles: number } {
  let grade: ThermoGrade | null = null;
  let cycles = 0;
  for (const c of comments) { // assumed chronological; newest wins
    const m = THERMO_LINE.exec(String(c.body ?? ""));
    if (m) { grade = m[1] as ThermoGrade; cycles++; }
  }
  return { thermoGrade: grade, thermoCycles: cycles };
}

// --- unresolved threads -----------------------------------------------------

export function deriveUnresolved(pr: Any): number {
  return nodes(pr.reviewThreads).filter((t) => t.isResolved === false).length;
}

// --- top-level --------------------------------------------------------------

export function deriveStates(pr: Any, cfg: DeriveConfig): DerivedPr {
  const commit = nodes(pr.commits).at(-1)?.commit;
  const headSha = commit?.oid ?? null;
  const headCommittedAt = ts(commit?.committedDate);

  const comments = nodes(pr.comments);
  const ci = deriveCi(pr, cfg);
  const thermo = deriveThermo(comments);

  const outstanding = nodes(pr.reviewRequests)
    .map((rr) => String(rr.requestedReviewer?.login ?? ""))
    .filter((l) => l);

  let ack: number | null = null;
  if (cfg.operatorLogin) {
    for (const c of comments) {
      if (lc(c.author?.login) !== cfg.operatorLogin.toLowerCase()) continue;
      const at = ts(c.createdAt);
      if (at != null && (ack == null || at > ack)) ack = at;
    }
  }

  return {
    prState: String(pr.state ?? ""),
    isDraft: !!pr.isDraft,
    title: String(pr.title ?? ""),
    url: String(pr.url ?? ""),
    branch: String(pr.headRefName ?? ""),
    mergeable: String(pr.mergeable ?? "UNKNOWN"),
    headSha,
    headCommittedAt,
    ...ci,
    greenlightState: deriveGreenlight(pr, cfg),
    ...thermo,
    unresolvedComments: deriveUnresolved(pr),
    operatorAckedAt: ack,
    outstandingReviewerTags: outstanding,
    remoteUpdatedAt: ts(pr.updatedAt),
  };
}
