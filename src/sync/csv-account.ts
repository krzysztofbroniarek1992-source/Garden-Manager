import type { ExpenseProfile } from "../expenses/model";
import { canonical, covers, dotId, newLog, recordView, same } from "./causal";
import { SyncError, type Operation, type ReplicaLog, type Vector } from "./model";

export type AccountRelationship = "different" | "same-no-id-proof" | "same-stable-bank-ids";
export type AccountPolicy = (first: string, second: string) => AccountRelationship | null;
export interface AccountSource {
  profileId: string;
  rootId: string;
  headId: string;
}
export interface AccountPreview {
  token: string;
  stateRevision: number;
  receiverRevision: number;
  profiles: [AccountSource, AccountSource];
}
export interface AccountDecision extends AccountPreview {
  id: string;
  relation: AccountRelationship;
}
export interface AccountEvidence extends AccountDecision { version: 1 }

export const csvAccountKey = (id: string) => "csvAccountDecisions/" + id;
export const isCsvAccountKey = (key: string) => key.startsWith("csvAccountDecisions/");
const profileKey = (id: string) => "expenseProfiles/" + encodeURIComponent(id);
const invalid = (): never => { throw new SyncError("INVALID", "Niespójny dowód tożsamości rachunku CSV."); };
const blocked = (): never => { throw new SyncError("PRECONDITION", "Profil CSV nie ma jednoznacznego, udowodnionego źródła i bieżącej wersji."); };
function keys(value: unknown, fields: string[]) {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    same(Object.keys(value).sort(), [...fields].sort());
}
function profileId(id: string) {
  if (typeof id !== "string" || !id.trim() || id.length > 200) invalid();
}
function revision(value: number) { return Number.isSafeInteger(value) && value >= 0; }

function sourceAt(log: ReplicaLog, id: string, context: Vector): AccountSource {
  const key = profileKey(id), view = recordView(log, key, context);
  if (view.status !== "value" || view.heads.length !== 1) return blocked();
  const head = log.operations.find(op => dotId(op) === dotId(view.heads[0]));
  const roots = log.operations.filter(op => covers(context, op) && !op.resolution &&
    op.changes.some(change => change.key === key && change.before === null && change.after !== null));
  if (!head || roots.length !== 1) return blocked();
  return { profileId: id, rootId: roots[0].id, headId: head.id };
}

export function previewCsvAccount(log: ReplicaLog, ids: readonly [string, string],
  stateRevision: number, receiverRevision: number, at: Vector = log.known): AccountPreview {
  if (!Array.isArray(ids) || ids.length !== 2 || ids[0] === ids[1]) invalid();
  ids.forEach(profileId);
  const [a, b] = [...ids].sort();
  const profiles: AccountPreview["profiles"] = [sourceAt(log, a, at), sourceAt(log, b, at)];
  return { stateRevision, receiverRevision, profiles, token: canonical({ at, profiles, stateRevision, receiverRevision }) };
}

export function validateCsvAccountDecision(d: AccountDecision) {
  if (!keys(d, ["id", "relation", "token", "stateRevision", "receiverRevision", "profiles"]) ||
      !["different", "same-no-id-proof", "same-stable-bank-ids"].includes(d.relation) ||
      !revision(d.stateRevision) || !revision(d.receiverRevision) || typeof d.token !== "string" || d.token.length > 12000 ||
      !Array.isArray(d.profiles) || d.profiles.length !== 2) invalid();
  newLog(d.id);
  for (const profile of d.profiles) {
    if (!keys(profile, ["profileId", "rootId", "headId"])) invalid();
    profileId(profile.profileId);
    newLog(profile.rootId);
    newLog(profile.headId);
  }
  if (d.profiles[0].profileId >= d.profiles[1].profileId) invalid();
}

export function csvAccountEvidence(log: ReplicaLog, operation: Operation): AccountEvidence {
  const change = operation.changes[0], e = change?.after as unknown as AccountEvidence;
  if (operation.resolution || operation.changes.length !== 1 || change.key !== csvAccountKey(operation.id) ||
      change.before !== null || e?.version !== 1) return invalid();
  const { version: _version, ...decision } = e;
  validateCsvAccountDecision(decision);
  const p = previewCsvAccount(log, [e.profiles[0].profileId, e.profiles[1].profileId],
    e.stateRevision, e.receiverRevision, operation.context);
  if (e.id !== operation.id || p.token !== e.token || !same(p.profiles, e.profiles)) invalid();
  if (e.relation === "same-stable-bank-ids" && e.profiles.some(source => {
    const profile = recordView(log, profileKey(source.profileId), operation.context).value as unknown as ExpenseProfile;
    return profile.options.mapping.transactionId < 0;
  })) invalid();
  return e;
}

/** A relayed assertion is retained as audit evidence. A banking permission
 * additionally needs explicit local confirmation of these exact profile versions. */
export function csvAccountPolicy(log: ReplicaLog, profiles: ExpenseProfile[]): AccountPolicy {
  const records = new Map(profiles.map(profile => [profile.id, profile]));
  const evidence = log.operations.filter(op => op.changes.some(change => isCsvAccountKey(change.key)))
    .map(op => ({ op, proof: csvAccountEvidence(log, op) }));
  const valid = evidence.filter(({ proof }) => proof.profiles.every(source => {
    try {
      const version = sourceAt(log, source.profileId, log.known);
      const value = recordView(log, profileKey(source.profileId)).value;
      return records.has(source.profileId) && same(value, records.get(source.profileId)) && same(version, source);
    } catch (error) {
      if (error instanceof SyncError && error.code === "PRECONDITION") return false;
      throw error;
    }
  }));
  const edges = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    const row = edges.get(a) ?? new Set<string>();
    row.add(b);
    edges.set(a, row);
  };
  for (const { proof } of valid) if (proof.relation !== "different") {
    const [a, b] = proof.profiles.map(source => source.profileId);
    link(a, b); link(b, a);
  }
  const component = (start: string) => {
    const seen = new Set([start]);
    for (const id of seen) for (const other of edges.get(id) ?? []) seen.add(other);
    return seen;
  };
  const contradictory = new Set<string>();
  for (const { proof } of valid) if (proof.relation === "different") {
    const [a, b] = proof.profiles.map(source => source.profileId), connected = component(a);
    if (connected.has(b)) for (const id of connected) contradictory.add(id);
  }
  return (left, right) => {
    if (contradictory.has(left) || contradictory.has(right)) return null;
    const ids = [left, right].sort();
    const matching = valid.filter(({ proof }) => same(proof.profiles.map(profile => profile.profileId), ids));
    const own = matching.find(({ op }) => op.origin === log.installation);
    if (!own || matching.some(({ proof }) => proof.relation !== own.proof.relation)) return null;
    return own.proof.relation;
  };
}
