import { csvAccountEvidence, csvAccountPolicy, isCsvAccountKey } from "./csv-account";
import { admissionEvidence, isAdmissionKey, validateAdmissionReceipts } from "./onboarding-evidence";
import { stageEmptyBootstrap } from "./onboarding-bootstrap";
import { applyBootstrapRate, applyFactoryBootstrap } from "./onboarding-factory";
import { applyGroupDecision, buildGroupChanges, hasGroupDecision, previewGroupScope, previewRecoveryScope, validateGroupEvidence, validateGroupRequest, verifyGroupDecision, type GroupDecisionRequest } from "./group-decision";
import { groupBusinessWrites, groupDecisionKey, planResolutionGroup } from "./group-plan";
import { timeBranch } from "./time-branch-model";
import { applyTimeBranch } from "./time-branches";
import { hasFinancialDecision, reconstructFinancialResult, applyFinancialDecision, financialAncestors } from "./resolutions";
import { decisionKey, financialSources, coherentRecordBase, verifyFinancialEvidence, validateDecisionRequest, type FinancialDecisionRequest, type FinancialEvidence } from "./resolution-model";
import { applyReportCohort } from "./report-apply";
import { documentRegistry, validateChecks, validateAvailability } from "./report-documents";
import { registerReportCollisions, validateReportCollisions, validateNamespaceOperation, operationHasReportCollision } from "./report-registry";
import type { Data } from "../domain";
import {
  appendLocal, canonical, covers, dominates, dotId, receive, recordView, recordBase, recordMutations, same, validateOperation,
} from "./causal";
import { type JournalState, validateJournal } from "./journal";
import { SyncError, syncLimits, type Json, type Operation, type ReplicaLog } from "./model";
import { businessRecords, validateWireProjection } from "./records";
import { ApplyBlocked, applyBasic, eligibility, keyParts } from "./basic";
import { eligibilityUnits, applyUnits, financeParents, validateIncomingValue } from "./units";
import {
  newReceiver, type ReceiverState, type Receipt,
  type SyncPlan, type CommitReceipt, type PlanSummary, type ConflictDecision,
} from "./receiver-model";

