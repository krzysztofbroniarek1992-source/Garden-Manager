import type { Data } from "../domain";
import { validateData } from "../data/repository";
import { ApplyBlocked, applyBasic, basicKinds, eligibility, keyParts } from "./basic";
import { canonical, covers, dotId, recordView, same } from "./causal";
import { validateFinanceValue } from "./finance";
import { groupBusinessWrites, groupDecisionKey, isGroupDecisionKey, planResolutionGroup } from "./group-plan";
import { SyncError, syncLimits, type Json, type Mutation, type Operation, type ReplicaLog } from "./model";
import { businessRecords } from "./records";
import { coherentRecordBase, financialSources, validateFinancialIntent, verifyFinancialEvidence, type FinancialEvidence, type FinancialIntent } from "./resolution-model";
import { applyFinancialEvidence, hasFinancialDecision, reconstructFinancialResult } from "./resolutions";
import { validateSourceApprovalTransition, validateSourceHistoryTransition, type VisitUnit } from "./visits";

type MemberIntent =
  | { key: string; kind: "retain" }
  | { key: string; kind: "source"; operationId: string }
  | { key: string; kind: "financial"; evidenceId: string; intent: FinancialIntent };

export interface GroupDecisionRequest {
  id: string;
  seed: string;
  token: string;
  stateRevision: number;
  rationale: string;
  members: MemberIntent[];
}
interface GroupEvidence {
  version: 1 | 2;
  id: string;
  seed: string;
  token: string;
  rationale: string;
  at: number;
  members: MemberIntent[];
  sources: string[];
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const id = (v: unknown): v is string => typeof v === "string" && uuid.test(v);
const text = (v: unknown, length: number): v is string => typeof v === "string" && !!v.trim() && v.length <= length;
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const json = (v: unknown): Json => JSON.parse(JSON.stringify(v));
const invalid = (message: string): never => { throw new SyncError("INVALID", "GROUP_PROOF: " + message); };
const blocked = (message: string): never => { throw new ApplyBlocked("domain", "ATOMIC_GROUP: " + message); };
function exact(v: unknown, keys: string[]): asserts v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v) || !same(Object.keys(v).sort(), [...keys].sort()))
    invalid("Nieprawidłowa struktura dowodu.");
}
function validateMembers(value: unknown): asserts value is MemberIntent[] {
  if (!Array.isArray(value) || !value.length || value.length >= syncLimits.changes)
    return invalid("Nieprawidłowa liczba członków grupy.");
  const keys = new Set<string>();
  const evidenceIds = new Set<string>();
  for (const member of value) {
    if (!member || !text(member.key, syncLimits.key) || keys.has(member.key))
      invalid("Każdy rekord wymaga jednej jawnej dyspozycji.");
    keys.add(member.key);
    if (member.kind === "retain") exact(member, ["kind", "key"]);
    else if (member.kind === "source") {
      exact(member, ["kind", "key", "operationId"]);
      if (!id(member.operationId)) invalid("Nieprawidłowe źródło.");
    } else {
      exact(member, ["kind", "key", "evidenceId", "intent"]);
      if (member.kind !== "financial" || !id(member.evidenceId) || evidenceIds.has(member.evidenceId))
        return invalid("Nieprawidłowa tożsamość dyspozycji finansowej.");
      evidenceIds.add(member.evidenceId);
      validateFinancialIntent(member.intent);
    }
  }
}
export function validateGroupRequest(value: unknown): asserts value is GroupDecisionRequest {
  canonical(value);
  exact(value, ["id", "seed", "token", "stateRevision", "rationale", "members"]);
  if (!id(value.id) || !text(value.seed, syncLimits.key) || !text(value.token, 8192) ||
    !integer(value.stateRevision) || !text(value.rationale, 2000)) invalid("Nieprawidłowe żądanie.");
  validateMembers(value.members);
}
export function validateGroupEvidence(value: unknown): asserts value is GroupEvidence {
  canonical(value);
  exact(value, ["version", "id", "seed", "token", "rationale", "at", "members", "sources"]);
  if ((value.version !== 1 && value.version !== 2) || !id(value.id) || !text(value.seed, syncLimits.key) || !text(value.token, 8192) ||
    !integer(value.at) || !text(value.rationale, 2000) || !Array.isArray(value.sources) ||
    value.sources.length > syncLimits.operations || !value.sources.every(id) ||
    new Set(value.sources).size !== value.sources.length) invalid("Nieprawidłowy dowód grupy.");
  validateMembers(value.members);
}
export const hasGroupDecision = (operation: Operation) => operation.changes.some(change => isGroupDecisionKey(change.key));
export type GroupScope = ReturnType<typeof planResolutionGroup>;

