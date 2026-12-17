import type { Data } from "../domain";
import { appendLocal, canonical, dotId, newLog, same } from "./causal";
import type { JournalState } from "./journal";
import { SyncError, syncLimits, type Json, type Operation } from "./model";
import {
  isFactoryRecord, makeOnboardingOffer, previewOnboarding,
  type OnboardingBinding, type OnboardingDevice, type OnboardingOffer, type OnboardingPlan, type OnboardingProvenance,
} from "./onboarding";
import {
  admissionEvidence, admissionKey, bootstrapOperationLimit, isAdmissionKey, validateAdmissionRequest,
  type AdmissionEvidence, type AdmissionIntent, type AdmissionReceipt, type AdmissionRequest,
} from "./onboarding-evidence";
import { sha256 } from "./packets";
import { checkReportOperations, documentRegistry, type ReportCheck } from "./report-documents";
import { businessRecords } from "./records";
import { commitReceived, initialReceiver, planReceived, receiveDurably, type AdmissionScope, type ReceiverContext } from "./receiver";
import type { CommitReceipt, ReceiverState } from "./receiver-model";

export interface AdmissionSnapshot {
  data: Data;
  stateRevision: number;
  receiverRevision: number;
  journal: JournalState | null;
  receiver: ReceiverState | null;
  device: OnboardingDevice;
  provenance: OnboardingProvenance;
}
export interface AdmissionPreview extends OnboardingPlan {
  targetInstallation: string;
  intent: AdmissionIntent | null;
  application: { applied: string[]; resolved: string[]; blocked: { operationId: string; reason: string }[] };
}
export interface PreparedAdmission {
  preview: AdmissionPreview;
  peer: OnboardingOffer;
  peerDigest: string;
  operations: Operation[];
  checks: ReportCheck[];
  output: string;
}

