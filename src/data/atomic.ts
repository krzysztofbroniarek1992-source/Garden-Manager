import { csvAccountEvidence, csvAccountKey, previewCsvAccount, validateCsvAccountDecision, type AccountDecision, type AccountEvidence } from "../sync/csv-account";
import { commitAdmission, emptyAdmissionJournal, prepareAdmission, replayAdmission, type AdmissionSnapshot } from "../sync/onboarding-apply";
import { validateAdmissionRequest, type AdmissionRequest } from "../sync/onboarding-evidence";
import { BUSINESS_RESTORE_MARKER, makeOnboardingOffer, previewOnboarding, type OnboardingBinding, type OnboardingDevice, type OnboardingOffer, type OnboardingProvenance } from "../sync/onboarding";
import type { GroupDecisionRequest } from "../sync/group-decision";
import { decideGroupConflict, previewGroupConflict, previewGroupRecovery } from "../sync/receiver";
import type { FinancialDecisionRequest } from "../sync/resolution-model";
import { prepareReportSeals, checkReportOperations, documentRegistry, sealKey } from "../sync/report-documents";
import { sha256 } from "../sync/packets";
import { appendLocal, canonical, dotId, same } from "../sync/causal";
import { REPORT_NUMBER_KEY, REPORT_NUMBER_SOURCE, beginNumberState, checkReportWrites, legacyReservation, reserveNumber, validateNumberState, type ReportNumberState, type ReportWrite } from "../sync/report-number-state";
import type { ReportIdentity } from "../reports/numbering";
import { parseReportNumber } from "../reports/numbering";
import { validateReportOptions } from "../reports/validation";
import { registerReportCollisions } from "../sync/report-registry";
import { RECEIVER_KEY, RECEIVE_SOURCE, RECEIVE_LAST_SOURCE, type ReceiverState, type ConflictDecision } from "../sync/receiver-model";
import { initialReceiver, validateReceiver, receiveDurably, planReceived, commitReceived, decideConflict, decideFinancialConflict, type ReceiverContext } from "../sync/receiver";
import { SyncError } from "../sync/model";
import { JOURNAL_STORE, JOURNAL_DATABASE_VERSION, JOURNAL_KEY, JOURNAL_SOURCE, DATABASE_SOURCE, activateJournal, validateJournal, captureInTransaction, type JournalState } from "../sync/journal";
import { withShopping } from "../shopping/model";
import { withExpenses } from "../expenses/model";
import { pendingWrite } from "./pending";
import type { Data } from "../domain";
import {
  LocalRepository,
  STORAGE_KEY,
  STORAGE_VERSION,
  validateData,
  type StoragePort,
} from "./repository";
import { GardenStore } from "./store";

