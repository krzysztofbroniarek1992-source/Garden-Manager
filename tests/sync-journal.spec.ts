import { chromium, expect, test, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const installation = "11111111-1111-4111-8111-111111111111";
async function open(page: Page) {
  await page.goto("/"); await page.locator(".app-shell").waitFor();
}
async function activate(page: Page) {
  return page.evaluate(async id => {
    const path = "/src/data/atomic.ts", module = await import(path);
    const repo = new module.AtomicRepository(localStorage);
    await repo.initialize();
    const journal = await repo.enableSyncJournal(id); await repo.close();
    return { origin: journal.log.installation, count: journal.log.operations.length };
  }, installation);
}
test("GM-011B real IndexedDB activation preserves v12 and exact source records", async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async id => {
    const path = "/src/data/atomic.ts", { AtomicRepository } = await import(path);
    const repo = new AtomicRepository(localStorage), before = await repo.initialize();
    await repo.enableSyncJournal(id);
    const db = await new Promise<IDBDatabase>((ok, no) => {
      const r = indexedDB.open("garden-manager-state"); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
    });
    const read = (key: string) => new Promise<unknown>((ok, no) => {
      const tx = db.transaction("sync"), r = tx.objectStore("sync").get(key);
      tx.oncomplete = () => ok(r.result); tx.onabort = () => no(tx.error);
    });
    const sources = await Promise.all([read("source-before-db-v2"), read("source-v12-before-activation")]);
    const after = await repo.read(); db.close(); await repo.close();
    return { before, after, sources, version: JSON.parse(localStorage.getItem("garden-manager:v1")!).version };
  }, installation);
  expect(result.after).toEqual(result.before);
  expect(result.sources).toEqual([result.before, result.before]);
  expect(result.version).toBe(12);
});
test("GM-011B two real tabs atomically append independent business commands to one journal", async ({ page, context }) => {
  await open(page); const baseline = await activate(page);
  const second = await context.newPage(); await open(second);
  const save = (p: Page, id: string) => p.evaluate(async clientId => {
    const path = "/src/data/atomic.ts", { AtomicRepository } = await import(path);
    const repo = new AtomicRepository(localStorage); await repo.initialize();
    await repo.command((s: { saveClient(v: unknown): void }) => s.saveClient({
      id: clientId, name: "Synthetic " + clientId, phone: "", email: "", notes: "",
    }));
    await repo.close();
  }, id);
  await Promise.all([save(page, "sync-synthetic-a"), save(second, "sync-synthetic-b")]);
  const result = await page.evaluate(async () => {
    const path = "/src/data/atomic.ts", { AtomicRepository } = await import(path);
    const repo = new AtomicRepository(localStorage), state = await repo.initialize(), j = await repo.readSyncJournal();
    await repo.close();
    return { revision: state.revision, journalRevision: j.lastRevision, sequence: j.log.operations.map((o: { sequence: number }) => o.sequence),
      clients: state.data.clients.filter((c: { id: string }) => c.id.startsWith("sync-synthetic-")).map((c: { id: string }) => c.id).sort() };
  });
  expect(result.clients).toEqual(["sync-synthetic-a", "sync-synthetic-b"]);
  expect(result.sequence).toEqual(Array.from({ length: baseline.count + 2 }, (_, i) => i + 1));
  expect(result.journalRevision).toBe(result.revision);
});
test("GM-011B native IndexedDB transaction rolls back the business write on synthetic journal quota", async ({ page }) => {
  await open(page); await activate(page);
  const result = await page.evaluate(async () => {
    const path = "/src/data/atomic.ts", { AtomicRepository } = await import(path);
    const repo = new AtomicRepository(localStorage); await repo.initialize();
    const before = await repo.read(), journal = await repo.readSyncJournal(), mirror = localStorage.getItem("garden-manager:v1");
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (this.name === "sync" && key === "journal-v1") throw new DOMException("Synthetic quota", "QuotaExceededError");
      return put.call(this, value, key);
    };
    let rejected = false;
    try { await repo.command((s: { setRate(v: number): void }) => s.setRate(999)); }
    catch { rejected = true; } finally { IDBObjectStore.prototype.put = put; }
    const after = await repo.read(), afterJournal = await repo.readSyncJournal();
    const result = { rejected, before, after, journal, afterJournal, mirrorSame: mirror === localStorage.getItem("garden-manager:v1") };
    await repo.close(); return result;
  });
  expect(result.rejected).toBe(true); expect(result.after).toEqual(result.before);
  expect(result.afterJournal).toEqual(result.journal); expect(result.mirrorSame).toBe(true);
});
test("GM-011B real restart retains source counter and does not accept a legacy writer", async ({ page }) => {
  await open(page); const baseline = await activate(page);
  await page.evaluate(async () => {
    const path = "/src/data/atomic.ts", { AtomicRepository } = await import(path);
    const repo = new AtomicRepository(localStorage); await repo.initialize();
    await repo.command((s: { setRate(v: number): void }) => s.setRate(140)); await repo.close();
  });
  await page.reload(); await page.locator(".app-shell").waitFor();
  const result = await page.evaluate(async () => {
    const legacy = await new Promise<string>((ok) => {
      const r = indexedDB.open("garden-manager-state", 1);
      r.onerror = () => ok(r.error?.name ?? "unknown");
      r.onsuccess = () => { r.result.close(); ok("unexpected"); };
    });
    const path = "/src/data/atomic.ts", { AtomicRepository } = await import(path);
    const repo = new AtomicRepository(localStorage); const state = await repo.initialize(), j = await repo.readSyncJournal();
    await repo.close(); return { legacy, rate: state.data.settings.hourlyRate, origin: j.log.installation, next: j.log.nextSequence };
  });
  expect(result).toEqual({ legacy: "VersionError", rate: 140, origin: installation, next: baseline.count + 2 });
});
test("GM-011B failed activation preserves the current record and can be retried", async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async id => {
    const path = "/src/data/atomic.ts", { AtomicRepository } = await import(path);
    const repo = new AtomicRepository(localStorage), before = await repo.initialize();
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (this.name === "sync" && key === "journal-v1") throw new DOMException("Synthetic activation quota", "QuotaExceededError");
      return put.call(this, value, key);
    };
    let rejected = false;
    try { await repo.enableSyncJournal(id); } catch { rejected = true; } finally { IDBObjectStore.prototype.put = put; }
    const after = await repo.read(), noJournal = (await repo.readSyncJournal()) === null;
    const retried = await repo.enableSyncJournal(id); await repo.close();
    const recordsPath = "/src/sync/records.ts", { businessRecords } = await import(recordsPath);
    return { rejected, before, after, noJournal, count: retried.log.operations.length, expectedCount: businessRecords(before.data).size };
  }, installation);
  expect(result.rejected).toBe(true); expect(result.after).toEqual(result.before);
  expect(result.noJournal).toBe(true); expect(result.count).toBe(result.expectedCount);
});
test("GM-011B real photo blobs and full ZIP remain separate from journal identity, restore requires review", async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async id => {
    const a = "/src/data/atomic.ts", p = "/src/photos/assets.ts", b = "/src/photos/backup.ts";
    const servicePath = "/src/photos/service.ts", imagePath = "/src/photos/images.ts";
    const { AtomicRepository } = await import(a), { IndexedDbPhotoRepository } = await import(p);
    const { makeFullBackup, readFullBackup } = await import(b);
    const { PhotoService } = await import(servicePath), { BrowserPhotoProcessor } = await import(imagePath);
    const repo = new AtomicRepository(localStorage), state = await repo.initialize(), assets = new IndexedDbPhotoRepository();
    const canvas = document.createElement("canvas"); canvas.width = 1; canvas.height = 1;
    canvas.getContext("2d")!.fillRect(0, 0, 1, 1);
    const image = await new Promise<Blob>(ok => canvas.toBlob(v => ok(v!), "image/jpeg"));
    const hash = async (blob: Blob) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())))
      .map(n => n.toString(16).padStart(2, "0")).join("");
    const service = new PhotoService({
      snapshot: async () => (await repo.read()).data,
      appendPhotos: async (metadata: unknown[]) => { await repo.command((s: { appendPhotos(p: unknown[]): void }) => s.appendPhotos(metadata)); },
    }, assets, new BrowserPhotoProcessor());
    const [photo] = await service.add([{ id: "sync-synthetic-photo", blob: image, name: "synthetic.jpg" }], {
      clientId: state.data.clients[0].id, gardenId: null, zoneId: null, jobId: null,
      category: "before", description: "Synthetic pixel", capturedDate: null,
    });
    const sha = photo.sha256;
    const before = (await repo.read()).data;
    await repo.enableSyncJournal(id);
    const zip = await makeFullBackup(before, assets), restored = await readFullBackup(zip);
    await repo.command((s: { setRate(v: number): void }) => s.setRate(199));
    const expected = JSON.stringify((await repo.read()).data);
    await repo.command((s: { restoreSnapshot(d: unknown, expected: string): void }) => s.restoreSnapshot(restored.data, expected));
    const after = (await repo.read()).data, journal = await repo.readSyncJournal(), asset = await assets.get(photo.assetId);
    await repo.close();
    return { photosSame: JSON.stringify(after.photos) === JSON.stringify(before.photos), imageSame: await hash(asset.image) === sha,
      restoredPhotos: restored.assets.length, businessCopyHasIdentity: JSON.stringify(restored.data).includes(id),
      journalHasPhotoId: JSON.stringify(journal.log).includes("sync-synthetic-photo"),
      mode: journal.mode, restoreCount: journal.restoreCount, version: JSON.parse(localStorage.getItem("garden-manager:v1")!).version };
  }, installation);
  expect(result).toEqual({ photosSame: true, imageSame: true, restoredPhotos: 1, businessCopyHasIdentity: false,
    journalHasPhotoId: false, mode: "restore-review", restoreCount: 1, version: 12 });
});


