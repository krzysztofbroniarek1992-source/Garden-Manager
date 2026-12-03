import type { Data } from "../domain";
import type { Expense } from "../expenses/model";
import { applyBank, bankEligibility, bankParents, csvExpense, existingCsvTransition, standaloneCsvImport } from "./bank";
import { validateData } from "../data/repository";
import { ApplyBlocked, applyBasic, basicKinds, eligibility, keyParts } from "./basic";
import { canonical, covers, dotId, recordView, same } from "./causal";
import { applyFinance, validateFinanceValue } from "./finance";
import { groupBusinessWrites, groupDecisionKey, groupParents, isGroupDecisionKey, planResolutionGroup } from "./group-plan";
import { SyncError, syncLimits, type Json, type Mutation, type Operation, type ReplicaLog } from "./model";
import { businessRecords } from "./records";
import { coherentRecordBase, financialSources, validateFinancialIntent, verifyFinancialEvidence, type FinancialEvidence, type FinancialIntent } from "./resolution-model";
import { applyFinancialEvidence, hasFinancialDecision, reconstructFinancialResult } from "./resolutions";
import { applyVisit, validateSourceApprovalTransition, validateSourceHistoryTransition, type VisitUnit } from "./visits";

type MemberIntent =
  | { key: string; kind: "retain" }
  | { key: string; kind: "source" | "delete" | "restore"; operationId: string }
  | { key: string; kind: "financial"; evidenceId: string; intent: FinancialIntent };

export interface GroupDecisionRequest {
  id: string;
  seed: string;
  token: string;
  stateRevision: number;
  rationale: string;
  members: MemberIntent[];
  recovery?: string;
}
interface GroupEvidence {
  version: 1 | 2 | 3 | 4;
  id: string;
  seed: string;
  token: string;
  rationale: string;
  at: number;
  members: MemberIntent[];
  sources: string[];
  recovery?: string;
  parallel?: string[];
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
    else if (member.kind === "source" || member.kind === "delete" || member.kind === "restore") {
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
  const recovery = value && typeof value === "object" && Object.hasOwn(value, "recovery");
  exact(value, ["id", "seed", "token", "stateRevision", "rationale", "members", ...(recovery ? ["recovery"] : [])]);
  if (!id(value.id) || !text(value.seed, syncLimits.key) || !text(value.token, 8192) ||
    !integer(value.stateRevision) || !text(value.rationale, 2000) || recovery && !id(value.recovery)) invalid("Nieprawidłowe żądanie.");
  validateMembers(value.members);
}
export function validateGroupEvidence(value: unknown): asserts value is GroupEvidence {
  canonical(value);
  const recovery = value && typeof value === "object" && Object.hasOwn(value, "recovery");
  const parallel = value && typeof value === "object" && Object.hasOwn(value, "parallel");
  exact(value, ["version", "id", "seed", "token", "rationale", "at", "members", "sources",
    ...(recovery ? ["recovery"] : []), ...(parallel ? ["parallel"] : [])]);
  if (![1, 2, 3, 4].includes(value.version as number) || !id(value.id) || !text(value.seed, syncLimits.key) || !text(value.token, 8192) ||
    !integer(value.at) || !text(value.rationale, 2000) || !Array.isArray(value.sources) ||
    value.sources.length > syncLimits.operations || !value.sources.every(id) ||
    new Set(value.sources).size !== value.sources.length || recovery && (value.version === 1 || !id(value.recovery)) ||
    parallel && ((value.version !== 3 && value.version !== 4) || recovery || !Array.isArray(value.parallel) ||
      value.parallel.length < 2 || value.parallel.length > 128 || !value.parallel.every(id) ||
      new Set(value.parallel).size !== value.parallel.length)) invalid("Nieprawidłowy dowód grupy.");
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
  const scope = verifier.plan(evidence.seed, operation.context, evidence.version, evidence.recovery);
  if (scope.token !== evidence.token || !same(scope.parallel, evidence.parallel ?? []) ||
      !same(scope.sources.map(source => source.id), evidence.sources))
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
      if (change.after === null && !(proof.version >= 2 && kind === "clients" &&
        proof.members.some(member => member.key === change.key && (member.kind === "delete" || member.kind === "restore"))))
        blocked("Usunięcie w grupie wymaga osobnego uzgodnienia historii.");
    }
  }
}