export const STATE_DATABASE = "garden-manager-state";
export const STATE_STORE = "state";
interface State {
  formatVersion?: number;
  revision: number;
  data: Data;
}
export type StorePort = {
  [K in keyof GardenStore]: GardenStore[K] extends (...args: infer A) => infer R
    ? (...args: A) => R | Promise<Awaited<R>>
    : GardenStore[K];
};
export type AsyncStore = {
  [K in keyof GardenStore]: GardenStore[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : GardenStore[K];
};
const unavailable = () =>
  new Error(
    "Bezpieczny zapis IndexedDB jest niedostępny. Zapis zablokowano; dotychczasowe dane pozostają zachowane. Zamknij inne wersje aplikacji i spróbuj ponownie.",
  );

/** One authoritative snapshot. Every application command runs synchronously inside
 * a single IndexedDB readwrite transaction, including report allocation/history
 * validation and import CAS. localStorage is an expendable compatibility mirror. */
export class AtomicRepository {
  private connection?: Promise<IDBDatabase>;
  warning = "";
  constructor(
    private storage: StoragePort,
    private factory?: IDBFactory,
    private name = STATE_DATABASE,
  ) {}
  private open() {
    return (this.connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try {
        request = (this.factory ?? globalThis.indexedDB).open(this.name);
      } catch {
        reject(unavailable());
        return;
      }
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STATE_STORE)) request.result.createObjectStore(STATE_STORE);
      };
      request.onblocked = () => reject(unavailable());
      request.onerror = () => {
        this.connection = undefined;
        reject(unavailable());
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STATE_STORE) || db.version > JOURNAL_DATABASE_VERSION ||
          (db.version === JOURNAL_DATABASE_VERSION && !db.objectStoreNames.contains(JOURNAL_STORE))) {
          db.close(); reject(unavailable()); return;
        }
        db.onversionchange = () => {
          db.close();
          this.connection = undefined;
        };
        resolve(db);
      };
    }));
  }
  private async transaction<T>(
    mode: IDBTransactionMode,
    action: (state: State, store: IDBObjectStore, abort: (error: unknown) => void, journal?: IDBObjectStore) => { state: State; value: T },
    initialize = false,
  ) {
    const db = await this.open();
    return new Promise<{ state: State; value: T }>((resolve, reject) => {
      const hasJournal = db.objectStoreNames.contains(JOURNAL_STORE);
      const tx = db.transaction(hasJournal ? [STATE_STORE, JOURNAL_STORE] : STATE_STORE, mode, { durability: "strict" });
      const store = tx.objectStore(STATE_STORE);
      let result: { state: State; value: T }, failure: unknown;
      const compatibilityBackups = new Map<string, string>();
      const get = store.get("current");
      get.onsuccess = () => {
        try {
          let state = get.result as State | undefined;
          if (!state) {
            if (!initialize) throw unavailable();
            let original: string | null;
            try {
              original = this.storage.getItem(STORAGE_KEY);
            } catch {
              throw new Error(
                "Przeglądarka blokuje odczyt danych lokalnych. Zezwól na pamięć witryny, aby korzystać z aplikacji.",
              );
            }
            state = {
              formatVersion: STORAGE_VERSION,
              revision: 0,
              // Migration must not mutate the mirror before IndexedDB commits.
              data: new LocalRepository({
                getItem: (key) => (key === STORAGE_KEY ? original : null),
                setItem: (key, value) => {
                  if (key !== STORAGE_KEY) compatibilityBackups.set(key, value);
                },
              }).load(),
            };
            // Preserve the exact pre-cutover bytes in the same transaction.
            store.put(original, "migration-source");
            store.put(state, "current");
          }
          if (!Number.isSafeInteger(state.revision) || state.revision < 0)
            throw new Error(
              "Nieprawidłowy stan bezpiecznej pamięci. Oryginalne dane pozostają zachowane.",
            );
          if (
            state.formatVersion !== undefined &&
            state.formatVersion !== STORAGE_VERSION &&
            state.formatVersion !== 9 &&
            state.formatVersion !== 10 &&
            state.formatVersion !== 11
          )
            throw new Error(
              "Nieobsługiwana wersja bezpiecznej pamięci. Zachowano oryginalny zapis.",
            );
          if (state.formatVersion !== STORAGE_VERSION) {
            if (!initialize) throw unavailable();
            const original = state;
            const key =
              state.formatVersion === 11
                ? "format-v11-source"
                : state.formatVersion === 10
                ? "format-v10-source"
                : "format-v9-source";
            state = { ...state, data: withShopping(state.formatVersion === 11 ? state.data : withExpenses(state.data)) };
            validateData(state.data);
            const backup = store.get(key);
            backup.onsuccess = () => {
              if (backup.result === undefined) store.put(original, key);
            };
            state = { ...state, formatVersion: STORAGE_VERSION };
            store.put(state, "current");
          }
          validateData(state.data);
          result = action(state, store, error => { failure = error; tx.abort(); },
            hasJournal ? tx.objectStore(JOURNAL_STORE) : undefined);
        } catch (e) {
          failure = e;
          tx.abort();
        }
      };
      tx.oncomplete = () => {
        // Best-effort legacy backup keys only after the authoritative commit.
        // migration-source remains readable in IndexedDB even if this mirror is full.
        for (const [key, value] of compatibilityBackups)
          try {
            if (this.storage.getItem(key) === null)
              this.storage.setItem(key, value);
          } catch {
            /* source is already durably backed up */
          }
        resolve(result);
      };
      tx.onabort = () => reject(failure ?? unavailable());
      tx.onerror = () => {
        /* onabort reports failure; no localStorage fallback */
      };
    });
  }
  async initialize() {
    await this.transaction(
      "readwrite",
      (s) => ({
        state: s,
        value: undefined,
      }),
      true,
    );
    await this.project();
    return this.read();
  }
  async read() {
    return (
      await this.transaction("readonly", (s) => ({
        state: s,
        value: undefined,
      }))
    ).state;
  }
  async command<T>(execute: (store: GardenStore) => T, clock = Date.now) {
    const at = clock();
    return pendingWrite(async () => {
      const result = await this.transaction(
        "readwrite",
        (state, objectStore, abort, journal) => {
          let data = state.data;
          const reportWrites:ReportWrite[]=[];
          const store = new GardenStore(
            {
              load: () => data,
              save: (next) => {
                data = next;
              },
            },
            () => at,
            (d,jobId,report,expected)=>{
              if(d.jobs.find(j=>j.id===jobId)?.reports?.some(r=>r.id===report.id))return undefined;
              reportWrites.push({jobId,report:structuredClone(report),expected});
              if(parseReportNumber(report.number)?.namespace)
                return {number:report.number,version:(d.jobs.find(j=>j.id===jobId)?.reports?.at(-1)?.version??0)+1};
              return undefined;
            },
          );
          let restored = false;
          const restore = store.restoreSnapshot;
          store.restoreSnapshot = (...args) => { restored = true; return restore(...args); };
          const value = execute(store);
          if (value instanceof Promise)
            throw new Error("Komenda transakcji musi być synchroniczna.");
          // Restoring an older backup must never make a previously issued
          // document number available again, regardless of the calling port.
          data = {
            ...data,
            reportSequence: Math.max(
              state.data.reportSequence,
              data.reportSequence,
            ),
          };
          validateData(data);
          const next = {
            formatVersion: STORAGE_VERSION,
            revision: state.revision + 1,
            data,
          };
          objectStore.put(next, "current");
          if (restored) objectStore.put(true, BUSINESS_RESTORE_MARKER);
          captureInTransaction(journal, state.data, data, state.revision, next.revision, restored, abort);
          this.checkReportWritesInTransaction(journal,data,reportWrites,abort);
          return { state: next, value };
        },
      );
      await this.project();
      return result;
    });
  }
  private checkReportWritesInTransaction(sync:IDBObjectStore|undefined,data:Data,writes:ReportWrite[],abort:(error:unknown)=>void) {
    if(!writes.length)return;
    if(!sync){checkReportWrites(data,undefined,undefined,undefined,writes);return;}
    const journal=sync.get(JOURNAL_KEY);
    journal.onsuccess=()=>{
      const numbering=sync.get(REPORT_NUMBER_KEY),receiver=sync.get(RECEIVER_KEY);
      receiver.onsuccess=()=>{
        try {
          if(journal.result!==undefined){validateJournal(journal.result);if(receiver.result!==undefined)validateReceiver(receiver.result,journal.result);}
          if(numbering.result!==undefined&&journal.result===undefined)throw unavailable();
          checkReportWrites(data,journal.result,numbering.result,receiver.result,writes);
          if(numbering.result!==undefined)sync.put(numbering.result,REPORT_NUMBER_KEY);
        }catch(error){abort(error);}
      };
    };
  }
  /** Reserve before PDF generation. Source CAS, namespace/high-water, pending
   * record and the original claim are committed together, never a mirror read. */
  async reserveReportIdentity(jobId:string,reportId:string,at:number,expected:string,fingerprint:string):Promise<ReportIdentity> {
    if(typeof jobId!=="string"||!jobId.trim()||jobId.length>2048||typeof reportId!=="string"||
      !/^[A-Za-z0-9_-]{1,100}$/.test(reportId)||typeof expected!=="string"||expected.length>1024**2||
      typeof fingerprint!=="string"||!/^[a-f0-9]{64}$/.test(fingerprint)||
      !Number.isSafeInteger(at)||at<0||at>8.64e15)throw new SyncError("INVALID","Nieprawidłowa rezerwacja numeru.");
    try{validateReportOptions(JSON.parse(expected).options);}catch{throw new SyncError("INVALID","Nieprawidłowe źródło rezerwacji.");}
    return pendingWrite(async()=>{
      const result=await this.transaction<ReportIdentity|undefined>("readwrite",(state,_store,abort,sync)=>{
        const out:{state:State;value:ReportIdentity|undefined}={state,value:undefined};
        if(!sync){out.value=legacyReservation(state.data,jobId,expected,at);return out;}
        const readJournal=sync.get(JOURNAL_KEY);
        readJournal.onsuccess=()=>{
          const readNumbering=sync.get(REPORT_NUMBER_KEY),readReceiver=sync.get(RECEIVER_KEY);
          readReceiver.onsuccess=()=>{
            try {
              if(readJournal.result===undefined) {
                if(readNumbering.result!==undefined)throw unavailable();
                out.value=legacyReservation(state.data,jobId,expected,at);return;
              }
              validateJournal(readJournal.result);
              let journal=readJournal.result as JournalState,numbering=readNumbering.result as ReportNumberState|undefined;
              if(journal.lastRevision!==state.revision)throw new SyncError("PRECONDITION","Wykryto zapis pomijający dziennik.");
              const receiver=readReceiver.result===undefined?initialReceiver(journal):readReceiver.result as ReceiverState;
              validateReceiver(receiver,journal);
              if(!numbering) {
                const created=beginNumberState(journal);
                sync.put({state,journal},REPORT_NUMBER_SOURCE);
                journal=created.journal;numbering=created.numbering;
              }
              out.value=reserveNumber(state.data,journal,numbering,receiver,jobId,reportId,at,expected,fingerprint);
              receiver.reportConflicts=registerReportCollisions(journal.log,receiver.reportConflicts??[],receiver.identityAlerts??[]);
              receiver.plan=null;receiver.revision++;
              validateJournal(journal);validateNumberState(numbering,journal);validateReceiver(receiver,journal);
              sync.put(journal,JOURNAL_KEY);sync.put(receiver,RECEIVER_KEY);sync.put(numbering,REPORT_NUMBER_KEY);
            }catch(error){abort(error);}
          };
        };
        return out;
      });
      return result.value!;
    });
  }
  private async project() {
    try {
      // A separate serialized transaction after commit always projects the latest
      // snapshot, even when completion callbacks arrive in a different tab order.
      await this.transaction("readwrite", (s) => {
        this.storage.setItem(
          STORAGE_KEY,
          JSON.stringify({ version: STORAGE_VERSION, data: s.data }),
        );
        return { state: s, value: undefined };
      });
      this.warning = "";
    } catch {
      this.warning =
        "Dane zapisano w IndexedDB. Nie udało się odświeżyć kopii localStorage; wykonaj eksport JSON lub ZIP.";
    }
  }
  /** DB v2 protects every journal writer from apps that open v1 explicitly. */
  private async ensureSyncDatabase() {
    const old = await this.open();
    if (old.version < JOURNAL_DATABASE_VERSION) {
      await this.close();
      this.connection = new Promise<IDBDatabase>((resolve, reject) => {
        let settled = false;
        const request = (this.factory ?? globalThis.indexedDB).open(this.name, JOURNAL_DATABASE_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result, tx = request.transaction!;
          if (!db.objectStoreNames.contains(JOURNAL_STORE)) db.createObjectStore(JOURNAL_STORE);
          const source = tx.objectStore(STATE_STORE).get("current");
          source.onsuccess = () => {
            if (source.result !== undefined) tx.objectStore(JOURNAL_STORE).put(source.result, DATABASE_SOURCE);
          };
        };
        request.onblocked = () => { settled = true; this.connection = undefined; reject(unavailable()); };
        request.onerror = () => { this.connection = undefined; reject(unavailable()); };
        request.onsuccess = () => {
          const db = request.result;
          if (settled) { db.close(); return; }
          db.onversionchange = () => { db.close(); this.connection = undefined; };
          resolve(db);
        };
      });
      try { await this.connection; } catch (error) { this.connection = undefined; throw error; }
    }
  }
  /** Explicit journal activation, independent of pairing and onboarding. */
  async enableSyncJournal(installation: string = crypto.randomUUID()): Promise<JournalState> {
    return pendingWrite(async () => {
      await this.initialize();
      await this.ensureSyncDatabase();
      await this.transaction("readwrite", (state, _store, abort, sync) => {
        if (!sync) throw unavailable();
        const request = sync.get(JOURNAL_KEY);
        request.onsuccess = () => {
          try {
            if (request.result !== undefined) { validateJournal(request.result); return; }
            const journal = activateJournal(state.data, state.revision, installation);
            sync.put(state, JOURNAL_SOURCE);
            sync.put(journal, JOURNAL_KEY);
          } catch (error) { abort(error); }
        };
        return { state, value: undefined };
      });
      const journal = await this.readSyncJournal();
      if (!journal) throw unavailable();
      return journal;
    });
  }
  async readSyncJournal(): Promise<JournalState | null> {
    const db = await this.open();
    if (!db.objectStoreNames.contains(JOURNAL_STORE)) return null;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(JOURNAL_STORE, "readonly"), request = tx.objectStore(JOURNAL_STORE).get(JOURNAL_KEY);
      let result: JournalState | null = null, failure: unknown;
      request.onsuccess = () => {
        try {
          if (request.result !== undefined) { validateJournal(request.result); result = request.result; }
        } catch (error) { failure = error; tx.abort(); }
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure ?? unavailable());
      tx.onerror = () => {};
    });
  }
  /** One read transaction pins Data, journal, receiver and observed restores.
   * Digests are computed after the read completes and are bound to its revisions. */
  private async readOnboardingState(provenance: OnboardingProvenance): Promise<Omit<AdmissionSnapshot, "device">> {
    const snapshot = await this.transaction("readonly", (state, stateStore, abort, sync) => {
      const value: Omit<AdmissionSnapshot, "device"> = { data: state.data, stateRevision: state.revision, receiverRevision: 0,
        journal: null, receiver: null, provenance };
      const restore = stateStore.get(BUSINESS_RESTORE_MARKER);
      restore.onsuccess = () => {
        if (restore.result === true) value.provenance = "business-copy";
      };
      if (sync) {
        const journal = sync.get(JOURNAL_KEY), receiver = sync.get(RECEIVER_KEY);
        receiver.onsuccess = () => {
          try {
            if (journal.result !== undefined) {
              validateJournal(journal.result);
              value.journal = journal.result;
            }
            if (receiver.result !== undefined) {
              validateReceiver(receiver.result, journal.result);
              value.receiver = receiver.result;
              value.receiverRevision = receiver.result.revision;
            }
          } catch (error) { abort(error); }
        };
      }
      return { state, value };
    });
    return snapshot.value;
  }

  private async onboardingSnapshot(device: OnboardingDevice, provenance: OnboardingProvenance): Promise<AdmissionSnapshot> {
    const identity = structuredClone(device);
    return { ...await this.readOnboardingState(provenance), device: identity };
  }

  async previewCsvAccountIdentity(profileIds: readonly [string, string]) {
    const ids = structuredClone(profileIds), snapshot = await this.readOnboardingState("local");
    if (!snapshot.journal || snapshot.journal.mode !== "active" || snapshot.provenance === "business-copy")
      throw new SyncError("PRECONDITION", "Wymagany jest aktywny dziennik bez restore-review.");
    return previewCsvAccount(snapshot.journal.log, ids, snapshot.stateRevision, snapshot.receiverRevision);
  }

  async confirmCsvAccountIdentity(decision: AccountDecision) {
    const request = structuredClone(decision), snapshot = await this.readOnboardingState("local");
    validateCsvAccountDecision(request);
    if (!snapshot.journal || snapshot.journal.mode !== "active" || snapshot.provenance === "business-copy")
      throw new SyncError("PRECONDITION", "Wymagany jest aktywny dziennik bez restore-review.");
    return this.syncTransition(c => {
      const old = c.journal.log.operations.find(operation => operation.id === request.id);
      if (old) {
        const proof = csvAccountEvidence(c.journal.log, old);
        const { version: _version, ...prior } = proof;
        if (old.origin !== c.journal.log.installation || !same(prior, request))
          throw new SyncError("EQUIVOCATION", "UUID wskazuje inną decyzję o rachunku.");
        return proof;
      }
      const plan = previewCsvAccount(c.journal.log, [request.profiles[0].profileId, request.profiles[1].profileId],
        c.revision, c.receiver.revision);
      if (c.journal.mode !== "active" || plan.token !== request.token ||
          plan.stateRevision !== request.stateRevision || plan.receiverRevision !== request.receiverRevision ||
          !same(plan.profiles, request.profiles))
        throw new SyncError("PRECONDITION", "Profile lub ich historia zmieniły się od podglądu.");
      const e: AccountEvidence = { version: 1, ...request };
      const written = appendLocal(c.journal.log,
        [{ key: csvAccountKey(request.id), before: null, after: e as unknown as import("../sync/model").Json }],
        { id: request.id });
      if (!written.operation) throw new SyncError("INVALID", "Nie powstał dowód CSV.");
      csvAccountEvidence(c.journal.log, written.operation);
      c.journal.log = written.log;
      c.journal.appliedLocal.push(dotId(written.operation));
      c.revision++;
      c.journal.lastRevision = c.revision;
      c.receiver.revision++;
      c.receiver.plan = null;
      return e;
    }, { checkpoint: request.id });
  }

  async captureSyncOnboarding(device: OnboardingDevice, provenance: OnboardingProvenance = "local") {
    return makeOnboardingOffer(await this.onboardingSnapshot(device, provenance));
  }

  async previewSyncOnboarding(device: OnboardingDevice, peer: OnboardingOffer,
    authenticatedPeer: OnboardingDevice, prior?: OnboardingBinding, provenance: OnboardingProvenance = "local") {
    const remote = structuredClone(peer), identity = structuredClone(authenticatedPeer), binding = structuredClone(prior);
    return previewOnboarding(await this.captureSyncOnboarding(device, provenance), remote, identity, binding);
  }

  async previewSyncAdmission(device: OnboardingDevice, peer: OnboardingOffer, authenticatedPeer: OnboardingDevice,
    targetInstallation: string, previous?: OnboardingBinding, provenance: OnboardingProvenance = "local") {
    const local = structuredClone(device), source = structuredClone(peer), identity = structuredClone(authenticatedPeer);
    const saved = structuredClone(previous);
    const snapshot = await this.onboardingSnapshot(local, provenance);
    return (await prepareAdmission(snapshot, source, identity, targetInstallation, saved)).preview;
  }

  /** Requires explicit confirmation of the reviewed plan. No network API calls this. */
  async commitSyncAdmission(device: OnboardingDevice, peer: OnboardingOffer, authenticatedPeer: OnboardingDevice,
    decision: AdmissionRequest, previous?: OnboardingBinding, provenance: OnboardingProvenance = "local") {
    const local = structuredClone(device), source = structuredClone(peer), identity = structuredClone(authenticatedPeer);
    const request = structuredClone(decision), saved = structuredClone(previous);
    validateAdmissionRequest(request);
    const snapshot = await this.onboardingSnapshot(local, provenance);
    const peerDigest = await sha256(new TextEncoder().encode(canonical(source)));
    const durable = replayAdmission(snapshot.receiver, request, local, identity, peerDigest);
    if (durable) return durable;
    const prepared = await prepareAdmission(snapshot, source, identity, request.targetInstallation, saved);
    if (prepared.preview.token !== request.token || prepared.preview.intent !== request.intent ||
        prepared.preview.application.blocked.length)
      throw new SyncError("PRECONDITION", "Wybierz aktualny, kompletny i bezpieczny plan onboardingu.");
    return pendingWrite(async () => {
      await this.ensureSyncDatabase();
      return this.syncTransition(c => {
        const repeated = replayAdmission(c.receiver, request, local, identity, peerDigest);
        if (repeated) return repeated;
        const expected = snapshot.journal ?? emptyAdmissionJournal(request.targetInstallation, snapshot.stateRevision);
        if (!same(c.journal, expected) || !same(c.receiver, snapshot.receiver ?? initialReceiver(expected)))
          throw new SyncError("PRECONDITION", "Historia zmieniła się od podglądu onboardingu.");
        return commitAdmission(c, prepared, request, local, identity);
      }, {
        checkpoint: request.id,
        ...(!snapshot.journal && request.intent === "bootstrap-empty" ? { installation: request.targetInstallation } : {}),
      });
    });
  }

  /** Internal controlled receiver API, deliberately absent from IPC and LAN.
   * Every returned result has crossed IDB oncomplete, never just request.success. */
  private async syncTransition<T>(transform: (context: ReceiverContext) => T,
    admission?: { installation?: string; checkpoint: string }): Promise<T> {
    return pendingWrite(async () => {
      let changed = false;
      const result = await this.transaction<T | undefined>("readwrite", (state, stateStore, abort, sync) => {
        if (!sync) throw new SyncError("PRECONDITION", "Najpierw jawnie aktywuj dziennik synchronizacji.");
        const result: { state: State; value: T | undefined } = { state, value: undefined };
        const readJournal = sync.get(JOURNAL_KEY);
        readJournal.onsuccess = () => {
          try {
            const originalJournal = readJournal.result as JournalState | undefined;
            if (originalJournal === undefined && !admission?.installation)
              throw new SyncError("PRECONDITION", "Dziennik nie został aktywowany.");
            const journal = originalJournal ?? emptyAdmissionJournal(admission!.installation!, state.revision);
            validateJournal(journal);
            const readReceiver = sync.get(RECEIVER_KEY);
            readReceiver.onsuccess = () => {
              try {
                const receiver = readReceiver.result === undefined ? initialReceiver(journal) : readReceiver.result as ReceiverState;
                validateReceiver(receiver,journal);
                const checkpoint = admission ? structuredClone({
                  state, journal: originalJournal ?? null, receiver: readReceiver.result ?? null,
                }) : null;
                const context: ReceiverContext = { data: state.data, revision: state.revision, journal, receiver };
                if (journal.lastRevision !== state.revision) throw new SyncError("PRECONDITION", "Wykryto zapis pomijający dziennik.");
                const value = transform(context);
                if (value instanceof Promise) throw new SyncError("INVALID", "Przejście odbioru musi być synchroniczne.");
                validateData(context.data); validateJournal(context.journal); validateReceiver(context.receiver,context.journal);
                changed = context.revision !== state.revision;
                if (changed && context.revision !== state.revision + 1 ||
                  !changed && JSON.stringify(context.data) !== JSON.stringify(state.data))
                  throw new SyncError("INVALID", "Nieprawidłowa granica atomowego zapisu.");
                if (changed) {
                  const next = { ...state, formatVersion: STORAGE_VERSION, revision: context.revision, data: context.data };
                  const first = sync.get(RECEIVE_SOURCE);
                  first.onsuccess = () => { if (first.result === undefined) sync.put(state,RECEIVE_SOURCE); };
                  sync.put(state,RECEIVE_LAST_SOURCE);
                  if (admission && checkpoint) {
                    sync.put(checkpoint, "before-onboarding/" + admission.checkpoint);
                    if (originalJournal === undefined) sync.put(state, JOURNAL_SOURCE);
                  }
                  stateStore.put(next,"current");
                  result.state=next;
                }
                sync.put(context.journal,JOURNAL_KEY);
                sync.put(context.receiver,RECEIVER_KEY);
                result.value=value;
              } catch(error) { abort(error); }
            };
          } catch(error) { abort(error); }
        };
        return result;
      });
      if (changed) {
        await this.project();
        if (this.name === STATE_DATABASE && typeof BroadcastChannel !== "undefined") {
          const channel = new BroadcastChannel("garden-manager-state");
          channel.postMessage(result.state.revision); channel.close();
        }
      }
      return result.value as T;
    });
  }
  async receiveSyncOperations(operations: readonly unknown[]) {
    const copy = structuredClone(operations);
    return this.syncTransition(c => receiveDurably(c,copy));
  }
  /** Explicit source evidence preflight for the future "Check changes" flow.
   * WebCrypto runs before IDB; CAS binds results to the exact immutable log and
   * canonical state. No asynchronous work keeps an IDB transaction alive. */
  async prepareSyncReports() {
    const state=await this.read(),journal=await this.readSyncJournal();
    if(!journal||journal.mode!=="active"||journal.lastRevision!==state.revision)
      throw new SyncError("PRECONDITION","Najpierw uzgodnij aktywną historię; restore-review blokuje dowody raportów.");
    const token=canonical(journal.log),seals=await prepareReportSeals(state.data,journal.log);
    if(!seals.length)return {created:0};
    return this.syncTransition(c=>{
      if(c.revision!==state.revision||canonical(c.journal.log)!==token)
        throw new SyncError("PRECONDITION","Źródło raportów zmieniło się. Ponów przygotowanie dowodów.");
      for(const seal of seals) {
        const result=appendLocal(c.journal.log,[{key:sealKey(seal.identity.id),before:null,after:seal as unknown as import("../sync/model").Json}]);
        c.journal.log=result.log;c.journal.appliedLocal.push(dotId(result.operation!));
      }
      c.revision++;c.journal.lastRevision=c.revision;c.receiver.revision++;c.receiver.plan=null;
      c.receiver.reportAvailability=documentRegistry(c.journal.log,c.receiver.reportChecks??[]);
      return {created:seals.length};
    });
  }
  async planSyncOperations() {
    const journal=await this.readSyncJournal();
    if(!journal)throw new SyncError("PRECONDITION","Dziennik nie został aktywowany.");
    const token=canonical(journal.log),checks=await checkReportOperations(journal.log.operations);
    return this.syncTransition(c=>{
      if(canonical(c.journal.log)!==token)throw new SyncError("PRECONDITION","Odebrano nowe zmiany podczas SHA256. Sprawdź plan ponownie.");
      c.receiver.reportChecks=checks;
      c.receiver.reportAvailability=documentRegistry(c.journal.log,checks);
      return planReceived(c);
    });
  }
  async applySyncPlan(planId: string) {
    if (typeof planId !== "string" || planId.length > 100) throw new SyncError("INVALID","Nieprawidłowy identyfikator planu.");
    return this.syncTransition(c => commitReceived(c,planId));
  }
  async resolveSyncConflict(decision: ConflictDecision) {
    const copy = structuredClone(decision);
    return this.syncTransition(c => decideConflict(c,copy));
  }
  async previewSyncGroupConflict(seed: string) {
    return this.syncTransition(c => previewGroupConflict(c, seed));
  }
  async previewSyncGroupRecovery(operationId: string) {
    return this.syncTransition(c => previewGroupRecovery(c, operationId));
  }
  async resolveSyncGroupConflict(request: GroupDecisionRequest) {
    const copy = structuredClone(request);
    return this.syncTransition(c => decideGroupConflict(c, copy));
  }
  /** Explicit local API; absent from IPC/LAN. No generic financial JSON writes. */
  async resolveFinancialSyncConflict(decision: FinancialDecisionRequest) {
    const copy=structuredClone(decision);
    return this.syncTransition(c=>decideFinancialConflict(c,copy));
  }
  async readSyncReceiver(): Promise<ReceiverState | null> {
    const db = await this.open();
    if (!db.objectStoreNames.contains(JOURNAL_STORE)) return null;
    return new Promise((resolve,reject) => {
      const tx=db.transaction(JOURNAL_STORE,"readonly"), sync=tx.objectStore(JOURNAL_STORE);
      const journal=sync.get(JOURNAL_KEY), receiver=sync.get(RECEIVER_KEY);
      let result:ReceiverState|null=null, failure:unknown;
      receiver.onsuccess=()=>{
        try {
          if(receiver.result!==undefined) {
            validateReceiver(receiver.result,journal.result);
            result=receiver.result;
          }
        } catch(e) {failure=e;tx.abort();}
      };
      tx.oncomplete=()=>resolve(result);
      tx.onabort=()=>reject(failure??unavailable()); tx.onerror=()=>{};
    });
  }
  async close() {
    try {
      (await this.connection)?.close();
    } catch {
      /* failed open */
    }
    this.connection = undefined;
  }
}