export interface ReceiverContext { data: Data; revision: number; journal: JournalState; receiver: ReceiverState }
export interface AdmissionScope {
  operations: ReadonlySet<string>;
  factory: "empty" | "equal" | null;
}
function fail(message: string): never { throw new SyncError("PRECONDITION", message); }
const stages = ["received","waiting-dependencies","verified","planned","waiting-records","conflict","blocked","applied","resolved","rejected"];
const settled = (r: Receipt) => r.stage === "applied" || r.stage === "resolved";
const opMap = (j: JournalState) => new Map(j.log.operations.map(o => [dotId(o), o]));
function requireActive(c: ReceiverContext) {
  if (c.journal.mode !== "active") fail("Po przywróceniu kopii najpierw uzgodnij historię. Odbiór i stosowanie są wstrzymane.");
  if (c.revision !== c.journal.lastRevision) fail("Wykryto zapis pomijający dziennik. Nie zmieniono danych.");
}
export function initialReceiver(j: JournalState) {
  if (j.log.waiting.length || j.log.operations.some(o => o.origin !== j.log.installation))
    fail("Brak rejestru odbioru dla istniejącej obcej historii. Wymagane jawne uzgodnienie.");
  return newReceiver();
}
/** Metadata is local-only. It is never deserialized from a wire bundle. */
export function validateReceiver(r: ReceiverState, j: JournalState) {
  validateJournal(j);
  if (!r || r.version !== 1 || !Number.isSafeInteger(r.revision) || r.revision < 0 ||
    !Array.isArray(r.receipts) || !Array.isArray(r.conflicts) || !Array.isArray(r.rejections) ||
    !Array.isArray(r.commits) || r.receipts.length > syncLimits.operations || r.rejections.length > 128 ||
    r.commits.length > syncLimits.operations ||
    r.receipts.filter(v=>v.stage==="received" || v.stage==="waiting-dependencies").length > syncLimits.waiting) throw new SyncError("INVALID", "Nieprawidłowy rejestr odbioru.");
  const known = opMap(j), byDot = new Map<string, Receipt>(), ids = new Set<string>();
  for (const row of r.receipts) {
    validateOperation(row.operation);
    const o = row.operation, key = dotId(o), prior = known.get(key);
    if (o.origin === j.log.installation || byDot.has(key) || ids.has(o.id) || !stages.includes(row.stage) ||
      typeof row.reason !== "string" || row.reason.length > 2000 ||
      !(row.appliedRevision === null || Number.isSafeInteger(row.appliedRevision) && row.appliedRevision >= 0 && row.appliedRevision <= j.lastRevision) ||
      !(row.resolvedBy === null || typeof row.resolvedBy === "string") ||
      (row.stage === "applied") !== (row.appliedRevision !== null) ||
      row.stage === "resolved" && !j.log.operations.some(p => p.id === row.resolvedBy && p.resolution && covers(p.context,o)) ||
      prior && !same(prior,o) ||
      !["received","waiting-dependencies","rejected"].includes(row.stage) && !prior)
      throw new SyncError("INVALID", "Niespójny wynik odebranej operacji.");
    byDot.set(key,row); ids.add(o.id);
  }
  for (const o of [...j.log.operations,...j.log.waiting])
    if (o.origin !== j.log.installation && !byDot.has(dotId(o)))
      throw new SyncError("INVALID", "Znana operacja nie ma trwałego rejestru odbioru.");
  const conflicts = new Set<string>();
  for (const v of r.conflicts) {
    if (!v || typeof v.id !== "string" || conflicts.has(v.id) || typeof v.key !== "string" ||
      typeof v.kind !== "string" || typeof v.token !== "string" || typeof v.reason !== "string" ||
      !Array.isArray(v.operations) || !Array.isArray(v.remote) || !Array.isArray(v.fields) ||
      typeof v.baseAvailable !== "boolean" || !["open","resolved","superseded"].includes(v.status) ||
      !(v.resolvedBy === null || j.log.operations.some(o => o.id === v.resolvedBy && o.resolution)))
      throw new SyncError("INVALID", "Nieprawidłowy rejestr konfliktów.");
    const heads=v.operations.map(id=>j.log.operations.find(o=>o.id===id));
    if(!heads.length || heads.some(o=>!o || !recordMutations(o).some(x=>x.key===v.key)) ||
      canonical(heads.map(o=>({origin:o!.origin,sequence:o!.sequence})))!==v.token ||
      v.remote.length!==heads.length || new Set(v.remote.map(x=>x.operationId)).size!==heads.length ||
      v.remote.some(remote=>{
        const sourceOp=heads.find(o=>o?.id===remote.operationId);
        const source=sourceOp?recordMutations(sourceOp).find(x=>x.key===v.key):undefined;
        return !source || !same(source.after,remote.value);
      }) || v.status==="resolved" && !j.log.operations.some(o=>o.id===v.resolvedBy && o.resolution &&
        o.changes.some(x=>x.key===v.key) && heads.every(h=>covers(o.context,h!))))
      throw new SyncError("INVALID","Konflikt nie odpowiada niezmiennej historii operacji.");
    conflicts.add(v.id);
  }
  if (r.plan && (typeof r.plan.id !== "string" || !Number.isSafeInteger(r.plan.stateRevision) ||
    !Number.isSafeInteger(r.plan.receiverRevision) || typeof r.plan.knowledge !== "string" ||
    !Array.isArray(r.plan.operations) || new Set(r.plan.operations).size !== r.plan.operations.length))
    throw new SyncError("INVALID", "Nieprawidłowy plan zastosowania.");
  const commits = new Set<string>();
  for (const v of r.commits) {
    if (!v || typeof v.planId !== "string" || commits.has(v.planId) || !Number.isSafeInteger(v.stateRevision) ||
      v.stateRevision > j.lastRevision || !Array.isArray(v.operations) || !Array.isArray(v.resolved) ||
      v.operations.some(id => byDot.get(id)?.stage !== "applied") ||
      v.resolved.some(id => !byDot.has(id) || !settled(byDot.get(id)!)))
      throw new SyncError("INVALID", "Nieprawidłowe trwałe potwierdzenie.");
    commits.add(v.planId);
  }
  const decisions=new Set<string>();
  for(const commit of r.financialCommits??[]) {
    validateDecisionRequest(commit.request);
    const o=j.log.operations.find(o=>o.id===commit.operationId);
    if(!o||o.origin!==j.log.installation||commit.operationId!==commit.request.id||
      !j.appliedLocal.includes(dotId(o))||decisions.has(o.id)||
      !Number.isSafeInteger(commit.stateRevision)||commit.stateRevision<0||commit.stateRevision>j.lastRevision)
      throw new SyncError("INVALID","Nieprawidłowe potwierdzenie lokalnej decyzji finansowej.");
    const e=verifyFinancialEvidence(j.log,o);
    if(!same(e.intent,commit.request.intent)||e.token!==commit.request.token||e.rationale!==commit.request.rationale)
      throw new SyncError("INVALID","Decyzja nie odpowiada trwałemu żądaniu.");
    decisions.add(o.id);
  }
  for (const commit of r.groupCommits ?? []) {
    validateGroupRequest(commit.request);
    const operation = j.log.operations.find(o => o.id === commit.request.id);
    const evidence = operation?.changes.find(change => change.key === groupDecisionKey(commit.request.id))?.after;
    validateGroupEvidence(evidence);
    if (!operation || operation.origin !== j.log.installation || !j.appliedLocal.includes(dotId(operation)) ||
      decisions.has(operation.id) || !Number.isSafeInteger(commit.stateRevision) ||
      commit.stateRevision < 0 || commit.stateRevision > j.lastRevision ||
      evidence.seed !== commit.request.seed || evidence.token !== commit.request.token ||
      evidence.recovery !== commit.request.recovery ||
      evidence.rationale !== commit.request.rationale || !same(evidence.members,
        [...commit.request.members].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)))
      throw new SyncError("INVALID", "Niespójne trwałe potwierdzenie decyzji grupy.");
    decisions.add(operation.id);
  }
  validateAdmissionReceipts(r.admissions ?? [], j);
  for (const receipt of r.admissions ?? []) {
    const source = new Set(receipt.evidence.sources);
    if (receipt.applied.some(id => {
      const row = byDot.get(id);
      return !row || row.stage !== "applied" || !source.has(row.operation.id);
    }) || receipt.resolved.some(id => {
      const row = byDot.get(id);
      return !row || !settled(row) || !source.has(row.operation.id);
    })) throw new SyncError("INVALID", "Niespójne potwierdzenie onboardingu.");
  }
  validateReportCollisions(j.log,r.reportConflicts??[],r.identityAlerts??[]);
  validateChecks(r.reportChecks??[],j.log.operations);
  validateAvailability(r.reportAvailability??[],j.log,r.reportChecks??[]);
  if (new TextEncoder().encode(canonical({ journal:j, receiver:r })).byteLength > syncLimits.historyBytes)
    throw new SyncError("LIMIT", "Rejestry synchronizacji osiągnęły limit. Nie usunięto historii.");
}
function touch(r: ReceiverState) {
  r.revision++;
  if (!Number.isSafeInteger(r.revision)) throw new SyncError("LIMIT", "Wyczerpano licznik rejestru odbioru.");
}
const reason = (e: unknown) => (e instanceof Error ? e.message : "Odrzucono operację.").slice(0,2000);
function rejectAttempt(r: ReceiverState, value: unknown, code: string) {
  const id = crypto.randomUUID(), candidate = (value as { id?: unknown } | null)?.id;
  r.rejections.push({ id, operationId: typeof candidate === "string" && candidate.length <= 100 ? candidate : null, code });
  // Only invalid-attempt diagnostics are bounded here, never accepted operations.
  r.rejections = r.rejections.slice(-128);
  return id;
}
function verifyEvidence(data: Data, log: ReplicaLog, o: Operation) {
  if (hasGroupDecision(o)) {
    try { verifyGroupDecision(data, log, o); }
    catch (error) { if (!(error instanceof ApplyBlocked)) throw error; }
  }
  if(hasFinancialDecision(o)) {
    const e=verifyFinancialEvidence(log,o);
    try {
      if(!same(reconstructFinancialResult(data,e,log),e.result))
        throw new SyncError("INVALID","Wynik finansowy nie wynika z intencji źródła.");
    } catch(error) {
      if(!(error instanceof ApplyBlocked))throw error;
      // Valid proof with an unsupported business scope stays known/blocked,
      // never treated as a permission to write its claimed result.
    }
  }
  if (o.changes.some(change => isAdmissionKey(change.key))) admissionEvidence(log, o);
  if (o.changes.some(change => isCsvAccountKey(change.key))) csvAccountEvidence(log, o);
}
/** Receipt and causal verification only. Canonical business Data is untouched.
 * Raw gaps live in the inbox so one invalid delayed predecessor cannot poison
 * all other valid receipts when its missing parent finally arrives. */
