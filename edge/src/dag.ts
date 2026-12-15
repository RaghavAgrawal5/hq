export type TaskStatus =
  | "backlog"
  | "ready"
  | "in_progress"
  | "in_review"
  | "merged"
  | "blocked";

export type ModelFamily = "anthropic" | "openai" | "google";

export interface DagTaskInput {
  task_id: string;
  title?: string;
  depends_on: string[];
  write_scope: string[];
  status?: TaskStatus;
  owner_agent_id?: string | null;
}

export interface ScopeOverlapPair {
  task_a: string;
  task_b: string;
  glob_a: string;
  glob_b: string;
}

export interface DagValidationResult {
  valid: boolean;
  topologicalOrder: string[];
  errors: string[];
  cyclePath?: string[];
  staticScopeOverlaps: ScopeOverlapPair[];
}

export interface ReviewerCandidate {
  agent_id: string;
  model_family: ModelFamily;
  status: string;
  role?: "architect" | "builder" | "verifier";
  capabilities?: string[];
  paused?: boolean;
  active_reviews?: number;
}

export interface ReviewerSelection {
  reviewer_agent_id: string | null;
  reviewer_model_family: ModelFamily | null;
  cross_model: boolean;
  fallback_used: boolean;
  reason: string;
}

export interface ProtectedPathMatch {
  matched: boolean;
  files: string[];
  matchedRules: Array<{ file: string; rule: string }>;
}

type SegmentAtom =
  | { kind: "star" }
  | { kind: "any" }
  | { kind: "char"; value: string }
  | { kind: "class"; chars: Set<string>; negated: boolean };

const MAX_BRACE_EXPANSIONS = 64;

/**
 * Normalizes a POSIX-style relative repository path or glob pattern.
 * Trailing slashes on globs (e.g., "src/auth/") are expanded to "src/auth/**"
 * because directory write scopes cover all files beneath that directory.
 */
export function normalizePathOrGlob(input: string, isGlob = false): string {
  let normalized = input.trim().replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/^\/+/, "").replace(/\/{2,}/g, "/");
  if (isGlob && normalized.endsWith("/") && normalized.length > 1) {
    normalized = `${normalized}**`;
  } else if (!isGlob && normalized.endsWith("/") && normalized.length > 1) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * Expands top-level and nested `{a,b}` glob brace expressions into concrete
 * glob patterns, bounded to avoid exponential blowup from malicious input.
 */
export function expandBraces(pattern: string): string[] {
  const results: string[] = [pattern];
  const expanded: string[] = [];

  while (results.length > 0) {
    const current = results.shift()!;
    const brace = findFirstBraceGroup(current);
    if (!brace) {
      expanded.push(current);
      continue;
    }

    const prefix = current.slice(0, brace.start);
    const suffix = current.slice(brace.end + 1);
    for (const option of brace.options) {
      if (expanded.length + results.length >= MAX_BRACE_EXPANSIONS) {
        expanded.push(prefix + option + suffix);
        break;
      }
      results.push(prefix + option + suffix);
    }
  }

  return expanded;
}

function findFirstBraceGroup(
  pattern: string
): { start: number; end: number; options: string[] } | null {
  let depth = 0;
  let start = -1;
  const options: string[] = [];
  let optionStart = -1;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) {
      i++;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) {
        start = i;
        optionStart = i + 1;
      }
      depth++;
    } else if (ch === "," && depth === 1) {
      options.push(pattern.slice(optionStart, i));
      optionStart = i + 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          options.push(pattern.slice(optionStart, i));
          if (options.length > 1) {
            return { start, end: i, options };
          }
          // Single-item braces like `{foo}` are literal
          start = -1;
          options.length = 0;
        }
      }
    }
  }
  return null;
}

function parseSegmentAtoms(segment: string, literalOnly: boolean): SegmentAtom[] {
  const atoms: SegmentAtom[] = [];
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (literalOnly) {
      atoms.push({ kind: "char", value: ch });
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      atoms.push({ kind: "char", value: segment[i + 1]! });
      i++;
      continue;
    }
    if (ch === "*") {
      // Collapse consecutive `*` atoms into one
      const prev = atoms[atoms.length - 1];
      if (!prev || prev.kind !== "star") {
        atoms.push({ kind: "star" });
      }
      continue;
    }
    if (ch === "?") {
      atoms.push({ kind: "any" });
      continue;
    }
    if (ch === "[") {
      const closeIdx = segment.indexOf("]", i + 1);
      if (closeIdx !== -1) {
        const parsed = parseCharClass(segment.slice(i + 1, closeIdx));
        atoms.push(parsed);
        i = closeIdx;
        continue;
      }
    }
    atoms.push({ kind: "char", value: ch });
  }
  return atoms;
}

