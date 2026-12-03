import { timeBranch } from "./time-branch-model";
import { keyParts } from "./basic";
import { bankParents, existingCsvTransition, standaloneCsvImport } from "./bank";
import { canonical, covers, dominates, dotId, join, parallelGroupFront, recordMutations, recordView, same } from "./causal";
import { SyncError, syncLimits, type Json, type Mutation, type Operation, type ReplicaLog, type Vector } from "./model";
import { coherentRecordBase, isDecisionKey } from "./resolution-model";

export const groupDecisionKey = (id: string) => "groupDecisions/" + encodeURIComponent(id);
export const isGroupDecisionKey = (key: string) => key.startsWith("groupDecisions/");
export const groupBusinessWrites = (operation: Operation) => recordMutations(operation).filter(change =>
  !isDecisionKey(change.key) && !isGroupDecisionKey(change.key) && !change.key.startsWith("localTimeBranches/"));

function object(value: Json | undefined): value is Record<string, Json> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** References used by the existing basic, visit and bank adapters. Inspect
 * both sides so a removal or retargeting cannot hide the previous dependency. */
export function groupParents(change: Mutation): string[] {
  const { kind } = keyParts(change.key);
  const keys = new Set<string>();
  const add = (collection: string, id: Json | undefined) => {
    if (typeof id === "string" && id) keys.add(collection + "/" + encodeURIComponent(id));
  };
  for (const value of [change.before, change.after]) {
    if (!object(value)) continue;
    // Old journals can contain opaque bank records accepted before the strict
    // bank adapter. A malformed parent list cannot authorize a group outcome.
    try {
      for (const key of bankParents({ ...change, after: value })) keys.add(key);
    } catch {
      throw new SyncError("INVALID", "Nieprawidłowe zależności bankowe w historii grupy.");
    }
    if (kind === "gardens") add("clients", value.clientId);
    if (kind === "visits" && object(value.job)) {
      add("gardens", value.job.gardenId);
      add("taskOccurrences", value.job.taskOccurrenceId);
      if (Array.isArray(value.job.materials)) {
        for (const material of value.job.materials) if (object(material)) add("materialCatalog", material.catalogId);
      }
    }
    if (kind === "expenses") {
      add("expenseCategories", value.categoryId);
      if (Array.isArray(value.history)) {
        for (const entry of value.history) if (object(entry)) add("expenseCategories", entry.categoryId);
      }
    }
    if (kind === "shoppingItems") {
      add("expenses", value.expenseId);
      add("visits", value.jobId);
    }
    if (kind === "notes" || kind === "todos") {
      add("clients", value.clientId);
      add("gardens", value.gardenId);
      add("visits", value.jobId);
    }
    if (kind === "reports") add("visits", value.jobId);
  }
  return [...keys].sort();
}

/** The graph is drawn from source writes, never from receiver receipt stages.
 * A stable cut comes only from the seed's proven common record ancestry.
 * Writes after the cut expand all overlapping groups. References whose writes
 * are entirely in the cut are prerequisites, not records to overwrite. */
