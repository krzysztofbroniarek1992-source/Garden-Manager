import type { Data } from "../domain";
import { initialExpenseData } from "../expenses/model";
import { starterTemplates } from "../checklists/starters";
import { canonical, dotId, newLog, same } from "./causal";
import { validateJournal, type JournalState } from "./journal";
import { SyncError, syncLimits, type Json, type Operation } from "./model";
import { sha256 } from "./packets";
import { businessRecords, validateWireProjection } from "./records";

export const BUSINESS_RESTORE_MARKER = "business-restore-observed";
export type OnboardingDevice = Readonly<{ id: string; fingerprint: string }>;
export type OnboardingProvenance = "local" | "business-copy";
export interface OnboardingOffer {
  version: 1;
  dataVersion: 12;
  device: OnboardingDevice;
  stateRevision: number;
  receiverRevision: number;
  journal: JournalState | null;
  provenance: OnboardingProvenance;
  empty: boolean;
  records: Array<{ key: string; sha256: string }>;
}
export type OnboardingKind = "empty-target" | "shared-history" | "independent" |
  "business-copy" | "restore-review" | "incompatible";
export interface OnboardingBinding {
  device: OnboardingDevice;
  installation: string;
}
export interface OnboardingRecord {
  key: string;
  kind: "shared" | "independent" | "identity-conflict" | "unproven";
  present: "local" | "peer" | "both" | "history";
  equalContent: boolean;
  roots: { local: string[]; peer: string[] };
}
export interface OnboardingPlan {
  kind: OnboardingKind;
  reason: string;
  token: string;
  localRevision: number;
  receiverRevision: number;
  peerRevision: number;
  commonOperations: string[];
  records: OnboardingRecord[];
  source: "local" | "peer" | null;
}

const hashPattern = /^[a-f0-9]{64}$/;
function invalid(message: string): never { throw new SyncError("INVALID", message); }
function fields(value: unknown, keys: string[]) {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    same(Object.keys(value).sort(), [...keys].sort());
}
function validateDevice(device: OnboardingDevice) {
  if (!fields(device, ["id", "fingerprint"]) || typeof device.fingerprint !== "string" ||
      !hashPattern.test(device.fingerprint)) invalid("Nieprawidłowa tożsamość urządzenia GM-011A.");
  newLog(device.id);
}
function revision(value: number) { return Number.isSafeInteger(value) && value >= 0; }
const bytes = (value: string) => new TextEncoder().encode(value);
const digest = (value: unknown) => sha256(bytes(canonical(value)));

const defaults = initialExpenseData();
const factoryExpenses = new Map<string, unknown>([
  ...defaults.expenseCategories.map(row => ["expenseCategories/" + encodeURIComponent(row.id), row] as const),
  ...defaults.expenseRules.map(row => ["expenseRules/" + encodeURIComponent(row.id), row] as const),
]);
const factoryTemplates = new Map(starterTemplates().map(row => ["workTemplates/" + encodeURIComponent(row.id), row]));

export function isFactoryRecord(key: string, value: Json) {
  if (key === "settings/business") return same(value, { hourlyRate: 120 });
  if (key === "counters/reportSequence") return value === 0;
  if (key.startsWith("workTemplates/") && value && typeof value === "object" && !Array.isArray(value)) {
    const template = factoryTemplates.get(key);
    return !!template && same({ ...value, createdAt: 0, updatedAt: 0 }, template);
  }
  return factoryExpenses.has(key) && same(value, factoryExpenses.get(key));
}

function businessOperation(operation: Operation) {
  return operation.changes.some(change => !isFactoryRecord(change.key, change.after) || change.before !== null);
}

/** A reset-looking snapshot with a deleted record or unfinished journal
 * operation is not empty. Factory defaults are recognized by value only
 * to avoid calling starter templates and categories user records. */
export function emptyOnboardingTarget(data: Data, journal: JournalState | null) {
  if (data.photos.length || data.photoRestoreId !== null || data.timer !== null ||
      journal?.mode === "restore-review" || journal?.log.waiting.length ||
      journal?.log.operations.some(businessOperation)) return false;
  return [...businessRecords(data)].every(([key, value]) => isFactoryRecord(key, value));
}