function scopeForEvidence(log: ReplicaLog, operation: Operation, verifier: GroupVerifier) {
  const proofs = operation.changes.filter(change => isGroupDecisionKey(change.key));
  const change = proofs[0];
  if (!operation.resolution || proofs.length !== 1 || change.before !== null) return invalid("Brak jednego dowodu grupy.");
  const evidence = change.after;
  validateGroupEvidence(evidence);
  if (evidence.id !== operation.id || change.key !== groupDecisionKey(operation.id))
    invalid("Inna tożsamość operacji i dowodu.");
  const scope = verifier.plan(evidence.seed, operation.context, evidence.version);
  if (scope.token !== evidence.token || !same(scope.sources.map(source => source.id), evidence.sources))
    invalid("Zmieniono zakres lub źródło grupy.");
  if (!same(operation.changes.filter(change => change.key !== groupDecisionKey(operation.id)).map(change => change.key),
    scope.records.map(record => record.key))) invalid("Nie można zastosować fragmentu grupy.");
  return { evidence, scope };
}

function checkedSources(data: Data, log: ReplicaLog, scope: GroupScope, proof: GroupEvidence, verifier: GroupVerifier) {
  if (!scope.groups.length) blocked("Plan nie zawiera starszej wielorekordowej operacji.");
  for (const operation of scope.sources) {
    if (hasGroupDecision(operation)) {
      if (proof.version === 1) blocked("Dowód pierwszej wersji nie obejmuje wcześniejszych decyzji grup.");
      verifier.verify(operation);
      continue;
    }
    if (hasFinancialDecision(operation)) {
      const prior = verifyFinancialEvidence(log, operation);
      if (!same(reconstructFinancialResult(data, prior, log, new Map(), 0, verifier.financialSource), prior.result))
        invalid("Starsza decyzja finansowa nie odpowiada źródłowemu dowodowi.");
      continue;
    }
    for (const change of groupBusinessWrites(operation)) {
      const kind = keyParts(change.key).kind;
      if ((basicKinds as readonly string[]).includes(kind)) {
        eligibility(data, [change]);
        if (kind === "gardens" && change.before !== null && change.after !== null) {
          const before = change.before as { clientId: Json; zones: Json };
          const after = change.after as { clientId: Json; zones: Json };
          if (!same(before.clientId, after.clientId) || !same(before.zones, after.zones))
            blocked("Zmiana właściciela lub stref ogrodu wymaga osobnego uzgodnienia powiązań.");
        }
      } else if (kind === "visits" || kind === "expenses") {
        validateFinanceValue(data, change.key, change.before);
        validateFinanceValue(data, change.key, change.after);
        if (kind === "visits" && change.after !== null) {
          validateSourceApprovalTransition(change.before as unknown as VisitUnit | null, change.after as unknown as VisitUnit);
          validateSourceHistoryTransition(change.before as unknown as VisitUnit | null, change.after as unknown as VisitUnit);
        }
      } else blocked("Typ " + kind + " wymaga odrębnego adaptera.");
      if (change.after === null) blocked("Usunięcie w grupie wymaga osobnego uzgodnienia historii.");
    }
  }
}