function requireUnlinkedSource(log: ReplicaLog, scope: GroupScope, id: string) {
  // A dependent source can be known but not materialized. Reject it as
  // well, so the two sides do not silently make a different cascade.
  if (log.operations.some(operation => covers(scope.context, operation) &&
      groupBusinessWrites(operation).some(change =>
        [change.before, change.after].some(value => value !== null && typeof value === "object" &&
          !Array.isArray(value) && value.clientId === id))))
    blocked("Edycja–usunięcie dotyczy powiązanej historii klienta.");
}

interface FinancialMaterialization {
  anchor: Json;
  evidence?: FinancialEvidence;
  steps: { change: Mutation; expenseSource?: Operation; csv?: CsvReplayProof }[];
}

const fromEvidence = (evidence: FinancialEvidence, steps: Mutation[] = []): FinancialMaterialization =>
  ({ anchor: evidence.result, evidence, steps: steps.map(change => ({ change })) });

function manualExpense(value: Json) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    value.source === "manual" && value.direction === "outgoing" && value.origin === null;
}

interface CsvReplayProof {
  roots: { key: string; operationId: string }[];
  parents: { key: string; value: Json }[];
}

function csvCreation(log: ReplicaLog, key: string, context = log.known) {
  const sources = log.operations.filter(operation => covers(context, operation) && !operation.resolution &&
    operation.changes.some(change => change.key === key && change.before === null && change.after !== null));
  if (sources.length !== 1)
    throw new ApplyBlocked("dependency", "CSV_PROFILE_SCOPE: Brak jednoznacznego źródła rekordu CSV " + key);
  return sources[0];
}

/** Pin the exact parent versions and the unique origin of the imported row.
 * The bank adapter validates the actual import link and decision history when
 * applying the group. A profile name or equal independently-created snapshot
 * never proves that the original import was applied on the receiver. */
function csvReplayProof(log: ReplicaLog, scope: GroupScope, operation: Operation, change: Mutation): CsvReplayProof {
  if (!existingCsvTransition(change)) blocked("CSV_HISTORY: Zmiana utraciłaby tożsamość transakcji.");
  bankEligibility(operation);
  const expense = change.after as unknown as Expense;
  const bankKeys = bankParents(change);
  const roots = [change.key, ...bankKeys].map(key => {
    const source = csvCreation(log, key, operation.context);
    return { key, operationId: source.id };
  });
  const origin = csvCreation(log, change.key, operation.context);
  const original = origin.changes.find(row => row.key === change.key)!.after as unknown as Expense;
  const importKey = "expenseImports/" + encodeURIComponent(expense.origin!.importId);
  if (!standaloneCsvImport(origin) || roots.find(root => root.key === importKey)?.operationId !== origin.id ||
      !same(original.origin, expense.origin))
    blocked("CSV_LINK: Brak oryginalnego wydatku i importu w tej samej operacji.");
  const parents = groupParents(change).map(key => {
    const parent = recordView(log, key, operation.context);
    const dependency = scope.dependencies.find(item => item.key === key);
    if (!dependency || parent.status !== "value" || dependency.view.status !== "value" ||
        !same(parent.value, dependency.view.value))
      throw new ApplyBlocked("dependency", "CSV_DEPENDENCY: Brak zgodnej wersji źródłowej " + key);
    return { key, value: parent.value };
  });
  return { roots, parents };
}