function parseCharClass(body: string): SegmentAtom {
  let idx = 0;
  let negated = false;
  if (body.startsWith("!") || body.startsWith("^")) {
    negated = true;
    idx = 1;
  }
  const chars = new Set<string>();
  while (idx < body.length) {
    const startChar = body[idx]!;
    if (idx + 2 < body.length && body[idx + 1] === "-") {
      const endChar = body[idx + 2]!;
      const startCode = startChar.charCodeAt(0);
      const endCode = endChar.charCodeAt(0);
      const lo = Math.min(startCode, endCode);
      const hi = Math.max(startCode, endCode);
      for (let code = lo; code <= hi; code++) {
        const c = String.fromCharCode(code);
        if (c !== "/") {
          chars.add(c);
        }
      }
      idx += 3;
    } else {
      if (startChar !== "/") {
        chars.add(startChar);
      }
      idx++;
    }
  }
  return { kind: "class", chars, negated };
}

function singleCharAtomsIntersect(a: SegmentAtom, b: SegmentAtom): boolean {
  if (a.kind === "star" || b.kind === "star") return true;

  if (a.kind === "any") {
    if (b.kind === "any") return true;
    if (b.kind === "char") return b.value !== "/";
    return b.negated || b.chars.size > 0;
  }
  if (b.kind === "any") {
    return singleCharAtomsIntersect(b, a);
  }
  if (a.kind === "char" && b.kind === "char") {
    return a.value === b.value && a.value !== "/";
  }
  if (a.kind === "char" && b.kind === "class") {
    if (a.value === "/") return false;
    return b.negated ? !b.chars.has(a.value) : b.chars.has(a.value);
  }
  if (a.kind === "class" && b.kind === "char") {
    return singleCharAtomsIntersect(b, a);
  }
  if (a.kind === "class" && b.kind === "class") {
    if (a.negated && b.negated) {
      // Complement of finite union over non-'/' alphabet is always non-empty
      return true;
    }
    if (!a.negated && !b.negated) {
      for (const c of a.chars) {
        if (c !== "/" && b.chars.has(c)) return true;
      }
      return false;
    }
    if (!a.negated && b.negated) {
      for (const c of a.chars) {
        if (c !== "/" && !b.chars.has(c)) return true;
      }
      return false;
    }
    // a.negated && !b.negated
    for (const c of b.chars) {
      if (c !== "/" && !a.chars.has(c)) return true;
    }
    return false;
  }
  return false;
}

/**
 * Exact DP check for whether two single path-segment atom lists can match
 * at least one common non-empty filename segment.
 */