test("GM-011B onboarding preview distinguishes a blank replica from an independent restored copy", async ({ page }) => {
  await open(page);
  const versions = await page.evaluate(async () => {
    const atomic = "/src/data/atomic.ts", demo = "/src/data/demo.ts";
    const { AtomicRepository } = await import(atomic);
    const { createDemoData } = await import(demo);
    const snapshot = { ...createDemoData(new Date("2026-11-23T12:00:00Z")), clients: [], gardens: [], jobs: [], payments: [] };
    const storage = (label: string) => ({
      getItem: (key: string) => localStorage.getItem(label + ":" + key),
      setItem: (key: string, value: string) => localStorage.setItem(label + ":" + key, value),
    });
    const replica = async (label: string) => {
      const port = storage(label);
      port.setItem("garden-manager:v1", JSON.stringify({ version: 12, data: snapshot }));
      const repo = new AtomicRepository(port, indexedDB, "onboarding-preview-" + label);
      await repo.initialize();
      return repo;
    };
    const [a, b, c] = await Promise.all(["a", "b", "c"].map(replica));
    const aId = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", fingerprint: "a".repeat(64) };
    const bId = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", fingerprint: "b".repeat(64) };
    const cId = { id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", fingerprint: "c".repeat(64) };
    await a.command((store: any) => store.saveClient({ id: "synthetic-onboarding", name: "Synthetic only", phone: "", email: "", notes: "" }, null));
    await a.enableSyncJournal("11111111-1111-4111-8111-111111111111");
    const aOffer = await a.captureSyncOnboarding(aId), bBefore = await b.read();
    const empty = await b.previewSyncOnboarding(bId, aOffer, aId);
    const unchanged = JSON.stringify(await b.read()) === JSON.stringify(bBefore);
    const aState = await a.read(), cState = await c.read();
    await c.command((store: any) => store.restoreSnapshot(aState.data, JSON.stringify(cState.data)));
    await c.close();
    const restored = new AtomicRepository(storage("c"), indexedDB, "onboarding-preview-c");
    const copy = await restored.previewSyncOnboarding(cId, aOffer, aId);
    const peerHasJournal = await b.readSyncJournal();
    await Promise.all([a.close(), b.close(), restored.close()]);
    return { empty: empty.kind, copy: copy.kind, unchanged, peerHasJournal };
  });
  expect(versions).toEqual({ empty: "empty-target", copy: "business-copy", unchanged: true, peerHasJournal: null });
});


test("GM-011B real IndexedDB atomically bootstraps a blank database and returns the original receipt after reopening", async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async () => {
    const atomic = "/src/data/atomic.ts", demo = "/src/data/demo.ts";
    const { AtomicRepository } = await import(atomic);
    const { createDemoData } = await import(demo);
    const data = { ...createDemoData(new Date("2026-11-23T12:00:00Z")), clients: [], gardens: [], jobs: [], payments: [] };
    const storage = (label: string) => ({
      getItem: (key: string) => localStorage.getItem(label + ":" + key),
      setItem: (key: string, value: string) => localStorage.setItem(label + ":" + key, value),
    });
    const replica = async (label: string) => {
      const port = storage(label);
      port.setItem("garden-manager:v1", JSON.stringify({ version: 12, data }));
      const repo = new AtomicRepository(port, indexedDB, "onboarding-apply-" + label);
      await repo.initialize();
      return repo;
    };
    const [a, b, c] = await Promise.all(["a", "b", "c"].map(replica));
    const aId = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", fingerprint: "a".repeat(64) };
    const bId = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", fingerprint: "b".repeat(64) };
    const cId = { id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", fingerprint: "c".repeat(64) };
    const bInstallation = "22222222-2222-4222-8222-222222222222";
    const cInstallation = "33333333-3333-4333-8333-333333333333";
    await a.enableSyncJournal("11111111-1111-4111-8111-111111111111");
    await a.command((store: any) => store.saveClient({ id: "synthetic-boot", name: "Synthetic only", phone: "", email: "", notes: "" }, null));
    const aOffer = await a.captureSyncOnboarding(aId), aBefore = await a.read(), bBefore = await b.read();
    const draft = await b.previewSyncAdmission(bId, aOffer, aId, bInstallation);
    if (draft.application.blocked.length) throw Error(JSON.stringify(draft.application.blocked));
    const request = { id: crypto.randomUUID(), token: draft.token, targetInstallation: bInstallation,
      stateRevision: draft.localRevision, receiverRevision: draft.receiverRevision, intent: "bootstrap-empty" };
    const put = IDBObjectStore.prototype.put;
    let refused = false;
    IDBObjectStore.prototype.put = function (value, key) {
      if (key === "receiver-v1") throw new DOMException("Synthetic quota", "QuotaExceededError");
      return put.call(this, value, key);
    };
    try { await b.commitSyncAdmission(bId, aOffer, aId, request); }
    catch (error) { refused = (error as Error).message === "Synthetic quota"; }
    finally { IDBObjectStore.prototype.put = put; }
    const rollback = JSON.stringify(await b.read()) === JSON.stringify(bBefore) && await b.readSyncJournal() === null;
    const committed = await b.commitSyncAdmission(bId, aOffer, aId, request);
    await b.close();
    const reopened = new AtomicRepository(storage("b"), indexedDB, "onboarding-apply-b");
    const retried = await reopened.commitSyncAdmission(bId, aOffer, aId, request);
    const bOffer = await reopened.captureSyncOnboarding(bId);
    const next = await c.previewSyncAdmission(cId, bOffer, bId, cInstallation);
    if (next.application.blocked.length) throw Error(JSON.stringify(next.application.blocked));
    const relayed = await c.commitSyncAdmission(cId, bOffer, bId, {
      ...request, id: crypto.randomUUID(), token: next.token, targetInstallation: cInstallation,
      stateRevision: next.localRevision, receiverRevision: next.receiverRevision,
    });
    const converged = JSON.stringify((await c.read()).data) === JSON.stringify(aBefore.data);
    const sourcePreserved = JSON.stringify(await a.read()) === JSON.stringify(aBefore);
    await Promise.all([a.close(), reopened.close(), c.close()]);
    return { refused, rollback, converged, sourcePreserved, replay: JSON.stringify(committed) === JSON.stringify(retried),
      datasetPreserved: committed.evidence.datasetId === relayed.evidence.datasetId };
  });
  expect(result).toEqual({ refused: true, rollback: true, converged: true, sourcePreserved: true, replay: true,
    datasetPreserved: true });
});


