import { canonical, covers, dotId, newLog, same } from "./causal";
import type { JournalState } from "./journal";
import type { OnboardingBinding } from "./onboarding";
import { SyncError, syncLimits, type Operation, type ReplicaLog } from "./model";

// Two bounded batches for a complete, ordered empty-target replay. Version 1
// remains capped at one batch, including relayed proof validation.
export const bootstrapOperationLimit = 2 * syncLimits.waiting;
export type AdmissionIntent = "bootstrap-empty" | "join-shared" | "keep-independent";
export interface AdmissionRequest {
  id: string;
  token: string;
  targetInstallation: string;
  stateRevision: number;
  receiverRevision: number;
  intent: AdmissionIntent;
}
export interface AdmissionEvidence extends AdmissionRequest {
  version: 1 | 2;
  datasetId: string;
  peerDigest: string;
  local: OnboardingBinding;
  peer: OnboardingBinding;
  sources: string[];
}
export interface AdmissionReceipt {
  evidence: AdmissionEvidence;
  applied: string[];
  resolved: string[];
  stateRevision: number;
}

export const admissionKey = (id: string) => "onboardingAdmissions/" + id;
export const isAdmissionKey = (key: string) => key.startsWith("onboardingAdmissions/");
const hash = /^[a-f0-9]{64}$/;
function invalid(): never { throw new SyncError("INVALID", "Niespójny dowód onboardingu."); }
function shape(value: unknown, keys: string[]) {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    same(Object.keys(value).sort(), [...keys].sort());
}
function revision(value: unknown) { return Number.isSafeInteger(value) && (value as number) >= 0; }

export function validateAdmissionRequest(request: AdmissionRequest) {
  if (!shape(request, ["id", "token", "targetInstallation", "stateRevision", "receiverRevision", "intent"]) ||
      typeof request.token !== "string" || !hash.test(request.token) ||
      !revision(request.stateRevision) || !revision(request.receiverRevision) ||
      !["bootstrap-empty", "join-shared", "keep-independent"].includes(request.intent)) invalid();
  newLog(request.id);
  newLog(request.targetInstallation);
}
function validateBinding(binding: OnboardingBinding) {
  if (!shape(binding, ["device", "installation"]) || !shape(binding.device, ["id", "fingerprint"]) ||
      typeof binding.device.fingerprint !== "string" || !hash.test(binding.device.fingerprint)) invalid();
  newLog(binding.device.id);
  newLog(binding.installation);
}
export function validateAdmissionEvidence(value: unknown): asserts value is AdmissionEvidence {
  if (!shape(value, ["id", "token", "targetInstallation", "stateRevision", "receiverRevision", "intent",
    "version", "datasetId", "peerDigest", "local", "peer", "sources"])) invalid();
  const e = value as AdmissionEvidence;
  const { version, datasetId, peerDigest, local, peer, sources, ...request } = e;
  validateAdmissionRequest(request);
  newLog(datasetId);
  validateBinding(local);
  validateBinding(peer);
  if (typeof peerDigest !== "string" || !hash.test(peerDigest) || local.installation !== request.targetInstallation ||
      local.installation === peer.installation || local.device.id === peer.device.id ||
      local.device.fingerprint === peer.device.fingerprint ||
      !Array.isArray(sources) || !sources.length ||
      (version === 1 ? sources.length > syncLimits.waiting :
        version !== 2 || request.intent !== "bootstrap-empty" ||
        sources.length <= syncLimits.waiting || sources.length > bootstrapOperationLimit) ||
      !same(sources, [...new Set(sources)].sort())) invalid();
  for (const id of sources) newLog(id);
}

/** A relayed assertion is historical evidence only. A durable device binding
 * is established solely by a locally approved authenticated session. */
export function admissionEvidence(log: ReplicaLog, operation: Operation) {
  const change = operation.changes[0], e = change?.after;
  validateAdmissionEvidence(e);
  if (operation.resolution || operation.changes.length !== 1 || change.key !== admissionKey(operation.id) ||
      change.before !== null || e.id !== operation.id || operation.origin !== e.local.installation) invalid();
  // A fresh target's first local write acknowledges its entire causal
  // prefix. Each origin has contiguous dots. Together with the unique,
  // covered UUIDs below this also rules out omissions and v2 -> v1 truncation.
  // Existing targets can have unrelated local history outside the peer offer.
  if (e.intent === "bootstrap-empty" && (operation.sequence !== 1 ||
      Object.values(operation.context).reduce((total, count) => total + count, 0) !== e.sources.length)) invalid();
  const originals = new Map(log.operations.map(source => [source.id, source]));
  if (e.sources.some(id => {
    const source = originals.get(id);
    return !source || !covers(operation.context, source);
  })) invalid();
  if (e.datasetId !== e.id) {
    const root = originals.get(e.datasetId);
    if (!root || !covers(operation.context, root) || !e.sources.includes(root.id) ||
        root.changes.length !== 1 || root.changes[0].key !== admissionKey(root.id)) invalid();
    const rootEvidence = root.changes[0].after;
    validateAdmissionEvidence(rootEvidence);
    if (rootEvidence.datasetId !== root.id || rootEvidence.id !== root.id) invalid();
  }
  return e;
}

export function validateAdmissionReceipts(receipts: AdmissionReceipt[], journal: JournalState) {
  if (!Array.isArray(receipts) || receipts.length > syncLimits.operations) invalid();
  const ids = new Set<string>();
  for (const receipt of receipts) {
    if (!shape(receipt, ["evidence", "applied", "resolved", "stateRevision"]) ||
        !revision(receipt.stateRevision) || receipt.stateRevision > journal.lastRevision ||
        !Array.isArray(receipt.applied) || !Array.isArray(receipt.resolved)) invalid();
    validateAdmissionEvidence(receipt.evidence);
    const operation = journal.log.operations.find(source => source.id === receipt.evidence.id);
    if (!operation || operation.origin !== journal.log.installation || ids.has(operation.id) ||
        !journal.appliedLocal.includes(dotId(operation)) ||
        !same(admissionEvidence(journal.log, operation), receipt.evidence)) invalid();
    ids.add(operation.id);
  }
  canonical(receipts);
}