export function receiveDurably(c: ReceiverContext, incoming: readonly unknown[], orderedBootstrap = false) {
  requireActive(c); validateReceiver(c.receiver,c.journal);
  if (!Array.isArray(incoming) || incoming.length > syncLimits.waiting)
    throw new SyncError("LIMIT","Za dużo operacji w jednej paczce odbioru.");
  const received: string[] = [], duplicates: string[] = [], rejected: string[] = [];
  const dots = new Map(c.receiver.receipts.map(r=>[dotId(r.operation),r]));
  const known = opMap(c.journal), ids = new Map<string,Operation>();
  for (const o of [...c.journal.log.operations,...c.receiver.receipts.map(r=>r.operation)]) ids.set(o.id,o);
  for (const input of incoming) {
    try {
      validateOperation(input);
      const o = input;
      validateNamespaceOperation(o);
      for(const change of o.changes) { validateWireProjection(change.key,change.before); validateWireProjection(change.key,change.after); }
      const key = dotId(o), previous = known.get(key) ?? dots.get(key)?.operation;
      if (previous) {
        if (!same(previous,o)) {
          const alerts=c.receiver.identityAlerts??=[];
          if(!alerts.some(p=>same(p,o)))alerts.push(structuredClone(o));
          throw new SyncError("EQUIVOCATION","Ta sama tożsamość operacji ma różną treść.");
        }
        duplicates.push(key); continue;
      }
      if (ids.has(o.id)) throw new SyncError("EQUIVOCATION","UUID operacji wskazuje inne pochodzenie.");
      if(o.origin===c.journal.log.installation) {
        const alerts=c.receiver.identityAlerts??=[];
        if(!alerts.some(p=>same(p,o)))alerts.push(structuredClone(o));
      }
      if (o.origin === c.journal.log.installation ||
        (o.context[c.journal.log.installation] ?? 0) > (c.journal.log.known[c.journal.log.installation] ?? 0))
        throw new SyncError("ORIGIN","Odebrana wiadomość przewiduje operacje własnej instalacji.");
      const row: Receipt = { operation: structuredClone(o), stage:"received", reason:"", appliedRevision:null, resolvedBy:null };
      c.receiver.receipts.push(row); dots.set(key,row); ids.set(o.id,row.operation); received.push(key);
      try {
        for (const change of o.changes) {
          validateIncomingValue(c.data,change.key,change.before); validateIncomingValue(c.data,change.key,change.after);
        }
        if (hasGroupDecision(o)) validateGroupEvidence(o.changes.find(change => change.key === groupDecisionKey(o.id))?.after);
      } catch(e) {
        if (!(e instanceof SyncError)) throw e;
        row.stage="rejected"; row.reason=reason(e); rejected.push(key);
      }
    } catch(e) {
      if (!(e instanceof SyncError)) throw e;
      rejected.push(rejectAttempt(c.receiver,input,e.code));
    }
  }
  if (orderedBootstrap) {
    if (rejected.length || duplicates.length || c.receiver.receipts.some(row => row.stage === "waiting-dependencies"))
      fail("Niespójna porcja historii onboardingu.");
    const batch = received.map(key => dots.get(key)!);
    c.journal.log = receive(c.journal.log, batch.map(row => row.operation),
      (prefix, op) => verifyEvidence(c.data, prefix, op));
    for (const row of batch) row.stage = "verified";
  }
  let progress = !orderedBootstrap;
  while (progress) {
    progress = false;
    for (const row of c.receiver.receipts) {
      if (row.stage !== "received" && row.stage !== "waiting-dependencies") continue;
      const o = row.operation, n = c.journal.log.known[o.origin] ?? 0;
      if (!dominates(c.journal.log.known,o.context) || n !== o.sequence-1) {
        row.stage="waiting-dependencies"; row.reason="Brak poprzedników przyczynowych."; continue;
      }
      try {
        verifyEvidence(c.data, c.journal.log, o);
        c.journal.log=receive(c.journal.log,[o]); row.stage="verified"; row.reason="";
      } catch(e) {
        if (!(e instanceof SyncError)) throw e;
        row.stage="rejected"; row.reason=reason(e); rejected.push(dotId(o));
      }
      progress=true;
    }
  }
  c.receiver.reportConflicts=registerReportCollisions(c.journal.log,c.receiver.reportConflicts??[],c.receiver.identityAlerts??[]);
  c.receiver.reportAvailability=documentRegistry(c.journal.log,c.receiver.reportChecks??[]);
  if (received.length || rejected.length) touch(c.receiver);
  validateReceiver(c.receiver,c.journal);
  return { received, duplicates, rejected, known:structuredClone(c.journal.log.known) };
}
const signature = (log: ReplicaLog, key: string) => canonical(recordView(log,key).heads);
function registerConflicts(c: ReceiverContext) {
  const keys = new Set(c.receiver.receipts.flatMap(r=>recordMutations(r.operation).map(x=>x.key)));
  const local = businessRecords(c.data);
  const seen = new Set<string>(), repeated = new Set<string>();
  for (const op of c.journal.log.operations) for (const { key } of recordMutations(op)) {
    if (seen.has(key)) repeated.add(key);
    seen.add(key);
  }
  for (const key of keys) {
    if (!repeated.has(key)) continue;
    const view=recordView(c.journal.log,key);
    if (keyParts(key).kind==="reportNamespaces"||view.status!=="conflict") continue;
    const token=signature(c.journal.log,key), open=c.receiver.conflicts.find(v=>v.key===key && v.status==="open");
    if (open?.token===token) continue;
    if (open) open.status="superseded";
    const heads=view.heads.map(h=>c.journal.log.operations.find(o=>dotId(o)===dotId(h))!);
    const base=["visits","expenses"].includes(keyParts(key).kind)?coherentRecordBase(c.journal.log,key,heads):recordBase(c.journal.log,key,heads);
    c.receiver.conflicts.push({
      id:crypto.randomUUID(),key,kind:keyParts(key).kind,token,operations:heads.map(o=>o.id),
      baseAvailable:base.status==="value" || base.status==="deleted",base:base.status==="value" || base.status==="deleted" ? base.value : null,
      local:structuredClone(local.get(key)??null),
      remote:heads.map(o=>({operationId:o.id,value:structuredClone(recordMutations(o).find(x=>x.key===key)!.after)})),
      fields:structuredClone(view.conflicts),reason:view.reason!,status:"open",resolvedBy:null,
    });
  }
}
function applied(c: ReceiverContext) {
  return new Set([...c.journal.appliedLocal,...c.receiver.receipts.filter(settled).map(r=>dotId(r.operation))]);
}
function materialized(c: ReceiverContext, ids: Set<string>): ReplicaLog {
  const actual = new Set([...c.journal.appliedLocal,...c.receiver.receipts.filter(r=>r.stage==="applied").map(r=>dotId(r.operation))]);
  return { ...c.journal.log, waiting:[], operations:c.journal.log.operations.filter(o=>
    ids.has(dotId(o)) && (actual.has(dotId(o)) || c.receiver.receipts.find(r=>dotId(r.operation)===dotId(o))?.stage!=="resolved")) };
}
function pendingAncestors(c: ReceiverContext, o: Operation, ids: Set<string>) {
  const keys=new Set(o.changes.map(x=>x.key));
  return c.journal.log.operations.filter(p=>covers(o.context,p) && !ids.has(dotId(p)) && recordMutations(p).some(x=>keys.has(x.key)));
}
function checkParents(c:ReceiverContext,o:Operation,ids:Set<string>,data:Data=c.data) {
  for(const parent of financeParents(data,o)) {
    const inOperation=o.changes.find(x=>x.key===parent && x.after!==null);
    const source=recordView(c.journal.log,parent,o.context), present=recordView(c.journal.log,parent);
    if(!inOperation && (source.status!=="value" || present.status!=="value" ||
      c.journal.log.operations.some(p=>covers(o.context,p) && !ids.has(dotId(p)) && p.changes.some(x=>x.key===parent))))
      throw new ApplyBlocked("dependency","Rodzic finansowy jest brakujący, niezastosowany, usunięty lub w konflikcie.");
  }
  // A newer parent may have the same ID but another owner. Do not attach a
  // source visit/payment to that other client without observing that change.
  for(const change of o.changes) {
    if(keyParts(change.key).kind!=="visits"||change.after===null)continue;
    const job=(change.after as unknown as import("./visits").VisitUnit).job;
    const parent="gardens/"+encodeURIComponent(job.gardenId);
    const inOperation=o.changes.find(x=>x.key===parent&&x.after!==null);
    const source=inOperation?.after??recordView(c.journal.log,parent,o.context).value;
    const current=inOperation?.after??data.gardens.find(g=>g.id===job.gardenId);
    if(source&&current&&(source as {clientId:Json}).clientId!==(current as {clientId:Json}).clientId)
      throw new ApplyBlocked("dependency","VISIT_OWNER: Właściciel ogrodu zmienił się poza kontekstem źródłowej wizyty.");
  }
  for (const change of o.changes) {
    const {kind}=keyParts(change.key);
    if(kind!=="gardens" || change.after===null) continue;
    const garden=change.after as {[key:string]:Json}, parent="clients/"+encodeURIComponent(garden.clientId as string);
    const inOperation=o.changes.find(x=>x.key===parent && x.after!==null);
    const source=recordView(c.journal.log,parent,o.context), present=recordView(c.journal.log,parent);
    if(!inOperation && (source.status!=="value" || present.status!=="value" ||
      c.journal.log.operations.some(p=>covers(o.context,p) && !ids.has(dotId(p)) && p.changes.some(x=>x.key===parent))))
      throw new ApplyBlocked("dependency","Rodzic ogrodu jest brakujący, usunięty, niezastosowany lub w konflikcie.");
  }
}
function resolutionAncestors(c: ReceiverContext, o: Operation, ids: Set<string>) {
  const ancestors=pendingAncestors(c,o,ids), keys=new Set(o.changes.map(x=>x.key));
  for (const key of keys) {
    if (recordView(c.journal.log, key, o.context).status !== "conflict") continue;
    const scope = planResolutionGroup(c.journal.log, key, o.context, 2);
    if (scope.groups.length && scope.records.some(record => !keys.has(record.key)))
      throw new ApplyBlocked("domain", "ATOMIC_GROUP: Rozstrzygnięcie nie obejmuje wszystkich członków grupy.");
  }
  for (const p of ancestors) {
    if (p.changes.some(x=>!keys.has(x.key)))
      throw new ApplyBlocked("dependency","Rozstrzygnięcie wymaga całej wcześniejszej operacji atomowej.");
    eligibilityUnits(c.data,p);
  }
  return ancestors;
}
function closeConflicts(c: ReceiverContext, o: Operation) {
  const keys=new Set(o.changes.map(x=>x.key));
  for (const v of c.receiver.conflicts) {
    if (!keys.has(v.key) || v.status==="resolved") continue;
    const heads=v.operations.map(id=>c.journal.log.operations.find(p=>p.id===id));
    if (heads.every(p=>p && covers(o.context,p))) { v.status="resolved"; v.resolvedBy=o.id; }
  }
}
/** Pure simulation on detached objects. Each operation is validated as a whole;
 * the returned Data is written only by the explicit commit transaction. */