test("GM-011B real IndexedDB keeps CSV account evidence separate from transaction identity", async ({ page }) => {
  await open(page);
  const observed = await page.evaluate(async () => {
    const atomic = "/src/data/atomic.ts", demo = "/src/data/demo.ts", model = "/src/expenses/model.ts";
    const { AtomicRepository } = await import(atomic);
    const { createDemoData } = await import(demo);
    const { defaultOptions, reviewRows, rulesKey } = await import(model);
    const prefix = "onboarding-browser-bank:", key = "garden-manager:v1";
    const storage = {
      getItem: (name: string) => localStorage.getItem(prefix + name),
      setItem: (name: string, value: string) => localStorage.setItem(prefix + name, value),
    };
    storage.setItem(key, JSON.stringify({ version: 12, data: createDemoData(new Date("2026-11-23T12:00:00Z")) }));
    const repo = new AtomicRepository(storage, indexedDB, "onboarding-browser-bank");
    await repo.initialize();
    await repo.enableSyncJournal("11111111-1111-4111-8111-111111111111");
    for (const id of ["csv-a", "csv-b"]) {
      const options = defaultOptions();
      options.mapping = { ...options.mapping, date: 0, amount: 1, counterparty: 2, description: 3, transactionId: 4 };
      await repo.command((store: any) => store.saveExpenseProfile({ id, name: "Synthetic only",
        options, headers: ["date", "amount", "party", "description", "bankId"], revision: 1,
        archived: false, createdAt: 0, updatedAt: 0 }, null));
    }
    const add = async (target: any, profileId: string, sequence: string, bankId: string) => {
      const { data } = await target.read();
      const profile = data.expenseProfiles.find((item: any) => item.id === profileId);
      const statementKey = sequence.repeat(64), fileHash = sequence.repeat(64);
      const rows = reviewRows(data, profileId, statementKey, [{ line: 2, error: "",
        row: { line: 2, date: "2026-11-23", signedCents: -12345, counterparty: "Synthetic only",
          description: "Synthetic equal amount", transactionId: bankId, occurrence: 1 } }]);
      return target.command((store: any) => store.importExpenses({ id: "import-" + sequence, profile, rulesKey: rulesKey(data),
        statementKey, fileHash, filename: "synthetic.csv", requestKey: "f".repeat(64),
        rows: rows.map((row: any) => ({ ...row, selected: true, status: "approved" })) }));
    };
    await add(repo, "csv-a", "a", "bank-1");
    const plan = await repo.previewCsvAccountIdentity(["csv-b", "csv-a"]);
    const request = { ...plan, id: crypto.randomUUID(), relation: "same-stable-bank-ids" };
    const accepted = await repo.confirmCsvAccountIdentity(request);
    await repo.close();
    const restarted = new AtomicRepository(storage, indexedDB, "onboarding-browser-bank");
    const repeated = await restarted.confirmCsvAccountIdentity(request);
    await add(restarted, "csv-b", "b", "bank-2");
    let refusal = "";
    try { await add(restarted, "csv-b", "c", "bank-1"); }
    catch (error) { refusal = (error as Error).message; }
    const { data } = await restarted.read(), journal = await restarted.readSyncJournal();
    await restarted.close();
    return { refusal, count: data.expenses.length, sum: data.expenses.reduce((total: number, item: any) => total + item.amountCents, 0),
      ids: data.expenses.map((item: any) => item.origin.transactionId).sort(),
      sameEvidence: JSON.stringify(accepted) === JSON.stringify(repeated),
      evidenceCount: journal.log.operations.filter((op: any) => op.id === request.id).length,
      contentVersion: JSON.parse(storage.getItem(key)!).version };
  });
  expect(observed).toEqual({ refusal: expect.stringContaining("CSV_DUPLICATE_IDENTITY"), count: 2, sum: 24690,
    ids: ["bank-1", "bank-2"], sameEvidence: true, evidenceCount: 1, contentVersion: 12 });
});