export function atomicStore(
  repository: AtomicRepository,
  initial: State,
  changed: (data: Data) => void,
  warning: (text: string) => void,
): AsyncStore & { dispose(): void } {
  let revision = initial.revision;
  const update = (s: State) => {
    if (s.revision >= revision) {
      revision = s.revision;
      target.data = s.data;
      changed(s.data);
    }
    warning(repository.warning);
  };
  const channel =
    typeof BroadcastChannel !== "undefined"
      ? new BroadcastChannel("garden-manager-state")
      : null;
  const target = {
    data: initial.data,
    dispose() {
      channel?.close();
    },
    async snapshot() {
      const s = await repository.read();
      update(s);
      return s.data;
    },
    async refresh() {
      await target.snapshot();
    },
  };
  channel?.addEventListener("message", () => {
    void target.refresh().catch(() => {});
  });
  void target.refresh().catch(() => {});
  const names = new Set(
    Object.keys(
      new GardenStore({ load: () => initial.data, save: () => {} }),
    ).filter(
      (k) =>
        !["data", "snapshot", "refresh", "repository", "clock"].includes(k),
    ),
  );
  return new Proxy(target, {
    get(object, key: string) {
      if(key==="reserveReportIdentity")return (...args:Parameters<GardenStore["reserveReportIdentity"]>)=>repository.reserveReportIdentity(...args);
      if (!names.has(key)) return object[key as keyof typeof target];
      return async (...args: unknown[]) => {
        const result = await repository.command((store) =>
          (store[key as keyof GardenStore] as (...args: unknown[]) => unknown)(
            ...args,
          ),
        );
        update(result.state);
        channel?.postMessage(result.state.revision);
        return result.value;
      };
    },
  }) as AsyncStore & { dispose(): void };
}