function simulate(c: ReceiverContext, admission?: AdmissionScope) {
  registerConflicts(c);
  c.receiver.reportConflicts=registerReportCollisions(c.journal.log,c.receiver.reportConflicts??[],c.receiver.identityAlerts??[]);
  c.receiver.reportAvailability=documentRegistry(c.journal.log,c.receiver.reportChecks??[]);
  const staged = admission?.factory === "empty" ? stageEmptyBootstrap(c.data, c.journal.log) : null;
  if (staged) {
    if (applied(c).size || c.receiver.reportConflicts?.length ||
        c.journal.log.operations.some(op => !admission!.operations.has(op.id)))
      fail("BOOTSTRAP: Niespójna granica pustego celu lub kolizja dokumentów.");
    // Only simulate against a detached adapter view. All operations, receipts
    // and document evidence in the actual context retain their original bytes.
    c = { ...c, data: staged.seed, journal: { ...c.journal, log: staged.log } };
  }
  let data=c.data;
  const ids=applied(c), log=materialized(c,ids), actions:string[]=[];
  const resolved=new Map<string,string>();
  const receipts = new Map(c.receiver.receipts.map(row => [dotId(row.operation), row]));
  const sources = new Map(c.journal.log.operations.map(op => [op.id, op]));
  let progress=true;
  while(progress) {
    progress=false;
    for (const o of c.journal.log.operations) {
      const id=dotId(o), row=receipts.get(id);
      if (!row || settled(row) || row.stage==="rejected" || ids.has(id) || admission && !admission.operations.has(o.id)) continue;
      try {
        if (o.changes.some(change => isAdmissionKey(change.key))) {
          const evidence = admissionEvidence(c.journal.log, o);
          if (evidence.sources.some(source => {
            const original = sources.get(source)!;
            return !ids.has(dotId(original));
          })) throw new ApplyBlocked("dependency", "Dowód onboardingu oczekuje na zastosowanie źródeł.");
          log.operations.push(o); ids.add(id); actions.push(id);
          row.stage = "planned"; row.reason = ""; progress = true; continue;
        }
        if (o.changes.some(change => isCsvAccountKey(change.key))) {
          csvAccountEvidence(c.journal.log, o);
          log.operations.push(o); ids.add(id); actions.push(id);
          row.stage = "planned"; row.reason = ""; progress = true; continue;
        }
        if (staged?.technical.has(o.id)) {
          log.operations.push(o); ids.add(id); actions.push(id);
          row.stage = "planned"; row.reason = ""; progress = true; continue;
        }
        const factory = admission?.factory ? applyFactoryBootstrap(data, log, o) ??
          (admission.factory === "empty" ? applyBootstrapRate(data, log, c.journal.log, o) : null) : null;
        if (factory) {
          data = factory; log.operations.push(o); ids.add(id); actions.push(id);
          row.stage = "planned"; row.reason = ""; progress = true; continue;
        }
        if(operationHasReportCollision(o,c.receiver.reportConflicts??[])) {
          row.stage="conflict";row.reason="REPORT_COLLISION: Tożsamość lub numer dokumentu wymaga świadomego uzgodnienia; zachowano oryginały.";continue;
        }
        if (hasGroupDecision(o)) {
          const keys = new Set(groupBusinessWrites(o).map(change => change.key));
          const competing = c.journal.log.operations.some(other => other.id !== o.id && hasGroupDecision(other) &&
            !covers(o.context, other) && !covers(other.context, o) &&
            groupBusinessWrites(other).some(change => keys.has(change.key)));
          if (competing || [...keys].some(key => recordView(c.journal.log, key).status === "conflict") ||
            c.journal.log.operations.some(other => other.resolution && !ids.has(dotId(other)) &&
              covers(other.context, o) && other.changes.some(change => keys.has(change.key)))) {
            row.stage = "conflict";
            row.reason = "ATOMIC_GROUP: Alternatywna decyzja grupy wymaga jawnego uzgodnienia.";
            continue;
          }
          const result = applyGroupDecision(data, c.journal.log, log, ids, o);
          if (result.sources.some(source => operationHasReportCollision(source, c.receiver.reportConflicts ?? [])))
            throw new ApplyBlocked("domain", "ATOMIC_GROUP: Konflikt wydanego dokumentu w historii grupy.");
          data = result.data;
          log.operations.push(o);
          ids.add(id);
          actions.push(id);
          row.stage = "planned";
          row.reason = "";
          for (const source of result.pending) {
            const key = dotId(source);
            ids.add(key);
            resolved.set(key, o.id);
          }
          progress = true;
          continue;
        }
        const branch=timeBranch(o,same);
        if(branch) {
          if(recordView(c.journal.log,branch.key).status==="conflict"||
            c.journal.log.operations.some(p=>p.resolution&&!ids.has(dotId(p))&&covers(p.context,o)&&p.changes.some(x=>x.key===branch.key))) {
            row.stage="conflict";row.reason="TIME_BRANCH_CONFLICT: Własny STOP nie rozstrzyga obcej historii.";continue;
          }
          const projected={...o,changes:recordMutations(o).filter(x=>x.key===branch.key)};
          checkParents(c,projected,ids,data);
          if(pendingAncestors(c,projected,ids).length) {
            row.stage="waiting-records";row.reason="TIME_BRANCH_PARENT: Oczekuje na zastosowanie własnego poprzednika.";continue;
          }
          const actual=recordView(log,branch.key),current=businessRecords(data).get(branch.key)??null;
          if(actual.status==="conflict"||!same(actual.value,current))
            throw new ApplyBlocked("domain","TIME_BRANCH_BASE: Niespójna materializowana historia.");
          data=applyTimeBranch(data,o);log.operations.push(o);ids.add(id);actions.push(id);
          row.stage="planned";row.reason="";progress=true;continue;
        }
        if(hasFinancialDecision(o)) {
          const evidence=verifyFinancialEvidence(c.journal.log,o);
          if(recordView(c.journal.log,evidence.key).status==="conflict") {
            row.stage="conflict";row.reason="FINANCIAL_DECISIONS: Równoległe decyzje wymagają kolejnego świadomego uzgodnienia.";continue;
          }
          if(c.journal.log.operations.some(p=>p.resolution&&!ids.has(dotId(p))&&covers(p.context,o)&&p.changes.some(x=>x.key===evidence.key))) {
            row.stage="conflict";row.reason="Oczekuje na nowszą świadomą decyzję; nie zastosowano alternatywy.";continue;
          }
          const ancestors=financialAncestors(c.journal.log,o,ids,data);
          requireSingleFinancialScope(c.journal.log, evidence.key, o.context);
          checkParents(c,o,ids,data);
          const before=businessRecords(data).get(evidence.key)??null,current=recordView(log,evidence.key);
          if(current.status==="conflict"||!same(current.value,before))
            throw new ApplyBlocked("domain","FINANCIAL_BASE: Baza i potwierdzona historia są niespójne.");
          data=applyFinancialDecision(data,c.journal.log,o);
          log.operations.push(o);ids.add(id);actions.push(id);row.stage="planned";row.reason="";
          for(const p of ancestors) {const key=dotId(p);ids.add(key);resolved.set(key,o.id);}
          progress=true;continue;
        }
        const cohort=applyReportCohort(data,o,c.journal.log,log,ids,c.receiver.reportAvailability??[],c.receiver.reportConflicts??[],
          (source,done,current)=>checkParents(c,source,done,current));
        if(cohort) {
          data=cohort.data;
          for(const source of cohort.operations) {
            const key=dotId(source),receipt=c.receiver.receipts.find(r=>dotId(r.operation)===key);
            if(!receipt||settled(receipt))fail("Niespójny zbiorczy zapis raportu.");
            log.operations.push(source);ids.add(key);actions.push(key);receipt.stage="planned";receipt.reason="";
          }
          progress=true;continue;
        }
        eligibilityUnits(data,o);
        if (o.changes.some(x=>recordView(c.journal.log,x.key).status==="conflict")) {
          row.stage="conflict"; row.reason="Rekord wymaga jawnego rozstrzygnięcia."; continue;
        }
        if (!o.resolution && c.journal.log.operations.some(p=>p.resolution && !ids.has(dotId(p)) && covers(p.context,o) &&
          p.changes.some(x=>o.changes.some(y=>y.key===x.key)))) {
          row.stage="conflict"; row.reason="Oczekuje na zastosowanie odebranego rozstrzygnięcia."; continue;
        }
        checkParents(c,o,ids,data);
        const ancestors=pendingAncestors(c,o,ids);
        if (!o.resolution && ancestors.length) {
          row.stage="waiting-records"; row.reason="Poprzednia wersja tego rekordu nie została zastosowana."; continue;
        }
        if (o.resolution) resolutionAncestors(c,o,ids);
        const before=businessRecords(data);
        for (const change of o.changes) {
          const current=recordView(log,change.key);
          if (current.status==="conflict" || !same(current.value,before.get(change.key)??null))
            fail("Baza i potwierdzona historia rekordu są niespójne. Nie zastosowano planu.");
        }
        const proposed={...log,operations:[...log.operations,o]};
        const values=new Map<string,Json>();
        for (const change of o.changes) {
          const view=recordView(proposed,change.key);
          if (view.status==="conflict") throw new ApplyBlocked("dependency","Brak rozstrzygnięcia poprzedniej wersji.");
          values.set(change.key,view.value);
        }
        const accounts = o.changes.some(change => keyParts(change.key).kind === "expenses") ?
          csvAccountPolicy(log, data.expenseProfiles) : undefined;
        data=applyUnits(data,values,o,accounts,staged?.historicalExpenses); log.operations.push(o); ids.add(id); actions.push(id);
        row.stage="planned"; row.reason="";
        if (o.resolution) for (const p of ancestors) {
          const key=dotId(p); ids.add(key); resolved.set(key,o.id);
        }
        progress=true;
      } catch(e) {
        if (e instanceof ApplyBlocked) { row.stage=e.code==="dependency"?"waiting-records":"blocked"; row.reason=reason(e); }
        else if(e instanceof SyncError&&(hasFinancialDecision(o)||hasGroupDecision(o))&&["INVALID","PRECONDITION"].includes(e.code)) {
          row.stage="blocked";row.reason="FINANCIAL_PROOF_REVIEW: "+reason(e);
        } else throw e;
      }
    }
  }
  if (staged) {
    if (ids.size !== c.journal.log.operations.length) {
      const problem = c.receiver.receipts.find(row => !ids.has(dotId(row.operation)));
      fail("BOOTSTRAP: " + (problem?.reason || "Niepełny zakres operacji."));
    }
    data = staged.finish(data);
  }
  return {data,actions,resolved};
}
export function planReceived(c: ReceiverContext, admission?: AdmissionScope): PlanSummary {
  requireActive(c); validateReceiver(c.receiver,c.journal);
  const proposed=simulate(c, admission);
  touch(c.receiver);
  const plan:SyncPlan|null=proposed.actions.length ? {id:crypto.randomUUID(),stateRevision:c.revision,
    receiverRevision:c.receiver.revision,knowledge:canonical(c.journal.log.known),operations:proposed.actions} : null;
  c.receiver.plan=plan;
  validateReceiver(c.receiver,c.journal);
  return {plan,planned:proposed.actions.length,conflicts:c.receiver.conflicts.filter(v=>v.status==="open").length+(c.receiver.reportConflicts?.length??0)+(c.receiver.reportAvailability?.filter(v=>v.status==="conflict").length??0),
    blocked:c.receiver.receipts.filter(r=>r.stage==="blocked").length,
    dependencies:c.receiver.receipts.filter(r=>r.stage==="waiting-records" || r.stage==="waiting-dependencies").length,
    rejected:c.receiver.receipts.filter(r=>r.stage==="rejected").length};
}
export function commitReceived(c: ReceiverContext, planId:string, admission?: AdmissionScope): CommitReceipt {
  requireActive(c); validateReceiver(c.receiver,c.journal);
  const old=c.receiver.commits.find(v=>v.planId===planId);
  if(old) return structuredClone(old); // Lost confirmation: return the original durable result.
  const p=c.receiver.plan;
  if(!p || p.id!==planId || p.stateRevision!==c.revision || p.receiverRevision!==c.receiver.revision ||
    p.knowledge!==canonical(c.journal.log.known)) fail("Plan jest nieaktualny. Sprawdź zmiany ponownie.");
  const proposed=simulate(c, admission);
  if(!same(proposed.actions,p.operations)) fail("Wynik planu zmienił się. Nie zapisano danych.");
  c.data=proposed.data; c.revision++; c.journal.lastRevision=c.revision;
  const receipts = new Map(c.receiver.receipts.map(row => [dotId(row.operation), row]));
  for (const id of proposed.actions) {
    const row = receipts.get(id)!;
    row.stage="applied"; row.reason=""; row.appliedRevision=c.revision;
    if(row.operation.resolution) closeConflicts(c,row.operation);
  }
  for (const [id,resolutionId] of proposed.resolved) {
    const row=c.receiver.receipts.find(r=>dotId(r.operation)===id)!;
    if(row.stage!=="applied") { row.stage="resolved"; row.reason="Zastąpiono jawnym rozstrzygnięciem."; row.resolvedBy=resolutionId; }
  }
  const result:CommitReceipt={planId,stateRevision:c.revision,operations:proposed.actions,resolved:[...proposed.resolved.keys()]};
  c.receiver.commits.push(result); c.receiver.plan=null; touch(c.receiver);
  validateReceiver(c.receiver,c.journal); return structuredClone(result);
}
export function decideConflict(c: ReceiverContext, decision:ConflictDecision) {
  requireActive(c); validateReceiver(c.receiver,c.journal); canonical(decision);
  if(!decision || Object.keys(decision).sort().join("|")!=="choice|conflictId|token" ||
    !decision.choice || !["local","remote","custom"].includes(decision.choice.kind))
    throw new SyncError("INVALID","Nieprawidłowa decyzja konfliktu.");
  const conflict=c.receiver.conflicts.find(v=>v.id===decision.conflictId && v.status==="open");
  if(!conflict || conflict.token!==decision.token || signature(c.journal.log,conflict.key)!==conflict.token)
    fail("Konflikt zmienił się. Odczytaj aktualne warianty.");
  const view=recordView(c.journal.log,conflict.key);
  if(view.status!=="conflict") fail("Odebrano już nowsze rozstrzygnięcie. Sprawdź plan.");
  const current=businessRecords(c.data), local=current.get(conflict.key)??null;
  let value:Json;
  const choice=decision.choice;
  if(choice.kind==="custom") {
    if(Object.keys(choice).sort().join("|")!=="kind|value") throw new SyncError("INVALID","Nieprawidłowa decyzja.");
    value=structuredClone(choice.value);
  } else {
    if(Object.keys(choice).sort().join("|")!==(choice.kind==="local"?"kind":"kind|operationId"))
      throw new SyncError("INVALID","Nieprawidłowa decyzja.");
    if(choice.kind==="local") {
      if(!same(local,conflict.local)) fail("Lokalna wersja zmieniła się od wyświetlenia konfliktu.");
      value=structuredClone(local);
    } else {
      const remote=conflict.remote.find(v=>v.operationId===choice.operationId);
      if(!remote) fail("Wybrany wariant nie należy do aktualnego konfliktu.");
      const source=c.journal.log.operations.find(o=>o.id===remote.operationId)?.changes.find(x=>x.key===conflict.key);
      if(!source || !same(source.after,remote.value)) throw new SyncError("INVALID","Wariant nie odpowiada oryginalnej operacji.");
      value=structuredClone(source.after);
    }
    if(view.reason==="fields" && value && typeof value==="object" && !Array.isArray(value)) {
      const merged={...(view.value as {[key:string]:Json})};
      for(const field of view.conflicts) {
        if(Object.hasOwn(value,field.field)) merged[field.field]=(value as {[key:string]:Json})[field.field];
        else delete merged[field.field];
      }
      value=merged;
    }
  }
  const {kind,id}=keyParts(conflict.key);
  if((kind==="notes" || kind==="todos") && value!==null) {
    const alternatives=[local,...conflict.remote.map(v=>v.value)].filter(v=>v!==null) as {[key:string]:Json}[];
    value={...(value as object),revision:Math.max(...alternatives.map(v=>v.revision as number))+1,updatedAt:Date.now()} as Json;
  }
  const changes=[{key:conflict.key,before:local,after:value}];
  if(kind==="notes" || kind==="todos") {
    const recordKind=kind==="notes"?"note":"todo", tombKey="deskTombstones/"+encodeURIComponent(recordKind+"/"+id);
    const old=recordView(c.journal.log,tombKey);
    if(old.status==="conflict") fail("Powiązany tombstone ma osobny konflikt. Wymaga uzgodnienia całej grupy.");
    const revisions=[local,...conflict.remote.map(v=>v.value)].filter(v=>v!==null) as {[key:string]:Json}[];
    const tomb=value===null ? old.value ?? {kind:recordKind,id,deletedAt:Date.now(),
      revision:Math.max(...revisions.map(v=>v.revision as number))+1} : null;
    changes.push({key:tombKey,before:old.value,after:tomb});
  }
  eligibility(c.data,changes);
  const appended=appendLocal(c.journal.log,changes,{resolution:true}), o=appended.operation!;
  checkParents(c,o,applied(c));
  const ancestors=resolutionAncestors(c,o,applied(c));
  const next=applyBasic(c.data,new Map(changes.map(x=>[x.key,x.after])));
  c.journal.log=appended.log; c.journal.appliedLocal.push(dotId(o));
  c.data=next; c.revision++; c.journal.lastRevision=c.revision;
  for(const p of ancestors) {
    const row=c.receiver.receipts.find(r=>dotId(r.operation)===dotId(p));
    if(row && row.stage!=="applied") { row.stage="resolved"; row.resolvedBy=o.id; row.reason="Zastąpiono jawnym rozstrzygnięciem."; }
  }
  closeConflicts(c,o); c.receiver.plan=null; touch(c.receiver);
  validateReceiver(c.receiver,c.journal);
  return {operationId:o.id,dot:dotId(o),stateRevision:c.revision};
}