export function planResolutionGroup(log: ReplicaLog, seed: string, at: Vector = log.known,
  version: 1 | 2 | 3 | 4 = 1, expand?: (operation: Operation) => readonly Operation[],
  anchor?: { id: string; context: Vector }) {
  if (!dominates(log.known, at)) throw new SyncError("PRECONDITION", "Brak historii planu grupy.");
  if (anchor && (version === 1 || !dominates(at, anchor.context)))
    throw new SyncError("PRECONDITION", "Historyczny konflikt jest poza kontekstem decyzji.");
  const frontier = recordView(log, seed, anchor?.context ?? at);
  const parallel = version >= 3 && !anchor && frontier.status === "value"
    ? parallelGroupFront(log, seed, at) : [];
  if (frontier.status !== "conflict" && parallel.length < 2)
    throw new SyncError("PRECONDITION", "Rekord nie ma konfliktu lub równoległych dowodów w tym kontekście.");
  const operations = log.operations.filter(operation => covers(at, operation));
  const sources = new Map(operations.map(operation => [dotId(operation), operation]));
  const originOf = (dot: { origin: string; sequence: number }) => sources.get(dotId(dot))!;
  const root = coherentRecordBase({ ...log, operations }, seed, parallel.length ? parallel : frontier.heads.map(originOf));
  let cut: Vector = {};
  for (const head of root.heads) {
    let source = originOf(head);
    // A branch can observe a foreign write without extending that write.
    // Keep the cut causally closed and use the branch's owned ordinary
    // ancestor. Record ancestry itself is still computed by recordBase.
    if (version >= 2) {
      const byId = new Map(operations.map(operation => [operation.id, operation]));
      let branch = timeBranch(source, same);
      let steps = 0;
      while (branch) {
        const parent = byId.get(branch.parentId);
        if (!parent || parent.origin !== source.origin || parent.sequence >= source.sequence || ++steps > syncLimits.operations)
          throw new SyncError("INVALID", "Nieprawidłowa granica własnej gałęzi czasu.");
        source = parent;
        branch = timeBranch(source, same);
      }
    }
    cut = join(cut, { ...source.context, [source.origin]: source.sequence });
  }
  const writes = new Map<string, { operation: Operation; changes: Mutation[]; change: Mutation }[]>();
  for (const operation of operations) {
    const changes = groupBusinessWrites(operation);
    for (const change of changes) {
      const row = { operation, changes, change };
      const prior = writes.get(change.key);
      if (prior) prior.push(row);
      else writes.set(change.key, [row]);
    }
  }
  const targets = new Set([seed]);
  const prerequisites = new Set<string>();
  const bankPrerequisites = new Set<string>();
  const references = new Map<string, Set<string>>();
  const groups = new Map<string, Operation>();
  const evidence = new Map<string, Operation>();
  const recordReference = (key: string, parent: string, bankReadOnly = false) => {
    const related = references.get(key) ?? new Set<string>();
    related.add(parent);
    references.set(key, related);
    if (bankReadOnly) {
      // The bank replay proves the exact source version and applied origin.
      // An original import is read-only even when newer than the seed's cut.
      bankPrerequisites.add(parent);
      prerequisites.add(parent);
      return;
    }
    const before = recordView(log, parent, cut);
    const current = recordView(log, parent, at);
    // Identical independent parent snapshots are only read dependencies.
    // Do not turn their equality into a write joining independent roots.
    if (current.status === "conflict" || current.status !== before.status ||
      canonical(current.value) !== canonical(before.value)) targets.add(parent);
    else prerequisites.add(parent);
  };
  // Historical v1 envelopes must be checked with their exact planner.
  if (version === 1) {
    // Follow stable dependencies as well as writable members. A stable parent
    // can itself depend on another record whose history is not in the cut.
    const visited = new Set<string>();
    const queue = new Set<string>(targets);
    for (const key of queue) {
      visited.add(key);
      if (!targets.has(key)) {
        const current = recordView(log, key, cut);
        for (const parent of groupParents({ key, before: null, after: current.value })) {
          recordReference(key, parent);
          if (!visited.has(parent)) queue.add(parent);
        }
        continue;
      }
      if (targets.size > syncLimits.changes - 1) throw new SyncError("LIMIT", "Grupa przekracza limit jednej operacji.");
      for (const row of writes.get(key) ?? []) {
        if (covers(cut, row.operation)) continue;
        const id = dotId(row.operation);
        evidence.set(id, row.operation);
        if (row.changes.length > 1) groups.set(id, row.operation);
        for (const change of row.changes) {
          targets.add(change.key);
          if (!visited.has(change.key)) queue.add(change.key);
        }
        for (const parent of groupParents(row.change)) {
          recordReference(key, parent);
          if (!visited.has(parent)) queue.add(parent);
        }
      }
    }
  } else {
    // Every key is processed once per role. Promotion from a dependency to
    // a write member revisits its full source history, regardless of order.
    const queue = [seed];
    const queued = new Set(queue);
    const visited = new Map<string, "dependency" | "member">();
    const enqueue = (key: string) => {
      const role = targets.has(key) ? "member" : "dependency";
      const last = visited.get(key);
      if (last === "member" || last === role || queued.has(key)) return;
      queued.add(key);
      queue.push(key);
      if (queue.length > 2 * syncLimits.changes)
        throw new SyncError("LIMIT", "Przekroczono limit grafu uzgodnienia.");
    };
    const operationsToVisit: Operation[] = [];
    const queuedOperations = new Set<string>();
    const enqueueOperation = (operation: Operation) => {
      if (queuedOperations.has(operation.id)) return;
      if (!covers(at, operation)) throw new SyncError("INVALID", "Źródło grupy wykracza poza kontekst.");
      queuedOperations.add(operation.id);
      operationsToVisit.push(operation);
    };
    for (const operation of parallel) enqueueOperation(operation);
    const reference = (row: Mutation) => {
      for (const parent of groupParents(row)) {
        recordReference(row.key, parent, version === 4 && existingCsvTransition(row));
        enqueue(parent);
      }
    };
    let nextKey = 0, nextOperation = 0;
    while (nextKey < queue.length || nextOperation < operationsToVisit.length) {
      if (targets.size >= syncLimits.changes)
        throw new SyncError("LIMIT", "Grupa przekracza limit jednej operacji.");
      if (nextOperation < operationsToVisit.length) {
        const operation = operationsToVisit[nextOperation++];
        const changes = groupBusinessWrites(operation);
        const id = dotId(operation);
        evidence.set(id, operation);
        if (changes.length > 1) groups.set(id, operation);
        for (const change of changes) {
          targets.add(change.key);
          enqueue(change.key);
          reference(change);
        }
        // A prior decision is itself atomic, including the original source
        // groups it acknowledged. A newer stable cut must not hide them.
        for (const prior of expand?.(operation) ?? []) enqueueOperation(prior);
        continue;
      }
      const key = queue[nextKey++];
      queued.delete(key);
      const member = targets.has(key);
      visited.set(key, member ? "member" : "dependency");
      if (!member) {
        // The import's immutable row and profile are verified by the bank
        // adapter. Do not promote its other, untouched rows to group writes.
        if (bankPrerequisites.has(key)) continue;
        reference({ key, before: null, after: recordView(log, key, cut).value });
        continue;
      }
      for (const row of writes.get(key) ?? []) {
        if (!covers(cut, row.operation) &&
            !(version === 4 && key.startsWith("expenses/") && standaloneCsvImport(row.operation)))
          enqueueOperation(row.operation);
      }
    }
  }
  const records = [...targets].sort().map(key => {
    const view = recordView(log, key, at);
    return {
      key,
      view,
      base: version >= 2 && view.heads.length > 1
        ? coherentRecordBase({ ...log, operations }, key, view.heads.map(originOf))
        : recordView(log, key, cut),
      rootOperations: (writes.get(key) ?? []).filter(({ operation, change }) =>
        !operation.resolution && change.before === null && change.after !== null).map(row => row.operation.id).sort(),
      alternatives: view.heads.map(dot => {
        const operation = originOf(dot);
        return { operationId: operation.id, ...groupBusinessWrites(operation).find(change => change.key === key)! };
      }),
      requiresIntent: true as const,
    };
  });
  const sortedOperations = (rows: Map<string, Operation>) => [...rows.keys()].sort().map(id => rows.get(id)!);
  const dependencies = [...prerequisites].filter(key => !targets.has(key)).sort().map(key => ({
    key, view: recordView(log, key, bankPrerequisites.has(key) ? at : cut),
  }));
  return {
    seed, context: structuredClone(at), cut,
    token: canonical(anchor ? { seed, context: at, recovery: anchor.id } : { seed, context: at }),
    recovery: anchor?.id ?? null,
    parallel: parallel.map(operation => operation.id),
    records, groups: sortedOperations(groups), sources: sortedOperations(evidence), dependencies,
    references: [...references.keys()].sort().map(key => ({ key, parents: [...references.get(key)!].sort() })),
  };
}