export async function makeOnboardingOffer(input: {
  data: Data;
  stateRevision: number;
  receiverRevision: number;
  journal: JournalState | null;
  device: OnboardingDevice;
  provenance: OnboardingProvenance;
}): Promise<OnboardingOffer> {
  const snapshot = structuredClone(input);
  const records = [...businessRecords(snapshot.data)].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (records.length > syncLimits.operations) throw new SyncError("LIMIT", "Za dużo rekordów do podglądu.");
  const proofs: OnboardingOffer["records"] = [];
  for (let i = 0; i < records.length; i += 128) {
    proofs.push(...await Promise.all(records.slice(i, i + 128).map(async ([key, value]) =>
      ({ key, sha256: await digest(value) }))));
  }
  const offer: OnboardingOffer = {
    version: 1,
    dataVersion: 12,
    device: snapshot.device,
    stateRevision: snapshot.stateRevision,
    receiverRevision: snapshot.receiverRevision,
    journal: snapshot.journal,
    provenance: snapshot.provenance,
    empty: emptyOnboardingTarget(snapshot.data, snapshot.journal),
    records: proofs,
  };
  validateOnboardingOffer(offer);
  return offer;
}

export function validateOnboardingOffer(offer: OnboardingOffer) {
  if (!fields(offer, ["version", "dataVersion", "device", "stateRevision", "receiverRevision", "journal", "provenance", "empty", "records"]) ||
      offer.version !== 1 || offer.dataVersion !== 12 || !revision(offer.stateRevision) || !revision(offer.receiverRevision) ||
      !["local", "business-copy"].includes(offer.provenance) || typeof offer.empty !== "boolean" ||
      !Array.isArray(offer.records) || offer.records.length > syncLimits.operations)
    invalid("Nieobsługiwany format lub nieprawidłowy podgląd onboardingu.");
  validateDevice(offer.device);
  let previous = "";
  for (const row of offer.records) {
    if (!fields(row, ["key", "sha256"]) || typeof row.key !== "string" || row.key <= previous ||
        row.key.length > syncLimits.key || typeof row.sha256 !== "string" || !hashPattern.test(row.sha256))
      invalid("Nieprawidłowa lista rekordów onboardingu.");
    validateWireProjection(row.key, null);
    previous = row.key;
  }
  if (offer.journal !== null) {
    validateJournal(offer.journal);
    if (offer.journal.lastRevision !== offer.stateRevision ||
        offer.empty && (offer.journal.log.operations.some(businessOperation) || offer.journal.log.waiting.length))
      invalid("Historia i rewizja podglądu są niespójne.");
    for (const op of [...offer.journal.log.operations, ...offer.journal.log.waiting]) {
      for (const change of op.changes) {
        validateWireProjection(change.key, change.before);
        validateWireProjection(change.key, change.after);
      }
    }
  } else if (offer.receiverRevision !== 0) invalid("Brak historii dla istniejącego odbiorcy.");
}

/** Metadata claims can classify a preview. Only original, exact operations
 * in both logs prove a shared ancestor. Preview never authorizes application. */