function outcomes(data: Data, log: ReplicaLog, scope: GroupScope, proof: GroupEvidence, verifier: GroupVerifier) {
  const keys = scope.records.map(v => v.key);
  if (!same(proof.members.map(v => v.key), keys)) return invalid("Brak dyspozycji lub podano rekord spoza planu.");
  checkedSources(data, log, scope, proof, verifier);
  const known = new Map(log.operations.map(operation => [dotId(operation), operation]));
  const financial = new Map<string, FinancialMaterialization>();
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
      if (proof.version >= 2 && member.kind === "retain" && record.view.status === "value") {
        const prior = record.view.heads.map(head => verifier.verifiedFinancial(known.get(dotId(head))!, record.key))
          .find(e => e && same(e.result, record.view.value));
        let replay = prior?.materialization;
        if (!replay && proof.version >= 3 && (scope.recovery || scope.parallel.length)) {
          replay = verifier.retainAt(scope, record.key, proof.version === 4);
        }
        if (!replay && scope.recovery && record.key === scope.seed) {
          const anchor = verifier.recoveryEvidence(scope.recovery, scope.context);
          replay = fromEvidence(anchor.evidence, recoveryChain(scope, anchor.operation, record.view.value, anchor.evidence));
        }
        if (!replay) return blocked("Zachowanie finansów wymaga potwierdzonego wyniku wcześniejszej decyzji.");
        financial.set(record.key, replay);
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
      financial.set(record.key, fromEvidence(e));
      result = e.result;
    } else if ((basicKinds as readonly string[]).includes(kind)) {
      if (member.kind === "delete" || member.kind === "restore") {
        if (proof.version === 1 || kind !== "clients" || record.view.reason !== "edit-delete" || shared?.status !== "value")
          return blocked("Tylko konflikt klienta ze wspólną tożsamością może otrzymać dyspozycję usunięcia lub przywrócenia.");
        const source = record.alternatives.find(v => v.operationId === member.operationId);
        if (!source || (source.after === null) !== (member.kind === "delete"))
          return blocked("Dyspozycja nie odpowiada wskazanemu źródłu usunięcia lub edycji.");
        requireUnlinkedSource(log, scope, keyParts(record.key).id);
        result = source.after;
      } else if (member.kind === "retain" && record.view.status === "value") result = record.view.value;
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

/** Only a linear, source-authored continuation is retained automatically
 * after explicit approval of the member. Concurrent writes need an intent. */
function recoveryChain(scope: GroupScope, anchor: Operation, outcome: Json, evidence: FinancialEvidence) {
  const sources = scope.sources.filter(source => covers(source.context, anchor) &&
    groupBusinessWrites(source).some(change => change.key === evidence.key));
  sources.sort((a, b) => covers(a.context, b) ? 1 : covers(b.context, a) ? -1 :
    dotId(a).localeCompare(dotId(b), "en"));
  let previous = anchor, value = evidence.result;
  const chain: Mutation[] = [];
  for (const source of sources) {
    const change = groupBusinessWrites(source).find(change => change.key === evidence.key)!;
    if (source.resolution || !covers(source.context, previous) || !same(change.before, value) ||
        change.after === null || !evidence.key.startsWith("visits/"))
      blocked("Późniejsze operacje finansowe wymagają odrębnego jawnego uzgodnienia.");
    chain.push(change);
    previous = source;
    value = change.after;
  }
  if (!same(value, outcome)) blocked("Późniejszy stan nie wynika z liniowej historii dawnej decyzji.");
  return chain;
}

type VerifiedGroup = ReturnType<typeof outcomes> & { evidence: GroupEvidence; scope: GroupScope };

/** Memoized per verification, never accepted from the wire or persisted as
 * authority. Each expansion uses its decision's strictly earlier frontier. */
class GroupVerifier {
  private results = new Map<string, VerifiedGroup>();
  private visiting = new Set<string>();
  private bytes = 0;

  constructor(private data: Data, private log: ReplicaLog) {}

  plan(seed: string, context = this.log.known, version: 1 | 2 | 3 | 4 = 4, recovery?: string): GroupScope {
    const expand = (operation: Operation) => hasGroupDecision(operation) ? this.verify(operation).scope.sources : [];
    if (!recovery) return planResolutionGroup(this.log, seed, context, version, expand);
    const anchor = this.recoveryEvidence(recovery, context);
    if (seed !== anchor.evidence.key) return invalid("Historyczna decyzja dotyczy innego rekordu.");
    const original = planResolutionGroup(this.log, seed, anchor.operation.context, version === 4 ? 4 : 2, expand);
    if (!original.groups.length || original.records.length < 2)
      return invalid("Dawna decyzja nie pomijała niepodzielnej grupy.");
    if (this.log.operations.some(operation => covers(context, operation) && hasGroupDecision(operation) &&
        operation.changes.some(change => {
          const value = change.after;
          return isGroupDecisionKey(change.key) && value !== null && typeof value === "object" &&
            !Array.isArray(value) && value.recovery === recovery;
        }))) blocked("Ta historyczna decyzja ma już odnotowane odzyskanie grupy.");
    return planResolutionGroup(this.log, seed, context, version, expand, { id: recovery, context: anchor.operation.context });
  }

  recoveryEvidence(id: string, context = this.log.known) {
    const operation = this.log.operations.find(operation => operation.id === id && covers(context, operation));
    if (!operation || !hasFinancialDecision(operation)) return invalid("Brak dawnej decyzji w kontekście.");
    const evidence = verifyFinancialEvidence(this.log, operation);
    if (!same(reconstructFinancialResult(this.data, evidence, this.log, new Map(), 0, this.financialSource), evidence.result))
      return invalid("Dawny wynik nie wynika z oryginalnego dowodu.");
    return { operation, evidence };
  }

  /** Follow an exact, causally proven financial result to its already
   * verified decision or a stable visit boundary. Equal tips are replay
   * alternatives only. They are not collapsed in the audit. */
  retainAt(scope: GroupScope, key: string, allowCsv: boolean): FinancialMaterialization {
    const view = recordView(this.log, key, scope.context);
    const boundary = recordView(this.log, key, scope.cut);
    const sources = new Set(scope.sources.map(source => source.id));
    const known = new Map(this.log.operations.map(operation => [dotId(operation), operation]));
    const legacy = scope.recovery && key === scope.seed ? this.recoveryEvidence(scope.recovery, scope.context).operation : null;
    const cache = new Map<string, FinancialMaterialization | undefined>();
    const visiting = new Set<string>();
    const trace = (operation: Operation): FinancialMaterialization | undefined => {
      if (visiting.has(operation.id)) return invalid("Cykliczna kontynuacja finansowa.");
      if (cache.has(operation.id)) return cache.get(operation.id);
      if (visiting.size >= 64 || cache.size + visiting.size >= 256)
        throw new SyncError("LIMIT", "Przekroczono limit odtworzenia kontynuacji finansowej.");
      visiting.add(operation.id);
      try {
        const result = reconstruct(operation);
        cache.set(operation.id, result);
        return result;
      } finally {
        visiting.delete(operation.id);
      }
    };
    const reconstruct = (operation: Operation): FinancialMaterialization | undefined => {
      if (legacy && operation.id !== legacy.id && !covers(operation.context, legacy)) return undefined;
      const change = groupBusinessWrites(operation).find(item => item.key === key);
      if (!change || change.after === null) return undefined;
      if (!sources.has(operation.id)) {
        if (allowCsv && !legacy && change.before === null && csvExpense(change.after) && standaloneCsvImport(operation))
          return { anchor: change.after, steps: [] };
        return !legacy && covers(scope.cut, operation) && boundary.status === "value" && same(change.after, boundary.value)
          ? { anchor: boundary.value, steps: [] } : undefined;
      }
      if (hasGroupDecision(operation)) {
        return this.verifiedFinancial(operation, key)?.materialization;
      }
      if (hasFinancialDecision(operation)) {
        const { evidence } = this.recoveryEvidence(operation.id, scope.context);
        return evidence.key === key && same(evidence.result, change.after) ? fromEvidence(evidence) : undefined;
      }
      if (operation.resolution) return undefined;
      const manual = key.startsWith("expenses/") && manualExpense(change.after) &&
        (change.before === null || manualExpense(change.before));
      const csv = allowCsv && key.startsWith("expenses/") && (csvExpense(change.before) || csvExpense(change.after))
        ? csvReplayProof(this.log, scope, operation, change) : undefined;
      if (!key.startsWith("visits/") && !manual && !csv) return undefined;
      const step = { change, ...(manual || csv ? { expenseSource: operation } : {}), ...(csv ? { csv } : {}) };
      const before = recordView(this.log, key, operation.context);
      if (before.status === "conflict" || !same(change.before, before.value)) return undefined;
      if (before.status === "missing" && !legacy) return { anchor: null, steps: [step] };
      for (const head of before.heads) {
        const previous = known.get(dotId(head))!;
        const route = trace(previous);
        if (route) return { ...route, steps: [...route.steps, step] };
      }
      return undefined;
    };
    for (const head of view.heads) {
      const result = trace(known.get(dotId(head))!);
      if (result) return result;
    }
    return blocked("Późniejszy stan wymaga jawnego uzgodnienia z pełnym dowodem finansowym.");
  }

  verifiedFinancial(operation: Operation, key: string) {
    if (!hasGroupDecision(operation)) return undefined;
    const verified = this.verify(operation);
    const materialization = verified.financial.get(key);
    if (!materialization) return undefined;
    const result = verified.changes.find(change => change.key === key)!.after;
    return { key, result, materialization };
  }

  financialSource = (operation: Operation, key: string) => this.verifiedFinancial(operation, key);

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

export function previewGroupScope(data: Data, log: ReplicaLog, seed: string, recovery?: string) {
  return new GroupVerifier(data, log).plan(seed, log.known, 4, recovery);
}
export function previewRecoveryScope(data: Data, log: ReplicaLog, id: string) {
  const verifier = new GroupVerifier(data, log);
  return verifier.plan(verifier.recoveryEvidence(id).evidence.key, log.known, 4, id);
}

export function buildGroupChanges(data: Data, log: ReplicaLog, request: GroupDecisionRequest, scope: GroupScope, at: number) {
  const proof: GroupEvidence = {
    version: 4, id: request.id, seed: scope.seed, token: scope.token, rationale: request.rationale, at,
    members: [...request.members].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    sources: scope.sources.map(operation => operation.id),
    ...(scope.recovery ? { recovery: scope.recovery } : {}),
    ...(scope.parallel.length ? { parallel: scope.parallel } : {}),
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
  const { evidence, scope, changes, financial } = verifier.verify(operation);
  for (const member of evidence.members) {
    if (member.kind !== "delete" && member.kind !== "restore") continue;
    const id = keyParts(member.key).id;
    const local = [...data.gardens, ...data.notes, ...data.todos, ...data.taskSchedules, ...data.taskOccurrences, ...data.photos];
    if (local.some(record => record.clientId === id))
      blocked("Edycja–usunięcie dotyczy klienta z lokalnymi powiązaniami.");
  }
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
  const appliedOrigins = new Set(materialized.operations.map(operation => operation.id));
  for (const [key, replay] of financial) {
    // Includes already-applied prefixes and an entirely retained record.
    // Run the established bank adapter on detached data to recheck the link,
    // revision and audit. Only missing steps can change the final candidate.
    for (const step of replay.steps) {
      if (!step.csv) continue;
      for (const root of step.csv.roots) {
        if (csvCreation(log, root.key).id !== root.operationId || !appliedOrigins.has(root.operationId))
          throw new ApplyBlocked("dependency", "CSV_PROFILE_SCOPE: Nie zastosowano tego samego źródła bankowego.");
      }
      for (const parent of step.csv.parents) {
        if (!same(current.get(parent.key) ?? null, parent.value))
          throw new ApplyBlocked("dependency", "CSV_DEPENDENCY: Brak zgodnego rodzica " + parent.key);
      }
      applyBank(next, [step.change]);
    }
    const target = changes.find(change => change.key === key)!.after;
    const before = businessRecords(next).get(key) ?? null;
    if (evidence.version >= 3 && same(before, target)) continue;
    let offset = 0;
    if (evidence.version >= 3) {
      // A receiver may already have applied a prefix. Do not rewind it or
      // run any business command twice. Check the original unit exactly.
      for (let i = 0; i < replay.steps.length; i++) {
        if (same(before, replay.steps[i].change.after)) offset = i + 1;
      }
    }
    if (offset === 0) {
      if (replay.evidence) {
        next = applyFinancialEvidence(next, log, replay.evidence, verifier.financialSource);
      } else if (!same(before, replay.anchor)) {
        blocked("Późniejsza historia nie ma zgodnego zastosowanego poprzednika.");
      }
    }
    for (const { change, expenseSource } of replay.steps.slice(offset)) {
      next = expenseSource
        ? applyFinance(next, new Map([[change.key, change.after]]), expenseSource)
        : applyVisit(next, change.key, change.before, change.after);
    }
  }
  validateData(next);
  const actual = businessRecords(next);
  for (const change of changes) if (!same(actual.get(change.key) ?? null, change.after))
    blocked("Adapter nie zapisał całego wyniku grupy.");
  for (const [key, value] of current) if (!allowed.has(key) && !same(actual.get(key) ?? null, value))
    blocked("Grupa naruszyłaby rekord poza planem.");
  return { data: next, pending, sources: scope.sources };
}