/** Local conscious action only. A retry with the same UUID and exact request
 * returns its durable original result. A stale token never creates a new op. */
function requireSingleFinancialScope(log: ReplicaLog, key: string, context = log.known) {
  const scope = planResolutionGroup(log, key, context, 2);
  if (scope.groups.length)
    throw new ApplyBlocked("domain", "ATOMIC_GROUP: Ta decyzja wymaga jawnego uzgodnienia całej grupy.");
}

export function previewGroupConflict(c: ReceiverContext, seed: string) {
  requireActive(c);
  return previewGroup(c, previewGroupScope(c.data, c.journal.log, seed));
}

export function previewGroupRecovery(c: ReceiverContext, operationId: string) {
  requireActive(c);
  return previewGroup(c, previewRecoveryScope(c.data, c.journal.log, operationId));
}

function previewGroup(c: ReceiverContext, scope: ReturnType<typeof previewGroupScope>) {
  const current = businessRecords(c.data);
  return {
    ...scope,
    stateRevision: c.revision,
    records: scope.records.map(record => ({ ...record, local: structuredClone(current.get(record.key) ?? null) })),
  };
}

export function decideGroupConflict(c: ReceiverContext, request: GroupDecisionRequest) {
  requireActive(c);
  validateGroupRequest(request);
  const old = c.receiver.groupCommits?.find(commit => commit.request.id === request.id);
  if (old) {
    if (!same(old.request, request)) throw new SyncError("EQUIVOCATION", "UUID decyzji grupy ma inną treść.");
    return { operationId: request.id, stateRevision: old.stateRevision };
  }
  const scope = previewGroupScope(c.data, c.journal.log, request.seed, request.recovery);
  if (scope.token !== request.token || c.revision !== request.stateRevision)
    fail("Plan grupy zmienił się. Sprawdź aktualne warianty.");
  const changes = buildGroupChanges(c.data, c.journal.log, request, scope, Date.now());
  const appended = appendLocal(c.journal.log, changes, { id: request.id, resolution: true });
  const operation = appended.operation!;
  const ids = applied(c);
  const result = applyGroupDecision(c.data, c.journal.log, materialized(c, ids), ids, operation);
  if ([...scope.sources, operation].some(source => operationHasReportCollision(source, c.receiver.reportConflicts ?? [])))
    throw new ApplyBlocked("domain", "ATOMIC_GROUP: Wydany dokument wymaga osobnego uzgodnienia.");
  c.data = result.data;
  c.revision++;
  c.journal.log = appended.log;
  c.journal.lastRevision = c.revision;
  c.journal.appliedLocal.push(dotId(operation));
  for (const source of result.pending) {
    const row = c.receiver.receipts.find(receipt => receipt.operation.id === source.id)!;
    row.stage = "resolved";
    row.resolvedBy = operation.id;
    row.reason = "Uzgodniono całą grupę. Zachowano oryginalną operację.";
  }
  closeConflicts(c, operation);
  (c.receiver.groupCommits ??= []).push({ request: structuredClone(request), stateRevision: c.revision });
  touch(c.receiver);
  validateReceiver(c.receiver, c.journal);
  return { operationId: operation.id, stateRevision: c.revision };
}