export async function previewOnboarding(
  localInput: OnboardingOffer,
  peerInput: OnboardingOffer,
  authenticatedPeer: OnboardingDevice,
  prior?: OnboardingBinding,
): Promise<OnboardingPlan> {
  const local = structuredClone(localInput), peer = structuredClone(peerInput);
  validateOnboardingOffer(local);
  validateOnboardingOffer(peer);
  validateDevice(authenticatedPeer);
  if (prior) {
    validateDevice(prior.device);
    newLog(prior.installation);
  }
  const left = local.journal?.log, right = peer.journal?.log;
  const localByDot = new Map(left?.operations.map(op => [dotId(op), op]));
  const localById = new Map(left?.operations.map(op => [op.id, op]));
  const commonOperations: string[] = [];
  let equivocation = false;
  for (const op of right?.operations ?? []) {
    const priorDot = localByDot.get(dotId(op)), priorId = localById.get(op.id);
    if (priorDot && same(priorDot, op)) {
      if (businessOperation(op)) commonOperations.push(op.id);
    } else if (priorDot || priorId) equivocation = true;
  }
  commonOperations.sort();
  let kind: OnboardingKind, reason: string, source: OnboardingPlan["source"] = null;
  if (!same(peer.device, authenticatedPeer) || local.device.id === peer.device.id ||
      local.device.fingerprint === peer.device.fingerprint || left && right && left.installation === right.installation ||
      equivocation || prior && !same(prior.device, authenticatedPeer)) {
    kind = "incompatible"; reason = "Tożsamość urządzenia, instalacji lub treść operacji jest niezgodna.";
  } else if (local.journal?.mode === "restore-review" || peer.journal?.mode === "restore-review" ||
      prior && prior.installation !== right?.installation) {
    kind = "restore-review"; reason = "Przywrócona baza lub ponowna instalacja wymaga weryfikacji historii.";
  } else if (local.provenance === "business-copy" || peer.provenance === "business-copy") {
    kind = "business-copy"; reason = "Kopia biznesowa nie zawiera pełnej historii. Wymagana weryfikacja przywrócenia.";
  } else if (local.empty || peer.empty) {
    kind = "empty-target"; source = local.empty && !peer.empty ? "peer" : peer.empty && !local.empty ? "local" : null;
    reason = "Pusta baza może otrzymać wyłącznie zweryfikowane operacje źródłowe.";
  } else if (commonOperations.length) {
    kind = "shared-history"; reason = "Dzienniki zawierają dokładnie te same oryginalne operacje. Zgodność ocenia się osobno dla każdego rekordu.";
  } else {
    kind = "independent"; reason = "Brak udowodnionej wspólnej historii. Podobieństwo rekordów nie łączy ich tożsamości.";
  }
  const recordRoots = (operations: readonly Operation[]) => {
    const result = new Map<string, string[]>();
    for (const operation of operations) {
      if (operation.resolution) continue;
      for (const change of operation.changes) {
        if (change.before !== null || change.after === null || isFactoryRecord(change.key, change.after)) continue;
        const roots = result.get(change.key) ?? [];
        roots.push(operation.id);
        result.set(change.key, roots);
      }
    }
    for (const roots of result.values()) roots.sort();
    return result;
  };
  const shared = new Set(commonOperations);
  const leftRecords = new Map(local.records.map(row => [row.key, row.sha256]));
  const rightRecords = new Map(peer.records.map(row => [row.key, row.sha256]));
  const leftRoots = recordRoots(left?.operations ?? []);
  const rightRoots = recordRoots(right?.operations ?? []);
  const keys = [...new Set([...leftRecords.keys(), ...rightRecords.keys(), ...leftRoots.keys(), ...rightRoots.keys()])].sort();
  const records = keys.map((key): OnboardingRecord => {
    const a = leftRecords.get(key), b = rightRecords.get(key);
    const localRoots = leftRoots.get(key) ?? [], peerRoots = rightRoots.get(key) ?? [];
    const present = a && b ? "both" : a ? "local" : b ? "peer" : "history";
    const proven = !equivocation && localRoots.length > 0 && same(localRoots, peerRoots) &&
      localRoots.every(id => shared.has(id));
    const both = Boolean(a || localRoots.length) && Boolean(b || peerRoots.length);
    const recordKind = proven ? "shared" : !both ? "independent" :
      localRoots.length && peerRoots.length ? "identity-conflict" : "unproven";
    return { key, kind: recordKind, present, equalContent: a !== undefined && a === b,
      roots: { local: localRoots, peer: peerRoots } };
  });
  const [localDigest, peerDigest] = await Promise.all([digest(local), digest(peer)]);
  const token = await digest({ local: localDigest, peer: peerDigest, authenticatedPeer, prior: prior ?? null });
  return { kind, reason, token, localRevision: local.stateRevision, receiverRevision: local.receiverRevision,
    peerRevision: peer.stateRevision, commonOperations, records, source };
}