function outcomes(data: Data, log: ReplicaLog, scope: GroupScope, proof: GroupEvidence, verifier: GroupVerifier) {
  const keys = scope.records.map(v => v.key);
  if (!same(proof.members.map(v => v.key), keys)) return invalid("Brak dyspozycji lub podano rekord spoza planu.");
  checkedSources(data, log, scope, proof, verifier);
  const known = new Map(log.operations.map(operation => [dotId(operation), operation]));
  const financial = new Map<string, FinancialEvidence>();
  const changes = scope.records.map((record, index): Mutation => {
    const member = proof.members[index];
    const kind = keyParts(record.key).kind;
    const conflict = record.view.status === "conflict";
    const shared = record.view.heads.length > 1 ?
      coherentRecordBase({ ...log, operations: log.operations.filter(o => covers(scope.context, o)) },
        record.key, record.view.heads.map(head => known.get(dotId(head))!)) : null;
    if (record.rootOperations.length > 1 || shared && shared.status !== "value")
      blocked("Niezależne korzenie wymagają potwierdzenia tożsamości: " + record.key);
    let result: Json;
    if (kind === "visits" || kind === "expenses") {
      if (proof.version === 2 && member.kind === "retain" && record.view.status === "value") {
        const prior = record.view.heads.map(head => verifier.financialSource(known.get(dotId(head))!, record.key))
          .find(e => e && same(e.result, record.view.value));
        if (!prior) return blocked("Zachowanie finansów wymaga potwierdzonego wyniku wcześniejszej decyzji grupy.");
        financial.set(record.key, prior);
        return { key: record.key, before: record.view.value, after: record.view.value };
      }
      if (member.kind !== "financial" || !conflict ||
        (kind === "visits" ? "visit" : "expense") !== member.intent.kind)
        return blocked("Każda zmiana finansów wymaga własnego zweryfikowanego konfliktu i jawnej intencji.");
      const e: FinancialEvidence = {
        version: 1, id: member.evidenceId, key: record.key,
        ...financialSources(log, record.key, scope.context),
        at: proof.at, rationale: proof.rationale, intent: member.intent, result: null,
      };
      e.result = reconstructFinancialResult(data, e, log, new Map(), 0, verifier.financialSource);
      financial.set(record.key, e);
      result = e.result;
    } else if ((basicKinds as readonly string[]).includes(kind)) {
      if (member.kind === "retain" && record.view.status === "value") result = record.view.value;
      else if (member.kind === "source" && conflict && shared?.status === "value") {
        const source = record.alternatives.find(v => v.operationId === member.operationId);
        if (!source || source.after === null) return blocked("Nie wybrano aktywnego źródła rekordu.");
        result = source.after;
        if (record.view.reason === "fields") {
          const selected = source.after as Record<string, Json>;
          const merged = { ...record.view.value as Record<string, Json> };
          for (const field of record.view.conflicts) {
            if (Object.hasOwn(selected, field.field)) merged[field.field] = selected[field.field];
            else delete merged[field.field];
          }
          result = merged;
        }
      } else return blocked("Rekord podstawowy wymaga jawnego potwierdzenia wartości lub wyboru źródła.");
    } else return blocked("Typ " + kind + " nie jest obsługiwany w grupie.");
    return { key: record.key, before: conflict ? null : record.view.value, after: result };
  });
  return { changes, financial };
}

type VerifiedGroup = ReturnType<typeof outcomes> & { evidence: GroupEvidence; scope: GroupScope };

/** Memoized per verification, never accepted from the wire or persisted as
 * authority. Each expansion uses its decision's strictly earlier frontier. */
class GroupVerifier {
  private results = new Map<string, VerifiedGroup>();
  private visiting = new Set<string>();
  private bytes = 0;

  constructor(private data: Data, private log: ReplicaLog) {}

  plan(seed: string, context = this.log.known, version: 1 | 2 = 2): GroupScope {
    return planResolutionGroup(this.log, seed, context, version, operation =>
      hasGroupDecision(operation) ? this.verify(operation).scope.sources : []);
  }

  financialSource = (operation: Operation, key: string): FinancialEvidence | undefined =>
    hasGroupDecision(operation) ? this.verify(operation).financial.get(key) : undefined;