const digest = (value: unknown) => sha256(new TextEncoder().encode(canonical(value)));
const portable = (data: Data) => canonical([...businessRecords(data)].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
const refuse = (reason: string): never => { throw new SyncError("PRECONDITION", reason); };

export function emptyAdmissionJournal(installation: string, revision: number): JournalState {
  return { version: 1, log: newLog(installation), lastRevision: revision, mode: "active", appliedLocal: [], restoreCount: 0 };
}
function ownRequest(e: AdmissionEvidence): AdmissionRequest {
  const { version: _version, datasetId: _datasetId, peerDigest: _peerDigest,
    local: _local, peer: _peer, sources: _sources, ...request } = e;
  return request;
}
export function replayAdmission(receiver: ReceiverState | null, request: AdmissionRequest,
  device: OnboardingDevice, authenticatedPeer: OnboardingDevice, peerDigest: string) {
  validateAdmissionRequest(request);
  const old = receiver?.admissions?.find(row => row.evidence.id === request.id);
  if (!old) return null;
  if (!same(ownRequest(old.evidence), request) || old.evidence.peerDigest !== peerDigest ||
      !same(old.evidence.local.device, device) || !same(old.evidence.peer.device, authenticatedPeer))
    throw new SyncError("EQUIVOCATION", "UUID onboardingu wskazuje inne zatwierdzenie.");
  return structuredClone(old);
}

function execute(c: ReceiverContext, operations: Operation[], checks: ReportCheck[], intent: AdmissionIntent) {
  const bootstrap = intent === "bootstrap-empty";
  const limit = bootstrap ? bootstrapOperationLimit : syncLimits.waiting;
  if (operations.length > limit)
    throw new SyncError("LIMIT", "Historia przekracza limit " + limit + " operacji. Nie zapisano żadnej części bazy.");
  const approved = new Set(operations.map(op => op.id));
  // Only process a topologically validated offer this way. Do not apply,
  // acknowledge or persist a prefix, even if an entire batch is valid.
  for (let i = 0; i < operations.length; i += syncLimits.waiting) {
    const receiving = receiveDurably(c, operations.slice(i, i + syncLimits.waiting), bootstrap);
    if (receiving.rejected.length) refuse("Co najmniej jedna oryginalna operacja została odrzucona.");
  }
  c.receiver.reportChecks = checks;
  c.receiver.reportAvailability = documentRegistry(c.journal.log, checks);
  if (bootstrap && c.receiver.reportAvailability.some(report => report.status === "source-only"))
    refuse("REPORT_ASSETS_REQUIRED: Raport ze zdjęciem lub logo wymaga lokalnych plików. Nie zapisano częściowej bazy.");
  const scope: AdmissionScope = { operations: approved,
    factory: intent === "bootstrap-empty" ? "empty" : intent === "keep-independent" ? "equal" : null };
  const proposal = planReceived(c, scope);
  const committed: Pick<CommitReceipt, "operations" | "resolved"> = proposal.plan ?
    commitReceived(c, proposal.plan.id, scope) : { operations: [], resolved: [] };
  const preserved = new Set([...c.journal.appliedLocal, ...c.receiver.receipts
    .filter(row => row.stage === "applied" || row.stage === "resolved").map(row => dotId(row.operation))]);
  const blocked = operations.filter(op => !preserved.has(dotId(op))).map(op => ({
    operationId: op.id,
    reason: c.receiver.receipts.find(row => row.operation.id === op.id)?.reason || "Brak potwierdzonego zapisu źródła.",
  }));
  const scoped = new Set(operations.map(dotId));
  if ([...committed.operations, ...committed.resolved].some(id => !scoped.has(id)))
    refuse("Operacja wymaga niezależnego rozstrzygnięcia poza zatwierdzonym planem.");
  return { applied: committed.operations, resolved: committed.resolved, blocked };
}

function selectDataset(log: JournalState["log"], id: string) {
  const known = new Set(log.operations.filter(op => op.changes.some(change => isAdmissionKey(change.key)))
    .map(op => admissionEvidence(log, op).datasetId));
  if (known.size > 1) refuse("Rozłączne dowody zbiorów danych wymagają jawnego uzgodnienia.");
  return known.values().next().value ?? id;
}

export async function prepareAdmission(snapshot: AdmissionSnapshot, peer: OnboardingOffer, authenticatedPeer: OnboardingDevice,
  targetInstallation: string, previous?: OnboardingBinding): Promise<PreparedAdmission> {
  const local = await makeOnboardingOffer(snapshot);
  const peerDigest = await digest(peer);
  const recorded = snapshot.receiver?.admissions?.find(row => row.evidence.peer.device.id === authenticatedPeer.id)?.evidence.peer;
  const boundLocal = snapshot.receiver?.admissions?.[0]?.evidence.local.device;
  const plan = await previewOnboarding(local, peer, authenticatedPeer, recorded ?? previous);
  const journal = snapshot.journal;
  newLog(targetInstallation);
  type Blocked = AdmissionPreview["application"]["blocked"];
  let blocked: Blocked = [], applied: string[] = [], resolved: string[] = [], output = "";
  let intent: AdmissionIntent | null = null;
  const source = peer.journal;
  const operations = source?.log.operations ?? [];
  let checks: ReportCheck[] = [];
  if (boundLocal && !same(boundLocal, local.device)) {
    plan.kind = "incompatible";
    plan.reason = "Tożsamość bieżącego urządzenia zmieniła się od poprzedniego onboardingu.";
  }
  if (source && operations.length && journal?.log.installation === targetInstallation) {
    if (plan.kind === "shared-history") intent = "join-shared";
    if (plan.kind === "independent") intent = "keep-independent";
  }
  if (source && operations.length && !journal && plan.kind === "empty-target" && plan.source === "peer" &&
      source.log.installation !== targetInstallation && !Object.hasOwn(source.log.known, targetInstallation)) intent = "bootstrap-empty";
  if (intent) {
    const shadowJournal = structuredClone(journal ?? emptyAdmissionJournal(targetInstallation, local.stateRevision));
    const shadow: ReceiverContext = {
      data: structuredClone(snapshot.data), revision: local.stateRevision, journal: shadowJournal,
      receiver: structuredClone(snapshot.receiver ?? initialReceiver(shadowJournal)),
    };
    try {
      if (source?.log.waiting.length) refuse("Niepełna historia źródłowa. Brakuje poprzedników.");
      if (intent !== "bootstrap-empty") {
        const records = businessRecords(snapshot.data), combined = [...shadowJournal.log.operations, ...operations];
        for (const record of plan.records) {
          if (record.kind !== "identity-conflict" && !(record.kind === "unproven" && record.present === "both")) continue;
          const current = records.get(record.key) ?? null;
          const identicalFactoryPreset = record.equalContent && isFactoryRecord(record.key, current) &&
            combined.every(op => op.changes.every(change => change.key !== record.key ||
              !op.resolution && change.before === null && same(change.after, current)));
          if (!identicalFactoryPreset && record.key === "settings/business")
            refuse("RATE_REVIEW: Niezależne historie stawki wymagają odrębnego dowodu wyboru. Nie zmieniono stawki ani wizyt.");
          if (!identicalFactoryPreset)
            refuse("IDENTITY_REVIEW: Rekord " + record.key + " ma niezależne korzenie. Wynik wymaga osobnego dowodu.");
        }
      }
      const byId = new Map([...shadowJournal.log.operations, ...operations].map(op => [op.id, op]));
      checks = await checkReportOperations([...byId.values()]);
      ({ blocked, applied, resolved } = execute(shadow, operations, checks, intent));
      selectDataset(shadow.journal.log, targetInstallation);
      if (intent === "bootstrap-empty" && !blocked.length) {
        const candidate = await makeOnboardingOffer({ ...snapshot, data: shadow.data, journal: shadow.journal,
          stateRevision: shadow.revision, receiverRevision: shadow.receiver.revision });
        if (!same(candidate.records, peer.records))
          refuse("Wynik replay nie odtwarza całej przenośnej projekcji źródła.");
      }
      output = portable(shadow.data);
    } catch (error) {
      if (!(error instanceof SyncError)) throw error;
      blocked.push({ operationId: "", reason: error.message });
    }
  } else blocked.push({ operationId: "", reason: plan.reason });
  const application = { applied, resolved, blocked };
  const token = await digest({ classification: plan.token, targetInstallation, intent, application });
  return { preview: { ...plan, token, targetInstallation, intent, application }, peer, peerDigest, operations, checks, output };
}

export function commitAdmission(c: ReceiverContext, prepared: PreparedAdmission, request: AdmissionRequest,
  local: OnboardingDevice, authenticatedPeer: OnboardingDevice): AdmissionReceipt {
  const p = prepared.preview;
  const existing = replayAdmission(c.receiver, request, local, authenticatedPeer, prepared.peerDigest);
  if (existing) return existing;
  if (p.token !== request.token || p.localRevision !== request.stateRevision ||
      p.receiverRevision !== request.receiverRevision || c.revision !== request.stateRevision ||
      c.receiver.revision !== request.receiverRevision || p.intent !== request.intent ||
      c.journal.log.installation !== request.targetInstallation)
    refuse("Podgląd lub decyzja onboardingu jest nieaktualna.");
  if (p.application.blocked.length) refuse("Co najmniej jeden członek planu pozostaje zablokowany.");
  const startingRevision = c.revision;
  const applied = execute(c, prepared.operations, prepared.checks, request.intent);
  if (!same(applied, p.application) || portable(c.data) !== prepared.output)
    refuse("Odtworzony wynik różni się od zatwierdzonego planu.");
  const datasetId = selectDataset(c.journal.log, request.id);
  const sourceIds = new Set(prepared.operations.map(op => op.id));
  if (datasetId !== request.id) sourceIds.add(datasetId);
  const evidence: AdmissionEvidence = {
    ...request, version: sourceIds.size > syncLimits.waiting ? 2 : 1, datasetId, peerDigest: prepared.peerDigest,
    local: { device: local, installation: request.targetInstallation },
    peer: { device: authenticatedPeer, installation: prepared.peer.journal!.log.installation },
    sources: [...sourceIds].sort(),
  };
  const written = appendLocal(c.journal.log, [{ key: admissionKey(request.id), before: null, after: evidence as unknown as Json }], { id: request.id });
  if (!written.operation) throw new SyncError("INVALID", "Nie powstał dowód onboardingu.");
  admissionEvidence(c.journal.log, written.operation);
  c.journal.log = written.log;
  c.journal.appliedLocal.push(dotId(written.operation));
  // commitReceived may have already advanced the common revision.
  if (c.revision === startingRevision) c.revision++;
  c.journal.lastRevision = c.revision;
  c.receiver.revision++;
  c.receiver.plan = null;
  const receipt: AdmissionReceipt = { evidence, applied: applied.applied, resolved: applied.resolved, stateRevision: c.revision };
  (c.receiver.admissions ??= []).push(receipt);
  return structuredClone(receipt);
}