test("GM-011B Chromium restart retains evidence and the exact onboarding checkpoint", async ({ baseURL }) => {
  const profile = await mkdtemp(join(tmpdir(), "gm-onboard-"));
  let context = await chromium.launchPersistentContext(profile, { baseURL });
  try {
    let page = await context.newPage();
    await open(page);
    const prepared = await page.evaluate(async () => {
      const atomic = "/src/data/atomic.ts", demo = "/src/data/demo.ts";
      const { AtomicRepository } = await import(atomic);
      const { createDemoData } = await import(demo);
      const baseline = { ...createDemoData(new Date("2026-11-23T12:00:00Z")), clients: [], gardens: [], jobs: [], payments: [] };
      const port = (key: string) => ({
        getItem: (name: string) => localStorage.getItem(key + name),
        setItem: (name: string, value: string) => localStorage.setItem(key + name, value),
      });
      const storage = port("process-onboard-");
      storage.setItem("garden-manager:v1", JSON.stringify({ version: 12, data: baseline }));
      const a = new AtomicRepository(storage, indexedDB, "process-onboard-a");
      const b = new AtomicRepository(storage, indexedDB, "process-onboard-b");
      await a.initialize();
      const checkpoint = await b.initialize();
      const aDevice = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", fingerprint: "a".repeat(64) };
      const bDevice = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", fingerprint: "b".repeat(64) };
      const installation = "22222222-2222-4222-8222-222222222222";
      await a.enableSyncJournal("11111111-1111-4111-8111-111111111111");
      await a.command((store: any) => store.saveClient({ id: "process-client", name: "Synthetic only", phone: "", email: "", notes: "" }, null));
      const source = await a.captureSyncOnboarding(aDevice);
      const plan = await b.previewSyncAdmission(bDevice, source, aDevice, installation);
      if (plan.application.blocked.length) throw Error(JSON.stringify(plan.application.blocked));
      const request = { id: crypto.randomUUID(), token: plan.token, targetInstallation: installation,
        stateRevision: plan.localRevision, receiverRevision: plan.receiverRevision, intent: "bootstrap-empty" };
      const receipt = await b.commitSyncAdmission(bDevice, source, aDevice, request);
      await Promise.all([a.close(), b.close()]);
      return { checkpoint, aDevice, bDevice, source, request, receipt };
    });
    await context.close();
    context = await chromium.launchPersistentContext(profile, { baseURL });
    page = await context.newPage();
    await open(page);
    const result = await page.evaluate(async ({ aDevice, bDevice, source, request }) => {
      const atomic = "/src/data/atomic.ts", { AtomicRepository } = await import(atomic);
      const storage = {
        getItem: (name: string) => localStorage.getItem("process-onboard-" + name),
        setItem: (name: string, value: string) => localStorage.setItem("process-onboard-" + name, value),
      };
      const repository = new AtomicRepository(storage, indexedDB, "process-onboard-b");
      const receipt = await repository.commitSyncAdmission(bDevice, source, aDevice, request);
      const db = await new Promise<IDBDatabase>((ok, fail) => {
        const request = indexedDB.open("process-onboard-b");
        request.onsuccess = () => ok(request.result);
        request.onerror = () => fail(request.error);
      });
      const checkpoint = await new Promise<unknown>((ok, fail) => {
        const tx = db.transaction("sync", "readonly"), row = tx.objectStore("sync").get("before-onboarding/" + request.id);
        tx.oncomplete = () => ok(row.result);
        tx.onabort = () => fail(tx.error);
      });
      const state = await repository.read();
      db.close();
      await repository.close();
      return { receipt, checkpoint, count: state.data.clients.length, revision: state.revision };
    }, prepared);
    expect(result.receipt).toEqual(prepared.receipt);
    expect(result.checkpoint).toEqual({ state: prepared.checkpoint, journal: null, receiver: null });
    expect(result.count).toBe(1);
    expect(result.revision).toBe(prepared.receipt.stateRevision);
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test("GM-011B full v12 company through three independent Chromium databases and process restarts", async ({baseURL}) => {
  test.setTimeout(90000);
  const profile = await mkdtemp(join(tmpdir(), "gm-company-"));
  let context = await chromium.launchPersistentContext(profile, {baseURL});
  async function launch() {
    const page = await context.newPage();
    await open(page);
    await page.evaluate(async () => {
      const atomic = "/src/data/atomic.ts", assets = "/src/photos/assets.ts", demo = "/src/data/demo.ts";
      const {AtomicRepository} = await import(atomic);
      const {IndexedDbPhotoRepository} = await import(assets);
      const {createDemoData} = await import(demo);
      const nodes: any[] = [];
      for (const i of [1,2,3]) {
        const name = "company-" + i;
        const port = {
          getItem: (key:string) => localStorage.getItem(name + key),
          setItem: (key:string,value:string) => localStorage.setItem(name + key,value),
        };
        if (port.getItem("garden-manager:v1") === null) {
          const fixture = "/tests/onboarding-fixture.ts";
          const data = i === 1 ? await (await import(fixture)).onboardingData() :
            { ...createDemoData(), clients:[], gardens:[], jobs:[], payments:[] };
          port.setItem("garden-manager:v1",JSON.stringify({version:12,data}));
        }
        const repo = new AtomicRepository(port,indexedDB,name);
        await repo.initialize();
        nodes.push({repo, assets:new IndexedDbPhotoRepository(undefined,name+"-assets"),
          id: "11111111-1111-4111-8111-11111111111"+i,
          device: {id:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa"+i, fingerprint:String(i).repeat(64)}});
      }
      (window as any).__company = nodes;
    });
    return page;
  }
  try {
    let page = await launch();
    const first = await page.evaluate(async () => {
      const [a,b] = (window as any).__company;
      const sp="/src/photos/service.ts", ip="/src/photos/images.ts";
      const {PhotoService}=await import(sp), {BrowserPhotoProcessor}=await import(ip);
      const canvas=document.createElement("canvas"); canvas.width=2; canvas.height=2;
      const blob=await new Promise<Blob>(ok=>canvas.toBlob(b=>ok(b!),"image/jpeg"));
      const service=new PhotoService({snapshot:async()=>(await a.repo.read()).data,
        appendPhotos:async (p:any[])=>a.repo.command((s:any)=>s.appendPhotos(p))},a.assets,new BrowserPhotoProcessor());
      const [photo]=await service.add([{id:"company-pixel",blob,name:"synthetic.jpg"}],
        {clientId:"client-1",gardenId:"garden-1",zoneId:null,jobId:"job-1",category:"before",description:"Synthetic",capturedDate:null});
      await a.repo.command((s:any)=>s.startTimer("job-2"));
      await a.repo.enableSyncJournal(a.id);
      await a.repo.prepareSyncReports();
      const offer=await a.repo.captureSyncOnboarding(a.device);
      const plan=await b.repo.previewSyncAdmission(b.device,offer,a.device,b.id);
      if(plan.application.blocked.length) throw Error(JSON.stringify(plan.application.blocked));
      return {offer,photo,before:await a.repo.read(),request:{id:crypto.randomUUID(),token:plan.token,
        targetInstallation:b.id,stateRevision:plan.localRevision,receiverRevision:plan.receiverRevision,intent:"bootstrap-empty"}};
    });
    expect(first.before.data.timer.jobId).toBe("job-2");
    expect(JSON.stringify(first.offer)).not.toContain(first.photo.assetId);
    await context.close();
    context = await chromium.launchPersistentContext(profile,{baseURL});
    page = await launch();
    const middle = await page.evaluate(async ({offer,request})=>{
      const [a,b] = (window as any).__company;
      const initial=await b.repo.read();
      const commit=()=>b.repo.commitSyncAdmission(b.device,offer,a.device,request);
      const failures:string[]=[];
      for (const mode of ["quota","abort"]) {
        const put=IDBObjectStore.prototype.put;
        let injected=false;
        IDBObjectStore.prototype.put=function(value:any,key?:IDBValidKey) {
          if (key==="receiver-v1" && this.transaction.db.name==="company-2") {
            injected=true;
            if(mode==="quota") throw new DOMException("Synthetic quota","QuotaExceededError");
            this.transaction.abort();
          }
          return put.call(this,value,key);
        };
        try { await commit(); }
        catch { if(injected) failures.push(mode); }
        finally { IDBObjectStore.prototype.put=put; }
        if(JSON.stringify(initial)!==JSON.stringify(await b.repo.read()) || await b.repo.readSyncJournal() || await b.repo.readSyncReceiver())
          throw Error("Partial write on "+mode);
      }
      return {failures,receipt:await commit()};
    }, first);
    expect(middle.failures).toEqual(["quota","abort"]);
    await context.close();
    context = await chromium.launchPersistentContext(profile,{baseURL});
    page = await launch();
    const last = await page.evaluate(async ({offer,request,photo})=>{
      const [a,b,c]=(window as any).__company;
      const receipt=await b.repo.commitSyncAdmission(b.device,offer,a.device,request);
      const relay=await b.repo.captureSyncOnboarding(b.device);
      const plan=await c.repo.previewSyncAdmission(c.device,relay,b.device,c.id);
      if(plan.application.blocked.length) throw Error(JSON.stringify(plan.application.blocked));
      await c.repo.commitSyncAdmission(c.device,relay,b.device,{id:crypto.randomUUID(),token:plan.token,
        targetInstallation:c.id,stateRevision:plan.localRevision,receiverRevision:plan.receiverRevision,intent:"bootstrap-empty"});
      const third=await c.repo.captureSyncOnboarding(c.device), ip="/src/photos/images.ts";
      const asset=await a.assets.get(photo.assetId);
      const remote=[];
      for(const node of [b,c]) {
        const {data}=await node.repo.read();
        remote.push([data.timer,data.photos.length,(await node.assets.list()).length]);
      }
      return {receipt,relay,third,source:await a.repo.read(),sha:await (await import(ip)).sha256(asset.image),remote};
    }, first);
    expect(last.receipt).toEqual(middle.receipt);
    expect(last.source).toEqual(first.before);
    expect(last.sha).toBe(first.photo.sha256);
    expect(last.remote).toEqual([[null,0,0],[null,0,0]]);
    expect(last.relay.records).toEqual(first.offer.records);
    expect(last.third.records).toEqual(first.offer.records);
    expect(last.third.journal.log.operations.slice(0,-1)).toEqual(last.relay.journal.log.operations);
    expect(last.relay.journal.log.operations.slice(0,-1)).toEqual(first.offer.journal.log.operations);
  } finally {
    await context.close();
    await rm(profile,{recursive:true,force:true});
  }
});

test("GM-011B real IndexedDB admits two full batches only as one complete history", async ({ page }) => {
  test.setTimeout(120000);
  await open(page);
  const result = await page.evaluate(async () => {
    const atomic = "/src/data/atomic.ts", demo = "/src/data/demo.ts", bootstrap = "/src/sync/bootstrap.ts";
    const days = "/src/availability/model.ts", causal = "/src/sync/causal.ts";
    const { AtomicRepository } = await import(atomic);
    const { createDemoData } = await import(demo);
    const { bootstrapGroups } = await import(bootstrap);
    const { defaultAvailability } = await import(days);
    const { same } = await import(causal);
    const blank = { ...createDemoData(), clients: [], gardens: [], jobs: [], payments: [] };
    const count = 4000 - bootstrapGroups(blank).length;
    const source = { ...blank, availability: Array.from({ length: count }, (_, day) => ({
      ...defaultAvailability(), kind: "unavailable", revision: 1, updatedAt: day,
      date: new Date(Date.UTC(2020, 0, day + 1)).toISOString().slice(0, 10),
    })) };
    async function database(name: string, initial: unknown) {
      const storage = {
        getItem: (key: string) => localStorage.getItem(name + key),
        setItem: (key: string, value: string) => localStorage.setItem(name + key, value),
      };
      if (!storage.getItem("garden-manager:v1")) storage.setItem("garden-manager:v1", JSON.stringify({ version: 12, data: initial }));
      const repo = new AtomicRepository(storage, indexedDB, name);
      await repo.initialize();
      return repo;
    }
    const a = await database("long-a", source), b = await database("long-b", blank);
    const peer = { id: crypto.randomUUID(), fingerprint: "a".repeat(64) };
    const local = { id: crypto.randomUUID(), fingerprint: "b".repeat(64) };
    await a.enableSyncJournal(crypto.randomUUID());
    const offer = await a.captureSyncOnboarding(peer);
    const installation = crypto.randomUUID();
    const p = await b.previewSyncAdmission(local, offer, peer, installation);
    if (p.application.blocked.length) throw Error(JSON.stringify(p.application.blocked));
    const request = { id: crypto.randomUUID(), targetInstallation: installation, token: p.token,
      stateRevision: p.localRevision, receiverRevision: p.receiverRevision, intent: p.intent };
    const untouched = (await b.readSyncJournal()) === null && (await b.readSyncReceiver()) === null;
    const receipt = await b.commitSyncAdmission(local, offer, peer, request);
    await b.close();
    const restarted = await database("long-b", blank);
    const repeated = await restarted.commitSyncAdmission(local, offer, peer, request);
    const target = await restarted.captureSyncOnboarding(local);
    const commits = (await restarted.readSyncReceiver()).commits.length;
    const evidence = "/src/sync/onboarding-evidence.ts";
    const { admissionEvidence } = await import(evidence);
    const shortened = structuredClone(target.journal.log.operations.at(-1));
    shortened.changes[0].after.sources.pop(); // Still within the v2 size interval.
    let rejected = false;
    try { admissionEvidence(target.journal.log, shortened); }
    catch (error) { rejected = String(error).includes("dowód onboardingu"); }
    await restarted.close();
    await a.close();
    return { untouched, commits, rejected, version: receipt.evidence.version, applied: receipt.applied.length,
      original: same(target.journal.log.operations.slice(0, -1), offer.journal.log.operations),
      replay: same(receipt, repeated), complete: same(target.records, offer.records) };
  });
  expect(result).toEqual({ untouched: true, commits: 1, rejected: true, version: 2, applied: 4000,
    original: true, replay: true, complete: true });
});