  verify(operation: Operation): VerifiedGroup {
    if (this.visiting.has(operation.id)) return invalid("Cykliczny dowód decyzji grupy.");
    const saved = this.results.get(operation.id);
    if (saved) return saved;
    if (this.visiting.size >= 24 || this.results.size + this.visiting.size >= 128)
      throw new SyncError("LIMIT", "Historia grup wymaga osobnego uzgodnienia limitu dowodów.");
    this.bytes += new TextEncoder().encode(canonical(operation)).byteLength;
    if (this.bytes > syncLimits.historyBytes)
      throw new SyncError("LIMIT", "Przekroczono rozmiar rekonstruowanych dowodów grup.");
    this.visiting.add(operation.id);
    try {
      const { evidence, scope } = scopeForEvidence(this.log, operation, this);
      const computed = outcomes(this.data, this.log, scope, evidence, this);
      if (!same(computed.changes, operation.changes.filter(c => !isGroupDecisionKey(c.key))))
        invalid("Wynik nie odpowiada pełnej zweryfikowanej intencji grupy.");
      const result = { ...computed, evidence, scope };
      this.results.set(operation.id, result);
      return result;
    } finally {
      this.visiting.delete(operation.id);
    }
  }
}

export function previewGroupScope(data: Data, log: ReplicaLog, seed: string) {
  return new GroupVerifier(data, log).plan(seed);
}

export function buildGroupChanges(data: Data, log: ReplicaLog, request: GroupDecisionRequest, scope: GroupScope, at: number) {
  const proof: GroupEvidence = {
    version: 2, id: request.id, seed: scope.seed, token: scope.token, rationale: request.rationale, at,
    members: [...request.members].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    sources: scope.sources.map(operation => operation.id),
  };
  const { changes } = outcomes(data, log, scope, proof, new GroupVerifier(data, log));
  return [...changes, { key: groupDecisionKey(request.id), before: null, after: json(proof) }];
}
export function verifyGroupDecision(data: Data, log: ReplicaLog, operation: Operation) {
  return new GroupVerifier(data, log).verify(operation);
}

/** A receiver may already have applied some source groups in earlier sessions.
 * All remaining sources must fit exactly in the verified write set. */
export function applyGroupDecision(data: Data, log: ReplicaLog, materialized: ReplicaLog, settled: Set<string>, operation: Operation) {
  const verifier = new GroupVerifier(data, log);
  const { scope, changes, financial } = verifier.verify(operation);
  const allowed = new Set(changes.map(change => change.key));
  const pending = log.operations.filter(source => covers(operation.context, source) && !settled.has(dotId(source)) &&
    groupBusinessWrites(source).some(change => allowed.has(change.key)));
  const evidenceIds = new Set(scope.sources.map(source => source.id));
  for (const source of pending) {
    if (!evidenceIds.has(source.id) || groupBusinessWrites(source).some(change => !allowed.has(change.key)))
      blocked("Niezastosowany starszy poprzednik wymaga pełniejszego uzgodnienia.");
  }
  const current = businessRecords(data);
  for (const record of scope.records) {
    const view = recordView(materialized, record.key);
    if (view.status === "conflict" || !same(view.value, current.get(record.key) ?? null))
      blocked("Dane i zastosowana historia rekordu są niespójne: " + record.key);
  }
  for (const parent of scope.dependencies) {
    const present = recordView(log, parent.key);
    if (parent.view.status !== "value" || present.status !== "value" ||
      !same(parent.view.value, present.value) || !same(present.value, current.get(parent.key) ?? null) ||
      !same(recordView(materialized, parent.key).value, present.value))
      throw new ApplyBlocked("dependency", "GROUP_PARENT: Brak zgodnego rodzica " + parent.key);
  }
  const basic = new Map(changes.filter(change => !financial.has(change.key)).map(change => [change.key, change.after]));
  let next = basic.size ? applyBasic(data, basic) : data;
  for (const e of financial.values()) next = applyFinancialEvidence(next, log, e, verifier.financialSource);
  validateData(next);
  const actual = businessRecords(next);
  for (const change of changes) if (!same(actual.get(change.key) ?? null, change.after))
    blocked("Adapter nie zapisał całego wyniku grupy.");
  for (const [key, value] of current) if (!allowed.has(key) && !same(actual.get(key) ?? null, value))
    blocked("Grupa naruszyłaby rekord poza planem.");
  return { data: next, pending, sources: scope.sources };
}