export function decideFinancialConflict(c:ReceiverContext,request:FinancialDecisionRequest) {
  requireActive(c);validateReceiver(c.receiver,c.journal);validateDecisionRequest(request);
  const old=c.receiver.financialCommits?.find(v=>v.operationId===request.id);
  if(old) {
    if(!same(old.request,request))throw new SyncError("EQUIVOCATION","UUID decyzji ma inną treść.");
    return {operationId:old.operationId,stateRevision:old.stateRevision};
  }
  const conflict=c.receiver.conflicts.find(v=>v.id===request.conflictId&&v.status==="open");
  if(!conflict||conflict.token!==request.token||signature(c.journal.log,conflict.key)!==request.token)
    fail("Konflikt zmienił się. Odczytaj aktualne warianty.");
  if((conflict.kind==="visits"?"visit":conflict.kind==="expenses"?"expense":"unsupported")!==request.intent.kind)
    throw new ApplyBlocked("unsupported","Ten typ finansów wymaga osobnego onboardingu lub adaptera.");
  requireSingleFinancialScope(c.journal.log, conflict.key);
  const proof=financialSources(c.journal.log,conflict.key);
  const evidence:FinancialEvidence={version:1,id:request.id,key:conflict.key,...proof,
    intent:structuredClone(request.intent),rationale:request.rationale,at:Date.now(),result:null};
  // Evidence shape and the exact controlled outcome are validated again below.
  evidence.result=reconstructFinancialResult(c.data,evidence,c.journal.log);
  const before=businessRecords(c.data).get(conflict.key)??null;
  const appended=appendLocal(c.journal.log,[
    {key:conflict.key,before,after:evidence.result},
    {key:decisionKey(request.id),before:null,after:evidence as unknown as Json},
  ],{id:request.id,resolution:true}),o=appended.operation!;
  verifyFinancialEvidence(c.journal.log,o);
  const ids=applied(c),ancestors=financialAncestors(c.journal.log,o,ids,c.data);
  checkParents(c,o,ids);
  const actual=recordView(materialized(c,ids),conflict.key);
  if(actual.status==="conflict"||!same(actual.value,before))
    fail("Dane i potwierdzona historia rekordu są niespójne.");
  const next=applyFinancialDecision(c.data,c.journal.log,o);
  c.journal.log=appended.log;c.journal.appliedLocal.push(dotId(o));
  c.data=next;c.revision++;c.journal.lastRevision=c.revision;
  for(const p of ancestors) {
    const row=c.receiver.receipts.find(v=>v.operation.id===p.id);
    if(row&&row.stage!=="applied") {
      row.stage="resolved";row.resolvedBy=o.id;row.reason="Uzgodniono świadomą decyzją; oryginał zachowano w audycie.";
    }
  }
  closeConflicts(c,o);c.receiver.plan=null;
  (c.receiver.financialCommits??=[]).push({request:structuredClone(request),operationId:o.id,stateRevision:c.revision});
  touch(c.receiver);validateReceiver(c.receiver,c.journal);
  return {operationId:o.id,stateRevision:c.revision};
}