function segmentAtomsIntersect(a: SegmentAtom[], b: SegmentAtom[]): boolean {
  const memo = new Map<string, boolean>();
  const visiting = new Set<string>();

  function dp(i: number, j: number, nonEmpty: boolean): boolean {
    if (i === a.length && j === b.length) {
      return nonEmpty;
    }
    const key = `${i}:${j}:${nonEmpty ? 1 : 0}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    if (visiting.has(key)) return false;

    visiting.add(key);
    let result = false;

    const atomA = i < a.length ? a[i] : undefined;
    const atomB = j < b.length ? b[j] : undefined;

    if (atomA?.kind === "star" && atomB?.kind === "star") {
      // Either star skips 0 chars, or both stars jointly consume 1+ chars
      result =
        dp(i + 1, j, nonEmpty) ||
        dp(i, j + 1, nonEmpty) ||
        (!nonEmpty && dp(i, j, true));
    } else if (atomA?.kind === "star") {
      // Star in A matches 0 chars, or consumes B's current single-char atom
      result =
        dp(i + 1, j, nonEmpty) ||
        (atomB !== undefined &&
          singleCharAtomsIntersect({ kind: "any" }, atomB) &&
          dp(i, j + 1, true));
    } else if (atomB?.kind === "star") {
      // Star in B matches 0 chars, or consumes A's current single-char atom
      result =
        dp(i, j + 1, nonEmpty) ||
        (atomA !== undefined &&
          singleCharAtomsIntersect(atomA, { kind: "any" }) &&
          dp(i + 1, j, true));
    } else if (atomA !== undefined && atomB !== undefined) {
      if (singleCharAtomsIntersect(atomA, atomB)) {
        result = dp(i + 1, j + 1, true);
      }
    }

    visiting.delete(key);
    memo.set(key, result);
    return result;
  }

  return dp(0, 0, false);
}

function segmentListsIntersect(
  segsA: string[],
  literalA: boolean,
  segsB: string[],
  literalB: boolean
): boolean {
  const atomsA = segsA.map((s) =>
    !literalA && s === "**" ? null : parseSegmentAtoms(s, literalA)
  );
  const atomsB = segsB.map((s) =>
    !literalB && s === "**" ? null : parseSegmentAtoms(s, literalB)
  );

  const memo = new Map<string, boolean>();

  function dp(i: number, j: number): boolean {
    if (i === atomsA.length && j === atomsB.length) return true;
    const key = `${i}:${j}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    const aIsGlobstar = i < atomsA.length && atomsA[i] === null;
    const bIsGlobstar = j < atomsB.length && atomsB[j] === null;

    let res = false;
    if (aIsGlobstar && bIsGlobstar) {
      // Advance either globstar (covers 0, 1, or many matched segments)
      res = dp(i + 1, j) || dp(i, j + 1);
    } else if (aIsGlobstar) {
      // Match 0 segments OR consume segment j from B (if j can match a valid segment)
      res =
        dp(i + 1, j) ||
        (j < atomsB.length &&
          atomsB[j] !== null &&
          segmentAtomsIntersect([{ kind: "star" }], atomsB[j]!) &&
          dp(i, j + 1));
    } else if (bIsGlobstar) {
      res =
        dp(i, j + 1) ||
        (i < atomsA.length &&
          atomsA[i] !== null &&
          segmentAtomsIntersect(atomsA[i]!, [{ kind: "star" }]) &&
          dp(i + 1, j));
    } else if (i < atomsA.length && j < atomsB.length) {
      res =
        segmentAtomsIntersect(atomsA[i]!, atomsB[j]!) && dp(i + 1, j + 1);
    }

    memo.set(key, res);
    return res;
  }

  return dp(0, 0);
}

/**
 * Matches a concrete file path against a glob pattern (`**`, `*`, `?`, `[...]`, `{a,b}`).
 */
export function matchGlob(pattern: string, filePath: string): boolean {
  const normFile = normalizePathOrGlob(filePath, false);
  if (!normFile) return false;
  const fileSegs = normFile.split("/").filter(Boolean);

  for (const branch of expandBraces(pattern)) {
    const normPattern = normalizePathOrGlob(branch, true);
    if (!normPattern) continue;
    const patSegs = normPattern.split("/").filter(Boolean);
    if (segmentListsIntersect(patSegs, false, fileSegs, true)) {
      return true;
    }
  }
  return false;
}

/**
 * Exact intersection test: returns true if there exists at least one file path
 * that simultaneously matches both `globA` and `globB`.
 */
export function globsIntersect(globA: string, globB: string): boolean {
  const branchesA = expandBraces(globA);
  const branchesB = expandBraces(globB);

  for (const a of branchesA) {
    const normA = normalizePathOrGlob(a, true);
    if (!normA) continue;
    const segsA = normA.split("/").filter(Boolean);

    for (const b of branchesB) {
      const normB = normalizePathOrGlob(b, true);
      if (!normB) continue;
      const segsB = normB.split("/").filter(Boolean);

      if (segmentListsIntersect(segsA, false, segsB, false)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Checks whether two task write_scope glob lists overlap on any path.
 */
export function writeScopesOverlap(
  scopeA: readonly string[],
  scopeB: readonly string[]
): { overlaps: boolean; globA?: string; globB?: string } {
  for (const a of scopeA) {
    for (const b of scopeB) {
      if (globsIntersect(a, b)) {
        return { overlaps: true, globA: a, globB: b };
      }
    }
  }
  return { overlaps: false };
}

/**
 * Matches a list of changed file paths against protected path glob rules.
 */
export function matchesProtectedPaths(
  changedFiles: readonly string[],
  protectedPaths: readonly string[]
): ProtectedPathMatch {
  const matchedFiles = new Set<string>();
  const matchedRules: Array<{ file: string; rule: string }> = [];

  for (const file of changedFiles) {
    const norm = normalizePathOrGlob(file, false);
    for (const rule of protectedPaths) {
      if (matchGlob(rule, norm)) {
        matchedFiles.add(norm);
        matchedRules.push({ file: norm, rule });
        break;
      }
    }
  }

  return {
    matched: matchedFiles.size > 0,
    files: [...matchedFiles],
    matchedRules,
  };
}

/**
 * Validates a Sprint Task DAG via Kahn's topological sort algorithm.
 * Rejects duplicate IDs, unknown dependencies, self-dependencies, and cycles.
 * Also reports static write_scope overlaps between unrelated tasks so callers
 * can understand which tasks will serialize at claim/unblock time.
 */
export function validateTaskDag(tasks: readonly DagTaskInput[]): DagValidationResult {
  const errors: string[] = [];
  const taskMap = new Map<string, DagTaskInput>();

  for (const task of tasks) {
    if (!task.task_id.trim()) {
      errors.push("Task ID must be a non-empty string");
      continue;
    }
    if (taskMap.has(task.task_id)) {
      errors.push(`Duplicate task_id detected: ${task.task_id}`);
      continue;
    }
    taskMap.set(task.task_id, task);
  }

  const dependents = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const taskId of taskMap.keys()) {
    dependents.set(taskId, []);
    inDegree.set(taskId, 0);
  }

  for (const task of taskMap.values()) {
    const seenDeps = new Set<string>();
    for (const depId of task.depends_on) {
      if (depId === task.task_id) {
        errors.push(`Self-dependency cycle detected on task ${task.task_id}`);
        continue;
      }
      if (!taskMap.has(depId)) {
        errors.push(`Task ${task.task_id} depends on unknown task ${depId}`);
        continue;
      }
      if (seenDeps.has(depId)) continue;
      seenDeps.add(depId);

      dependents.get(depId)!.push(task.task_id);
      inDegree.set(task.task_id, (inDegree.get(task.task_id) ?? 0) + 1);
    }
  }

  if (errors.length > 0) {
    return {
      valid: false,
      topologicalOrder: [],
      errors,
      staticScopeOverlaps: [],
    };
  }

  // Kahn's topological sort with deterministic lexical ordering
  const queue: string[] = [];
  for (const [taskId, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(taskId);
  }
  queue.sort();

  const topologicalOrder: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    topologicalOrder.push(current);

    const nextNodes = dependents.get(current) ?? [];
    for (const dependentId of nextNodes) {
      const nextDeg = (inDegree.get(dependentId) ?? 1) - 1;
      inDegree.set(dependentId, nextDeg);
      if (nextDeg === 0) {
        queue.push(dependentId);
        queue.sort();
      }
    }
  }

  if (topologicalOrder.length !== taskMap.size) {
    const remaining = [...inDegree.entries()]
      .filter(([, deg]) => deg > 0)
      .map(([id]) => id)
      .sort();
    const cyclePath = findCyclePath(remaining, taskMap);
    return {
      valid: false,
      topologicalOrder: [],
      errors: [
        `Cyclic dependency detected in sprint DAG: ${cyclePath.join(" -> ")}`,
      ],
      cyclePath,
      staticScopeOverlaps: [],
    };
  }

  // Compute reachability so we only flag write_scope overlaps between tasks
  // that are NOT already ordered by depends_on edges.
  const ancestors = new Map<string, Set<string>>();
  for (const taskId of topologicalOrder) {
    const set = new Set<string>();
    const task = taskMap.get(taskId)!;
    for (const dep of task.depends_on) {
      set.add(dep);
      const depAnc = ancestors.get(dep);
      if (depAnc) {
        for (const a of depAnc) set.add(a);
      }
    }
    ancestors.set(taskId, set);
  }

  const staticScopeOverlaps: ScopeOverlapPair[] = [];
  const taskList = [...taskMap.values()];
  for (let i = 0; i < taskList.length; i++) {
    for (let j = i + 1; j < taskList.length; j++) {
      const a = taskList[i]!;
      const b = taskList[j]!;
      const ordered =
        ancestors.get(a.task_id)?.has(b.task_id) ||
        ancestors.get(b.task_id)?.has(a.task_id);
      if (ordered) continue;

      const overlap = writeScopesOverlap(a.write_scope, b.write_scope);
      if (overlap.overlaps && overlap.globA && overlap.globB) {
        staticScopeOverlaps.push({
          task_a: a.task_id,
          task_b: b.task_id,
          glob_a: overlap.globA,
          glob_b: overlap.globB,
        });
      }
    }
  }

  return {
    valid: true,
    topologicalOrder,
    errors: [],
    staticScopeOverlaps,
  };
}

function findCyclePath(
  remainingIds: readonly string[],
  taskMap: Map<string, DagTaskInput>
): string[] {
  const remainingSet = new Set(remainingIds);
  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const stack: string[] = [];

  function dfs(node: string): string[] | null {
    state.set(node, 1);
    stack.push(node);

    const task = taskMap.get(node);
    if (task) {
      for (const dep of task.depends_on) {
        if (!remainingSet.has(dep)) continue;
        const st = state.get(dep) ?? 0;
        if (st === 1) {
          const idx = stack.indexOf(dep);
          return [...stack.slice(idx), dep];
        }
        if (st === 0) {
          const found = dfs(dep);
          if (found) return found;
        }
      }
    }

    stack.pop();
    state.set(node, 2);
    return null;
  }

  for (const id of remainingIds) {
    if ((state.get(id) ?? 0) === 0) {
      const cycle = dfs(id);
      if (cycle) return cycle;
    }
  }
  return [...remainingIds];
}

/**
 * Checks whether a single task can be unblocked / claimed right now:
 * 1. All `depends_on` tasks must be in `merged` status.
 * 2. No currently `in_progress` task (other than itself) may have an overlapping `write_scope`.
 */
export function checkTaskUnblockable(
  task: DagTaskInput,
  allTasks: readonly DagTaskInput[]
): { unblockable: boolean; reason?: string; blockingTaskId?: string } {
  const byId = new Map(allTasks.map((t) => [t.task_id, t]));

  for (const depId of task.depends_on) {
    const dep = byId.get(depId);
    if (!dep || dep.status !== "merged") {
      return {
        unblockable: false,
        reason: "dependency_not_merged",
        blockingTaskId: depId,
      };
    }
  }

  for (const other of allTasks) {
    if (other.task_id === task.task_id) continue;
    if (other.status !== "in_progress") continue;
    const overlap = writeScopesOverlap(task.write_scope, other.write_scope);
    if (overlap.overlaps) {
      return {
        unblockable: false,
        reason: "write_scope_overlap",
        blockingTaskId: other.task_id,
      };
    }
  }

  return { unblockable: true };
}

/**
 * Re-evaluates all tasks in a sprint and returns:
 * - `newlyReady`: tasks transitioning from `backlog`/`blocked` -> `ready`
 * - `newlySerialized`: `ready` tasks that now overlap an `in_progress` task's `write_scope`
 *   and must be held back (`blocked`) until the overlapping task finishes
 */
export function evaluateTaskReadiness(
  allTasks: readonly DagTaskInput[],
  contractsFrozen: boolean
): {
  newlyReady: string[];
  newlySerialized: Array<{ task_id: string; blocking_task_id: string }>;
} {
  if (!contractsFrozen) {
    return { newlyReady: [], newlySerialized: [] };
  }

  const newlyReady: string[] = [];
  const newlySerialized: Array<{ task_id: string; blocking_task_id: string }> = [];

  for (const task of allTasks) {
    if (task.status === "backlog" || task.status === "blocked") {
      const check = checkTaskUnblockable(task, allTasks);
      if (check.unblockable) {
        newlyReady.push(task.task_id);
      }
    } else if (task.status === "ready") {
      const check = checkTaskUnblockable(task, allTasks);
      if (!check.unblockable && check.blockingTaskId) {
        newlySerialized.push({
          task_id: task.task_id,
          blocking_task_id: check.blockingTaskId,
        });
      }
    }
  }

  return { newlyReady, newlySerialized };
}

/**
 * Selects a PR reviewer enforcing cross-model review whenever possible:
 * - Excludes the author (`authorAgentId`), paused agents, and offline agents.
 * - Priority 1: Any clocked-in agent with a DIFFERENT `model_family` than `authorModelFamily`
 *   (e.g., `anthropic` -> `openai` or `google`).
 * - Priority 2: Fallback to same `model_family` ONLY if no cross-model agent is clocked in
 *   (and `strictCrossModelOnly` is false).
 * - Tie-breaker: prefers agents with `"review"` capability, idle/online status,
 *   fewest `active_reviews`, then lexical `agent_id`.
 */
export function selectCrossModelReviewer(
  authorAgentId: string,
  authorModelFamily: ModelFamily,
  candidates: readonly ReviewerCandidate[],
  options: { strictCrossModelOnly?: boolean } = {}
): ReviewerSelection {
  const eligible = candidates.filter(
    (c) =>
      c.agent_id !== authorAgentId &&
      !c.paused &&
      c.status !== "offline" &&
      c.status !== "disconnected"
  );

  if (eligible.length === 0) {
    return {
      reviewer_agent_id: null,
      reviewer_model_family: null,
      cross_model: false,
      fallback_used: false,
      reason: "no_eligible_reviewer_clocked_in",
    };
  }

  const sortCandidates = (list: ReviewerCandidate[]): ReviewerCandidate[] =>
    [...list].sort((a, b) => {
      // Dedicated @verifier role takes top priority (including parked_waiting verifiers!)
      const aVerifier = a.role === "verifier" ? 0 : 1;
      const bVerifier = b.role === "verifier" ? 0 : 1;
      if (aVerifier !== bVerifier) return aVerifier - bVerifier;

      const aCanReview = a.capabilities?.includes("review") ? 0 : 1;
      const bCanReview = b.capabilities?.includes("review") ? 0 : 1;
      if (aCanReview !== bCanReview) return aCanReview - bCanReview;

      const aAvailable =
        a.status === "parked_waiting" || a.status === "idle" || a.status === "active"
          ? 0
          : 1;
      const bAvailable =
        b.status === "parked_waiting" || b.status === "idle" || b.status === "active"
          ? 0
          : 1;
      if (aAvailable !== bAvailable) return aAvailable - bAvailable;

      const aReviews = a.active_reviews ?? 0;
      const bReviews = b.active_reviews ?? 0;
      if (aReviews !== bReviews) return aReviews - bReviews;

      return a.agent_id.localeCompare(b.agent_id);
    });

  const crossModelPool = eligible.filter(
    (c) => c.model_family !== authorModelFamily
  );

  if (crossModelPool.length > 0) {
    const chosen = sortCandidates(crossModelPool)[0]!;
    return {
      reviewer_agent_id: chosen.agent_id,
      reviewer_model_family: chosen.model_family,
      cross_model: true,
      fallback_used: false,
      reason: `cross_model_assigned:${authorModelFamily}->${chosen.model_family}`,
    };
  }

  if (options.strictCrossModelOnly) {
    return {
      reviewer_agent_id: null,
      reviewer_model_family: null,
      cross_model: false,
      fallback_used: false,
      reason: "no_cross_model_family_clocked_in",
    };
  }

  const chosen = sortCandidates(eligible)[0]!;
  return {
    reviewer_agent_id: chosen.agent_id,
    reviewer_model_family: chosen.model_family,
    cross_model: false,
    fallback_used: true,
    reason: `same_family_fallback:${authorModelFamily}`,
  };
}

// ============================================================================
// V2 Autonomous Micro-Swarm Algorithms (Deadlock Breaker, RFC Consensus, Roles)
// ============================================================================

export type SwarmHandle = "@builder-a" | "@builder-b" | "@verifier";
export type SwarmRole = "architect" | "builder" | "verifier";

export interface LeaseWaitEdge {
  waiter_handle: string;
  holder_handle: string;
  path: string;
  lease_id: string;
  waiting_since_ms: number;
  holder_task_priority?: number; // lower number = higher priority (default 10)
  holder_claimed_at_ms?: number;
  lease_acquired_at_ms?: number;
}

export interface DeadlockResolution {
  detected: boolean;
  cycle_handles: string[];
  victim_holder_handle?: string;
  victim_path?: string;
  victim_lease_id?: string;
  unblocked_waiter_handle?: string;
  oldest_edge_age_ms?: number;
}

/**
 * Deterministic 2-node / 3-node circular wait-for graph cycle detector & breaker.
 * Inspects wait edges that have persisted >= `minAgeMs` (default 30_000 ms).
 * When a cycle exists (`A -> B -> A` or `A -> B -> C -> A`), deterministically
 * selects the lower-priority / newer task's lease as the victim to revoke/yield.
 */
export function findCircularWaitDeadlock(
  edges: readonly LeaseWaitEdge[],
  nowMs: number,
  minAgeMs = 30_000
): DeadlockResolution {
  const mature = edges.filter(
    (e) =>
      e.waiter_handle !== e.holder_handle &&
      nowMs - e.waiting_since_ms >= minAgeMs
  );
  if (mature.length < 2) {
    return { detected: false, cycle_handles: [] };
  }

  // Adjacency map: waiter -> outgoing mature wait edges (sorted deterministically)
  const adj = new Map<string, LeaseWaitEdge[]>();
  const nodes = new Set<string>();
  for (const e of mature) {
    nodes.add(e.waiter_handle);
    nodes.add(e.holder_handle);
    let list = adj.get(e.waiter_handle);
    if (!list) {
      list = [];
      adj.set(e.waiter_handle, list);
    }
    list.push(e);
  }
  for (const list of adj.values()) {
    list.sort(
      (a, b) =>
        a.holder_handle.localeCompare(b.holder_handle) ||
        a.path.localeCompare(b.path)
    );
  }

  const sortedNodes = [...nodes].sort();
  const visitState = new Map<string, 0 | 1 | 2>();
  const nodeStack: string[] = [];
  const edgeStack: LeaseWaitEdge[] = [];

  function dfs(u: string): { handles: string[]; cycleEdges: LeaseWaitEdge[] } | null {
    visitState.set(u, 1);
    nodeStack.push(u);

    for (const edge of adj.get(u) ?? []) {
      const v = edge.holder_handle;
      const st = visitState.get(v) ?? 0;
      if (st === 1) {
        const idx = nodeStack.indexOf(v);
        const handles = [...nodeStack.slice(idx), v];
        const cycleEdges = [...edgeStack.slice(idx), edge];
        return { handles, cycleEdges };
      }
      if (st === 0) {
        edgeStack.push(edge);
        const found = dfs(v);
        edgeStack.pop();
        if (found) return found;
      }
    }

    nodeStack.pop();
    visitState.set(u, 2);
    return null;
  }

  for (const start of sortedNodes) {
    if ((visitState.get(start) ?? 0) === 0) {
      const found = dfs(start);
      if (found && found.cycleEdges.length >= 2) {
        // Pick victim edge whose holder has lowest priority (highest priority number),
        // then newest task claimed_at_ms, then newest lease_acquired_at_ms, then lexical handle desc.
        const ranked = [...found.cycleEdges].sort((a, b) => {
          const prioDiff =
            (b.holder_task_priority ?? 10) - (a.holder_task_priority ?? 10);
          if (prioDiff !== 0) return prioDiff;

          const claimedDiff =
            (b.holder_claimed_at_ms ?? 0) - (a.holder_claimed_at_ms ?? 0);
          if (claimedDiff !== 0) return claimedDiff;

          const acqDiff =
            (b.lease_acquired_at_ms ?? 0) - (a.lease_acquired_at_ms ?? 0);
          if (acqDiff !== 0) return acqDiff;

          return b.holder_handle.localeCompare(a.holder_handle);
        });

        const victim = ranked[0]!;
        const oldestAge = Math.max(
          ...found.cycleEdges.map((e) => Math.max(0, nowMs - e.waiting_since_ms))
        );

        return {
          detected: true,
          cycle_handles: found.handles,
          victim_holder_handle: victim.holder_handle,
          victim_path: victim.path,
          victim_lease_id: victim.lease_id,
          unblocked_waiter_handle: victim.waiter_handle,
          oldest_edge_age_ms: oldestAge,
        };
      }
    }
  }

  return { detected: false, cycle_handles: [] };
}

/**
 * Evaluates autonomous 2-of-3 swarm consensus for Contract RFCs.
 * - In 3-agent swarms, >= 2 distinct approvals approve, >= 2 rejections reject.
 * - In 2-agent swarms, >= 2 approvals approve (unanimous), >= 1 peer rejection rejects.
 * - In 1-agent solo swarms, waits for at least 1 peer unless `allowSoloApprove` is true.
 */
export function evaluateContractRfcConsensus(
  votes: Readonly<Record<string, "approve" | "reject">>,
  activeSwarmSize: number
): {
  status: "pending" | "approved" | "rejected";
  approvals: number;
  rejections: number;
  quorum: number;
} {
  const effectiveSize = Math.max(2, Math.min(3, activeSwarmSize));
  const quorum = 2; // 2-of-3 (or 2-of-2 in 2-agent mode)

  let approvals = 0;
  let rejections = 0;
  for (const vote of Object.values(votes)) {
    if (vote === "approve") approvals++;
    else if (vote === "reject") rejections++;
  }

  if (approvals >= quorum) {
    return { status: "approved", approvals, rejections, quorum };
  }
  const rejectThreshold = effectiveSize === 2 ? 1 : 2;
  if (rejections >= rejectThreshold) {
    return { status: "rejected", approvals, rejections, quorum };
  }
  return { status: "pending", approvals, rejections, quorum };
}

export interface ExistingSwarmMember {
  handle: string;
  device_id: string;
  agent_runtime: string;
  model_family: string;
  role: SwarmRole;
  state: string;
}

/**
 * Deterministically assigns a V2 micro-swarm handle (`@builder-a`, `@builder-b`, `@verifier`)
 * and role (`architect` | `builder` | `verifier`) for a 2-3 agent swarm.
 */
export function assignSwarmHandle(
  existingMembers: readonly ExistingSwarmMember[],
  incoming: {
    device_id: string;
    agent_runtime: string;
    model_family: string;
    preferred_role?: SwarmRole;
    preferred_handle?: SwarmHandle;
  },
  sprintNeedsArchitect: boolean
): { handle: SwarmHandle; role: SwarmRole } | null {
  const canonicalHandles: SwarmHandle[] = ["@builder-a", "@builder-b", "@verifier"];

  // 1. Reconnect: if caller already matches an offline or same-device+runtime+family slot
  const exactReconnect = existingMembers.find(
    (m) =>
      canonicalHandles.includes(m.handle as SwarmHandle) &&
      m.device_id === incoming.device_id &&
      m.agent_runtime === incoming.agent_runtime &&
      m.model_family === incoming.model_family &&
      (!incoming.preferred_handle || m.handle === incoming.preferred_handle)
  );
  if (exactReconnect) {
    const role: SwarmRole =
      exactReconnect.handle === "@verifier"
        ? "verifier"
        : sprintNeedsArchitect && exactReconnect.handle === "@builder-a"
          ? "architect"
          : exactReconnect.role === "architect" && !sprintNeedsArchitect
            ? "builder"
            : exactReconnect.role;
    return { handle: exactReconnect.handle as SwarmHandle, role };
  }

  const occupied = new Set(
    existingMembers
      .filter((m) => m.state !== "offline")
      .map((m) => m.handle)
  );

  // 2. Explicit handle request if free
  if (incoming.preferred_handle && !occupied.has(incoming.preferred_handle)) {
    const h = incoming.preferred_handle;
    const role: SwarmRole =
      h === "@verifier"
        ? "verifier"
        : sprintNeedsArchitect && h === "@builder-a"
          ? "architect"
          : "builder";
    return { handle: h, role };
  }

  // 3. Preferred verifier role -> @verifier when free
  if (incoming.preferred_role === "verifier" && !occupied.has("@verifier")) {
    return { handle: "@verifier", role: "verifier" };
  }

  // 4. First agent on uninitialized sprint takes ephemeral architect duty as @builder-a
  if (sprintNeedsArchitect && !occupied.has("@builder-a")) {
    return { handle: "@builder-a", role: "architect" };
  }

  // 5. Preferred builder / default ordering: @builder-a -> @builder-b -> @verifier
  for (const h of canonicalHandles) {
    if (!occupied.has(h)) {
      return {
        handle: h,
        role: h === "@verifier" ? "verifier" : "builder",
      };
    }
  }

  return null; // Swarm is at max 3-agent micro-swarm capacity
}

/**
 * Counts whitespace-delimited words for strict <= 160-word board body enforcement.
 */
export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}
