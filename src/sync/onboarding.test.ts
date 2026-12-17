import { describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { defaultAvailability } from "../availability/model";
import { appendLocal, dotId, newLog } from "./causal";
import { bootstrapGroups } from "./bootstrap";
import { bootstrapOperationLimit, validateAdmissionEvidence, type AdmissionEvidence } from "./onboarding-evidence";
import { syncLimits } from "./model";
import { AtomicRepository } from "../data/atomic";
import { createDemoData } from "../data/demo";
import { STORAGE_KEY } from "../data/repository";
import { onboardingData, onboardingRows, statementKey } from "../../tests/onboarding-fixture";
import { reviewRows, rulesKey } from "../expenses/model";
import { planningNavigationData } from "../../tests/planning-navigation-fixture";
import { previewOnboarding } from "./onboarding";
import type { AdmissionRequest } from "./onboarding-evidence";

const installations = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
];
const devices = [
  { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", fingerprint: "a".repeat(64) },
  { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", fingerprint: "b".repeat(64) },
  { id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", fingerprint: "c".repeat(64) },
];
const blank = () => ({
  ...createDemoData(new Date("2026-11-23T12:00:00Z")), clients: [], gardens: [], jobs: [], payments: [],
});
const owner = (id: string) => ({ id, name: "Synthetic " + id, phone: "", email: "", notes: "" });

async function replica(i: number, initial: import("../domain").Data = blank()) {
  const values = new Map([[STORAGE_KEY, JSON.stringify({ version: 12, data: initial })]]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  const factory = new IDBFactory(), name = "onboarding-" + i;
  const open = async () => {
    const repo = new AtomicRepository(storage, factory, name);
    await repo.initialize();
    return repo;
  };
  return { repo: await open(), open, device: devices[i], id: installations[i] };
}

describe("GM-011B 6A onboarding preview", () => {
  it("distinguishes empty, identical independent, and genuinely shared records in three databases", async () => {
    const [a, b, c] = await Promise.all([replica(0), replica(1), replica(2)]);
    const client = owner("synthetic-client");
    await a.repo.command(store => store.saveClient(client, null));
    await a.repo.enableSyncJournal(a.id);
    const first = await a.repo.captureSyncOnboarding(a.device);
    const before = await b.repo.read();
    const empty = await b.repo.previewSyncOnboarding(b.device, first, a.device);
    expect(empty).toMatchObject({ kind: "empty-target", source: "peer" });
    expect(empty.records).toContainEqual(expect.objectContaining({ key: "clients/" + client.id, kind: "independent", present: "peer" }));
    expect(await b.repo.read()).toEqual(before);
    expect(await b.repo.readSyncJournal()).toBeNull();

    await c.repo.command(store => store.saveClient(client, null));
    await c.repo.enableSyncJournal(c.id);
    const independent = await c.repo.previewSyncOnboarding(c.device, first, a.device);
    expect(independent).toMatchObject({ kind: "independent", commonOperations: [] });
    expect(independent.records).toContainEqual(expect.objectContaining({ key: "clients/" + client.id,
      kind: "identity-conflict", equalContent: true }));
    await b.repo.command(store => store.saveClient(owner("other"), null));
    await b.repo.enableSyncJournal(b.id);
    await b.repo.receiveSyncOperations(first.journal!.log.operations);
    const plan = await b.repo.planSyncOperations();
    expect(plan.plan).not.toBeNull();
    await b.repo.applySyncPlan(plan.plan!.id);
    const shared = await b.repo.previewSyncOnboarding(b.device, first, a.device);
    expect(shared.kind).toBe("shared-history");
    expect(shared.records).toContainEqual(expect.objectContaining({ key: "clients/" + client.id, kind: "shared" }));
    expect(shared.records).toContainEqual(expect.objectContaining({ key: "clients/other", kind: "independent" }));
    expect(shared.commonOperations).toEqual(first.journal!.log.operations.filter(op =>
      op.changes.some(change => change.key === "clients/" + client.id)).map(op => op.id));
    expect((await a.repo.captureSyncOnboarding(a.device))).toEqual(first);
  });

  it("quarantines an observed business restore before journal activation, across a restart", async () => {
    const [a, b] = await Promise.all([replica(0), replica(1)]);
    await a.repo.command(store => store.saveClient(owner("copied"), null));
    await a.repo.enableSyncJournal(a.id);
    const source = await a.repo.captureSyncOnboarding(a.device);
    const state = await b.repo.read(), replacement = (await a.repo.read()).data;
    await b.repo.command(store => store.restoreSnapshot(replacement, JSON.stringify(state.data)));
    await b.repo.close();
    const reopened = await b.open();
    const offer = await reopened.captureSyncOnboarding(b.device);
    expect(offer.provenance).toBe("business-copy");
    expect((await reopened.previewSyncOnboarding(b.device, source, a.device)).kind).toBe("business-copy");
    expect((await reopened.read()).data).toEqual(replacement);
    const contradictory = await reopened.previewSyncOnboarding(b.device, source, a.device, { device: a.device, installation: b.id });
    expect(contradictory.kind).toBe("restore-review");
    expect(await reopened.readSyncJournal()).toBeNull();
  });

  it("separates authentication, invalid formats, reused IDs and stale metadata", async () => {
    const [a, b, c] = await Promise.all([replica(0), replica(1), replica(2)]);
    const client = owner("modified");
    await a.repo.command(store => store.saveClient(client, null));
    await a.repo.enableSyncJournal(a.id);
    const first = await a.repo.captureSyncOnboarding(a.device);
    const before = await b.repo.previewSyncOnboarding(b.device, first, a.device);
    expect((await b.repo.previewSyncOnboarding(b.device, first, c.device)).kind).toBe("incompatible");
    await expect(b.repo.previewSyncOnboarding(b.device, { ...first, dataVersion: 11 as 12 }, a.device)).rejects.toThrow("format");
    await b.repo.command(store => store.saveClient(owner("local"), null));
    const after = await b.repo.previewSyncOnboarding(b.device, first, a.device);
    expect(after.token).not.toBe(before.token);
    expect(after.localRevision).toBe(before.localRevision + 1);
    const modified = structuredClone(first);
    const operation = modified.journal!.log.operations.find(op => op.changes.some(change => change.key === "clients/modified"))!;
    (operation.changes[0].after as typeof client).notes = "Synthetic changed audit";
    modified.device = c.device;
    modified.journal!.log.installation = c.id;
    modified.journal!.log.nextSequence = 1;
    modified.journal!.appliedLocal = [];
    expect((await previewOnboarding(first, modified, c.device)).kind).toBe("incompatible");
  });

  it("does not regard a tombstone or a demo dataset as empty", async () => {
    const a = await replica(0);
    expect((await a.repo.captureSyncOnboarding(a.device)).empty).toBe(true);
    await a.repo.enableSyncJournal(a.id);
    const client = owner("removed");
    await a.repo.command(store => store.saveClient(client, null));
    await a.repo.command(store => store.deleteClient(client.id));
    const removed = await a.repo.captureSyncOnboarding(a.device);
    expect(removed.empty).toBe(false);
    expect(removed.records.some(row => row.key === "clients/removed")).toBe(false);
  });
});

describe("GM-011B 6B atomic verified onboarding", () => {
  it("applies the full reviewed empty bootstrap, keeps source operations and relays evidence A-B-C", async () => {
    const [a, b, c] = await Promise.all([replica(0), replica(1), replica(2)]);
    const client = owner("bootstrap-client");
    await a.repo.enableSyncJournal(a.id);
    await a.repo.command(store => store.saveClient(client, null));
    await a.repo.command(store => store.saveGarden({
      id: "bootstrap-garden", clientId: client.id, name: "Synthetic only", address: "", notes: "", area: 100, zones: [],
    }, null));
    await a.repo.command(store => store.saveJob({
      id: "bootstrap-visit", gardenId: "bootstrap-garden", title: "Synthetic only", date: "2026-11-23", time: "09:00",
      status: "planned", billing: "hourly", rate: 100, fixedPrice: 0, seconds: 0, materials: [],
      notes: "", activities: [], settlement: null,
    }));
    await a.repo.command(store => store.startTimer("bootstrap-visit"), () => 1000);
    await a.repo.command(store => store.stopTimer(), () => 6000);
    await a.repo.command(store => store.completeJob("bootstrap-visit"), () => 7000);
    await a.repo.command(store => store.approveSettlement("bootstrap-visit", 25000, "manual"), () => 8000);
    await a.repo.command(store => store.savePayment({
      id: "bootstrap-payment", jobId: "bootstrap-visit", amountCents: 5000,
      method: "cash", receivedDate: "2026-11-23", note: "Synthetic only",
    }, null));
    await a.repo.command(store => store.setRate(160));
    const aState = await a.repo.read(), aOffer = await a.repo.captureSyncOnboarding(a.device);
    const plan = await b.repo.previewSyncAdmission(b.device, aOffer, a.device, b.id);
    expect(plan).toMatchObject({ kind: "empty-target", intent: "bootstrap-empty", application: { blocked: [] } });
    expect(plan.application.applied).toHaveLength(aOffer.journal!.log.operations.length);
    const request: AdmissionRequest = {
      id: crypto.randomUUID(), token: plan.token, targetInstallation: b.id,
      stateRevision: plan.localRevision, receiverRevision: plan.receiverRevision, intent: "bootstrap-empty",
    };
    const before = await b.repo.read();
    for (const kind of ["QuotaExceededError", "AbortError"]) {
      const put = IDBObjectStore.prototype.put;
      const failure = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value, key) {
        if (key === "receiver-v1") throw new DOMException("Synthetic onboarding rollback", kind);
        return put.call(this, value, key);
      });
      try {
        await expect(b.repo.commitSyncAdmission(b.device, aOffer, a.device, request)).rejects.toThrow("Synthetic onboarding rollback");
      } finally { failure.mockRestore(); }
      expect(await b.repo.read()).toEqual(before);
      expect(await b.repo.readSyncJournal()).toBeNull();
      expect(await b.repo.readSyncReceiver()).toBeNull();
    }
    const result = await b.repo.commitSyncAdmission(b.device, aOffer, a.device, request);
    expect(result.applied).toEqual(plan.application.applied);
    expect((await b.repo.read()).data).toEqual(aState.data);
    expect(await a.repo.read()).toEqual(aState);
    const bJournal = (await b.repo.readSyncJournal())!;
    expect(bJournal.log.operations.filter(op => op.origin === a.id)).toEqual(aOffer.journal!.log.operations);
    const proof = bJournal.log.operations.at(-1)!;
    expect(proof).toMatchObject({ id: request.id, origin: b.id });
    await b.repo.close();
    const restarted = await b.open();
    expect(await restarted.commitSyncAdmission(b.device, aOffer, a.device, request)).toEqual(result);
    await expect(restarted.commitSyncAdmission(b.device, aOffer, a.device, {
      ...request, token: "1".repeat(64),
    })).rejects.toThrow("UUID");

    const bOffer = await restarted.captureSyncOnboarding(b.device);
    const cPlan = await c.repo.previewSyncAdmission(c.device, bOffer, b.device, c.id);
    expect(cPlan.application.blocked).toEqual([]);
    const cResult = await c.repo.commitSyncAdmission(c.device, bOffer, b.device, {
      ...request, id: crypto.randomUUID(), token: cPlan.token, targetInstallation: c.id,
      stateRevision: cPlan.localRevision, receiverRevision: cPlan.receiverRevision,
    });
    expect(cResult.evidence.datasetId).toBe(result.evidence.datasetId);
    expect((await c.repo.read()).data).toEqual(aState.data);
    expect((await c.repo.readSyncJournal())!.log.operations.find(op => op.id === proof.id)).toEqual(proof);

    const shared = await a.repo.previewSyncAdmission(a.device, bOffer, b.device, a.id);
    expect(shared.kind).toBe("shared-history");
    expect(shared.application.blocked).toEqual([]);
    await a.repo.commitSyncAdmission(a.device, bOffer, b.device, {
      id: crypto.randomUUID(), token: shared.token, targetInstallation: a.id,
      stateRevision: shared.localRevision, receiverRevision: shared.receiverRevision, intent: "join-shared",
    });
    const updated = { ...client, notes: "Synthetic subsequent edit" };
    await restarted.command(store => store.saveClient(updated, client));
    const operations = (await restarted.readSyncJournal())!.log.operations;
    for (const target of [a, c]) {
      await target.repo.receiveSyncOperations(operations);
      const next = await target.repo.planSyncOperations();
      expect(next.plan).not.toBeNull();
      await target.repo.applySyncPlan(next.plan!.id);
      expect((await target.repo.read()).data.clients).toEqual([updated]);
    }
  }, 30000);

  it("refuses a stale plan and a plan whose source projection cannot be fully reproduced", async () => {
    const [a, b, c] = await Promise.all([replica(0), replica(1), replica(2)]);
    await a.repo.enableSyncJournal(a.id);
    await a.repo.command(store => store.saveClient(owner("fresh-source"), null));
    const offer = await a.repo.captureSyncOnboarding(a.device);
    const p = await b.repo.previewSyncAdmission(b.device, offer, a.device, b.id);
    await b.repo.command(store => store.saveClient(owner("local-during-preview"), null));
    await expect(b.repo.commitSyncAdmission(b.device, offer, a.device, {
      id: crypto.randomUUID(), token: p.token, targetInstallation: b.id, stateRevision: p.localRevision,
      receiverRevision: p.receiverRevision, intent: "bootstrap-empty",
    })).rejects.toThrow("plan onboardingu");
    expect(await b.repo.readSyncJournal()).toBeNull();
    expect((await b.repo.read()).data.clients).toEqual([owner("local-during-preview")]);

    const altered = structuredClone(offer);
    altered.records.find(record => record.key === "clients/fresh-source")!.sha256 = "f".repeat(64);
    const blocked = await c.repo.previewSyncAdmission(c.device, altered, a.device, c.id);
    expect(blocked.application.blocked).toContainEqual(expect.objectContaining({
      reason: expect.stringContaining("całej przenośnej projekcji"),
    }));
    expect((await c.repo.read()).data.clients).toEqual([]);
    expect(await c.repo.readSyncJournal()).toBeNull();
  });
});


describe("GM-011B 6C independent databases", () => {
  it("admits distinct clients and visits without changing either original identity or audit", async () => {
    const [a, b] = await Promise.all([replica(0), replica(1)]);
    for (const [label, target] of [["a", a], ["b", b]] as const) {
      await target.repo.enableSyncJournal(target.id);
      const client = { ...owner("customer-" + label), name: "Synthetic same name" };
      const garden = { id: "garden-" + label, clientId: client.id, name: "Synthetic garden", address: "", notes: "", area: 100, zones: [] };
      await target.repo.command(store => store.saveClient(client, null));
      await target.repo.command(store => store.saveGarden(garden, null));
      await target.repo.command(store => store.saveJob({
        id: "job-" + label, gardenId: garden.id, title: "Synthetic visit", date: "2026-11-23", time: "09:00",
        status: "planned", billing: "fixed", rate: 100, fixedPrice: 200, seconds: 0,
        materials: [], notes: "", activities: [], settlement: null,
      }));
    }
    const aBefore = await a.repo.read(), bBefore = await b.repo.read();
    const source = await a.repo.captureSyncOnboarding(a.device);
    const plan = await b.repo.previewSyncAdmission(b.device, source, a.device, b.id);
    expect(plan).toMatchObject({ kind: "independent", intent: "keep-independent", application: { blocked: [] } });
    await b.repo.commitSyncAdmission(b.device, source, a.device, {
      id: crypto.randomUUID(), token: plan.token, targetInstallation: b.id, stateRevision: plan.localRevision,
      receiverRevision: plan.receiverRevision, intent: "keep-independent",
    });
    const data = (await b.repo.read()).data;
    expect(data.clients).toEqual(expect.arrayContaining([...aBefore.data.clients, ...bBefore.data.clients]));
    expect(data.clients).toHaveLength(2);
    expect(data.gardens).toEqual(expect.arrayContaining([...aBefore.data.gardens, ...bBefore.data.gardens]));
    expect(data.jobs).toEqual(expect.arrayContaining([...aBefore.data.jobs, ...bBefore.data.jobs]));
    expect(await a.repo.read()).toEqual(aBefore);
    const c = await replica(2);
    const peer = await b.repo.captureSyncOnboarding(b.device);
    const third = await c.repo.previewSyncAdmission(c.device, peer, b.device, c.id);
    expect(third.application.blocked).toEqual([]);
    await c.repo.commitSyncAdmission(c.device, peer, b.device, {
      id: crypto.randomUUID(), token: third.token, targetInstallation: c.id, stateRevision: third.localRevision,
      receiverRevision: third.receiverRevision, intent: "bootstrap-empty",
    });
    expect((await c.repo.captureSyncOnboarding(c.device)).records).toEqual(peer.records);
  }, 30000);

  it("blocks same-ID roots with identical content and a tombstone against an independent live record", async () => {
    const [a, b] = await Promise.all([replica(0), replica(1)]);
    const client = owner("independent-id");
    for (const target of [a, b]) {
      await target.repo.enableSyncJournal(target.id);
      await target.repo.command(store => store.saveClient(client, null));
    }
    for (const deleted of [false, true]) {
      if (deleted) await b.repo.command(store => store.deleteClient(client.id));
      const original = await b.repo.read(), journal = await b.repo.readSyncJournal();
      const offer = await a.repo.captureSyncOnboarding(a.device);
      const draft = await b.repo.previewSyncAdmission(b.device, offer, a.device, b.id);
      expect(draft.application.blocked[0].reason).toContain("IDENTITY_REVIEW");
      await expect(b.repo.commitSyncAdmission(b.device, offer, a.device, {
        id: crypto.randomUUID(), token: draft.token, targetInstallation: b.id, stateRevision: draft.localRevision,
        receiverRevision: draft.receiverRevision, intent: "keep-independent",
      })).rejects.toThrow("bezpieczny plan");
      expect(await b.repo.read()).toEqual(original);
      expect(await b.repo.readSyncJournal()).toEqual(journal);
    }
  });
});

describe("GM-011B complete empty-target graph", () => {
  it("replays the split activation roots with a linked occurrence, custom presets and original watermark", async () => {
    const data = planningNavigationData();
    data.expenseCategories[1].name = "Synthetic preset";
    data.expenseRules[0].enabled = false;
    data.workTemplates.push({ ...data.workTemplates[0], id: "synthetic-template", name: "Synthetic only" });
    data.taskSchedules[0].checklistTemplateId = "synthetic-template";
    data.reportSequence = 23;
    const a = await replica(0, data), b = await replica(1);
    await a.repo.enableSyncJournal(a.id);
    const offer = await a.repo.captureSyncOnboarding(a.device);
    const ops = offer.journal!.log.operations;
    expect(ops.findIndex(o => o.changes[0].key.startsWith("taskOccurrences/")))
      .toBeLessThan(ops.findIndex(o => o.changes[0].key.startsWith("taskSchedules/")));
    const preview = await b.repo.previewSyncAdmission(b.device, offer, a.device, b.id);
    expect(preview.application.blocked).toEqual([]);
    await b.repo.commitSyncAdmission(b.device, offer, a.device, {
      id: crypto.randomUUID(), token: preview.token, targetInstallation: b.id,
      stateRevision: preview.localRevision, receiverRevision: preview.receiverRevision, intent: "bootstrap-empty",
    });
    expect((await b.repo.captureSyncOnboarding(b.device)).records).toEqual(offer.records);
    expect((await b.repo.readSyncJournal())!.log.operations.slice(0, ops.length)).toEqual(ops);
  });

  it("refuses a missing inverse parent, a foreign field and a partial projection without opening the journal", async () => {
    const a = await replica(0, planningNavigationData()), b = await replica(1);
    await a.repo.enableSyncJournal(a.id);
    const original = await a.repo.captureSyncOnboarding(a.device);
    const before = await b.repo.read();
    for (const defect of ["parent", "field", "projection"]) {
      const offer = structuredClone(original);
      const op = offer.journal!.log.operations.find(o => o.changes[0].key.startsWith("taskOccurrences/"))!;
      const occurrence = op.changes[0].after as Record<string, string>;
      if (defect === "parent") occurrence.scheduleId = "nonexistent";
      if (defect === "field") occurrence.extra = "forbidden";
      if (defect === "projection") offer.records.pop();
      const p = await b.repo.previewSyncAdmission(b.device, offer, a.device, b.id);
      expect(p.application.blocked.length).toBeGreaterThan(0);
      await expect(b.repo.commitSyncAdmission(b.device, offer, a.device, {
        id: crypto.randomUUID(), token: p.token, targetInstallation: b.id, stateRevision: p.localRevision,
        receiverRevision: p.receiverRevision, intent: "bootstrap-empty",
      })).rejects.toThrow("bezpieczny plan");
      expect(await b.repo.read()).toEqual(before);
      expect(await b.repo.readSyncJournal()).toBeNull();
    }
  });
});

describe("GM-011B complete company onboarding", () => {
  it("verifies the entire portable v12 graph, relay and normal local CSV duplicate handling", async () => {
    const source = await onboardingData();
    const [a,b,c] = await Promise.all([replica(0,source), replica(1), replica(2)]);
    await a.repo.enableSyncJournal(a.id);
    const before = (await a.repo.read()).data;
    const unsealed = await a.repo.captureSyncOnboarding(a.device);
    const unverified = await b.repo.previewSyncAdmission(b.device, unsealed, a.device, b.id);
    expect(unverified.application.blocked.length).toBeGreaterThan(0);
    expect(await a.repo.prepareSyncReports()).toEqual({created:1});
    expect(await a.repo.prepareSyncReports()).toEqual({created:0});
    const original = await a.repo.captureSyncOnboarding(a.device);
    expect(new Set(original.records.map(r => r.key.split("/")[0]))).toEqual(new Set([
      "clients","gardens","materialCatalog","visits","reports","settings","counters","expenses",
      "expenseCategories","expenseRules","expenseImports","expenseProfiles","shoppingItems",
      "notes","todos","deskTombstones","checklists","checklistTombstones","workTemplates",
      "availability","taskSchedules","taskOccurrences",
    ]));
    for (const [from,to] of [[a,b],[b,c]]) {
      const offer = await from.repo.captureSyncOnboarding(from.device);
      const p = await to.repo.previewSyncAdmission(to.device,offer,from.device,to.id);
      expect(p.application.blocked).toEqual([]);
      const req: AdmissionRequest = {id:crypto.randomUUID(),token:p.token,targetInstallation:to.id,
        stateRevision:p.localRevision,receiverRevision:p.receiverRevision,intent:"bootstrap-empty"};
      const receipt = await to.repo.commitSyncAdmission(to.device,offer,from.device,req);
      await to.repo.close();
      to.repo = await to.open();
      expect(await to.repo.commitSyncAdmission(to.device,offer,from.device,req)).toEqual(receipt);
      const target = await to.repo.captureSyncOnboarding(to.device);
      expect(target.records).toEqual(original.records);
      expect(target.journal!.log.operations.slice(0,offer.journal!.log.operations.length)).toEqual(offer.journal!.log.operations);
      const state = (await to.repo.read()).data;
      const visit = state.jobs.find(j=>j.id==="job-1")!;
      expect(visit).toEqual(before.jobs.find(j=>j.id==="job-1"));
      expect(visit.seconds).toBe(3601);
      expect(visit.settlement?.finalLaborCents).toBe(17501);
      expect(state.payments).toEqual(before.payments);
      expect(state.expenseImports).toEqual(before.expenseImports);
      expect(state.expenses.reduce((n,e)=>n+e.amountCents,0)).toBe(19646);
      expect(state.shoppingItems[0].expenseId).toBe("manual");
      const manual = state.expenses.find(item => item.id === "manual")!;
      expect(manual).toEqual(before.expenses.find(item => item.id === "manual"));
      expect(manual.history.map(item => item.categoryId)).toEqual(["soil", "supplies"]);
      expect(state.expenseCategories.find(category => category.id === manual.categoryId)?.archived).toBe(true);
      await expect(to.repo.command(store => store.saveExpense({ ...manual, id: "new-expense" }, null)))
        .rejects.toThrow("aktywną kategorię");
      expect(state.timer).toBeNull();
      expect(state.photos).toEqual([]);
    }
    expect(await a.repo.captureSyncOnboarding(a.device)).toEqual(original);
    expect((await a.repo.read()).data).toEqual(before);
    const d = (await c.repo.read()).data;
    const rows = reviewRows(d,"bank",statementKey,onboardingRows);
    expect(rows[0].state).toBe("duplicate");
    await c.repo.command(s=>s.importExpenses({id:"repeated",profile:d.expenseProfiles[0],rulesKey:rulesKey(d),
      statementKey,fileHash:"b".repeat(64),requestKey:"d".repeat(64),filename:"synthetic.csv",rows}));
    expect((await c.repo.read()).data.expenses).toEqual(d.expenses);
    const client=d.clients[0];
    await c.repo.command(s=>s.saveClient({...client,notes:"Relay"},client));
    for (const [from,to] of [[c,b],[b,a]]) {
      const ops = (await from.repo.readSyncJournal())!.log.operations;
      expect((await to.repo.receiveSyncOperations(ops)).rejected).toEqual([]);
      const plan = await to.repo.planSyncOperations();
      expect(plan.blocked).toBe(0);
      await to.repo.applySyncPlan(plan.plan!.id);
      expect((await to.repo.read()).data.clients.find(item=>item.id===client.id)?.notes).toBe("Relay");
      expect((await to.repo.captureSyncOnboarding(to.device)).records).toEqual((await c.repo.captureSyncOnboarding(c.device)).records);
    }
  }, 30000);
});

describe("GM-011B bounded admission batches", () => {
  function history(count: number) {
    const data = blank();
    const days = count - bootstrapGroups(data).length;
    return { ...data, availability: Array.from({ length: days }, (_, i) => ({
      ...defaultAvailability(), kind: "unavailable" as const, revision: 1, updatedAt: i,
      date: new Date(Date.UTC(2020, 0, i + 1)).toISOString().slice(0, 10),
    })) };
  }

  it.each([1999, 2000, 2001])("applies exactly %i original operations, with no intermediate receipt", async count => {
    const a = await replica(0, history(count)), b = await replica(1);
    await a.repo.enableSyncJournal(a.id);
    const offer = await a.repo.captureSyncOnboarding(a.device);
    const operations = offer.journal!.log.operations;
    expect(operations).toHaveLength(count);
    const p = await b.repo.previewSyncAdmission(b.device, offer, a.device, b.id);
    expect(p.application.blocked).toEqual([]);
    expect(p.application.applied).toHaveLength(count);
    const req: AdmissionRequest = { id: crypto.randomUUID(), token: p.token, targetInstallation: b.id,
      stateRevision: p.localRevision, receiverRevision: p.receiverRevision, intent: "bootstrap-empty" };
    if (count > syncLimits.waiting) {
      const bad = structuredClone(offer);
      const tail = bad.journal!.log.operations.at(-1)!;
      // The final operation is in the second batch. The first 2000 may
      // have been verified but must never become durable by themselves.
      tail.changes[0].before = { unexpected: true };
      const rejected = await b.repo.previewSyncAdmission(b.device, bad, a.device, b.id);
      expect(rejected.application.blocked.length).toBeGreaterThan(0);
      await expect(b.repo.commitSyncAdmission(b.device, bad, a.device,
        { ...req, token: rejected.token })).rejects.toThrow("bezpieczny plan");
      expect(await b.repo.readSyncJournal()).toBeNull();
      expect(await b.repo.readSyncReceiver()).toBeNull();
      expect((await b.repo.read()).data).toEqual(blank());
    }
    const receipt = await b.repo.commitSyncAdmission(b.device, offer, a.device, req);
    expect(receipt.evidence.version).toBe(count > syncLimits.waiting ? 2 : 1);
    expect(() => validateAdmissionEvidence({ ...receipt.evidence, version: receipt.evidence.version === 1 ? 2 : 1 })).toThrow();
    expect(receipt.evidence.sources).toEqual(operations.map(o => o.id).sort());
    await b.repo.close();
    b.repo = await b.open();
    expect(await b.repo.commitSyncAdmission(b.device, offer, a.device, req)).toEqual(receipt);
    const relay = await b.repo.captureSyncOnboarding(b.device);
    expect(relay.records).toEqual(offer.records);
    expect(relay.journal!.log.operations.slice(0, -1)).toEqual(operations);
    expect((await b.repo.readSyncReceiver())!.commits).toHaveLength(1);
    if (count > syncLimits.waiting) {
      const c = await replica(2);
      const truncated = structuredClone(relay);
      const proof = truncated.journal!.log.operations.at(-1)!.changes[0].after as unknown as AdmissionEvidence;
      proof.sources.pop();
      proof.version = 1; // 2000 valid UUIDs, but the original context covers 2001.
      expect(() => validateAdmissionEvidence(proof)).not.toThrow();
      const refused = await c.repo.previewSyncAdmission(c.device, truncated, b.device, c.id);
      expect(refused.application.blocked[0].reason).toContain("dowód onboardingu");
      expect(await c.repo.readSyncJournal()).toBeNull();
      const plan = await c.repo.previewSyncAdmission(c.device, relay, b.device, c.id);
      expect(plan.application.blocked).toEqual([]);
      await c.repo.commitSyncAdmission(c.device, relay, b.device, { ...req, id: crypto.randomUUID(),
        token: plan.token, targetInstallation: c.id, stateRevision: plan.localRevision, receiverRevision: plan.receiverRevision });
      expect((await c.repo.captureSyncOnboarding(c.device)).records).toEqual(offer.records);
    }
  }, 90000);

  it("refuses an oversized complete history without opening a journal", async () => {
    const a = await replica(0, history(bootstrapOperationLimit + 1)), b = await replica(1);
    await a.repo.enableSyncJournal(a.id);
    const offer = await a.repo.captureSyncOnboarding(a.device);
    const p = await b.repo.previewSyncAdmission(b.device, offer, a.device, b.id);
    expect(p.application.blocked[0].reason).toContain(String(bootstrapOperationLimit));
    expect(p.application.applied).toEqual([]);
    expect(await b.repo.readSyncJournal()).toBeNull();
    expect(await b.repo.readSyncReceiver()).toBeNull();
  }, 30000);
});

describe("GM-011B independent settings safeguards", () => {
  it("keeps independent rate histories separate even after a manual edit to equal values", async () => {
    const [a, b] = await Promise.all([replica(0), replica(1)]);
    for (const [i, node] of [a, b].entries()) {
      await node.repo.enableSyncJournal(node.id);
      await node.repo.command(s => s.saveClient(owner("independent-" + i), null));
      await node.repo.command(s => s.setRate(160 + i));
    }
    for (const [from, to] of [[a, b], [b, a], [a, b]]) {
      const offer = await from.repo.captureSyncOnboarding(from.device);
      const before = await to.repo.captureSyncOnboarding(to.device);
      const plan = await to.repo.previewSyncAdmission(to.device, offer, from.device, to.id);
      expect(plan.intent).toBe("keep-independent");
      expect(plan.application.blocked[0].reason).toContain("RATE_REVIEW");
      await expect(to.repo.commitSyncAdmission(to.device, offer, from.device, {
        id: crypto.randomUUID(), token: plan.token, targetInstallation: to.id, stateRevision: plan.localRevision,
        receiverRevision: plan.receiverRevision, intent: "keep-independent",
      })).rejects.toThrow("bezpieczny plan");
      expect(await to.repo.captureSyncOnboarding(to.device)).toEqual(before);
      if (from === b) await b.repo.command(s => s.setRate(160));
    }
  });
});

describe("GM-011B incomplete and indivisible admissions", () => {
  it("does not accept a missing predecessor or split a mixed planning and client write", async () => {
    const [a, b] = await Promise.all([replica(0), replica(1)]);
    await a.repo.enableSyncJournal(a.id);
    await a.repo.command(s => s.saveClient(owner("present"), null));
    const offer = await a.repo.captureSyncOnboarding(a.device);
    const parent = appendLocal(newLog(installations[2]), [
      { key: "clients/absent", before: null, after: owner("absent") },
    ]);
    const child = appendLocal(parent.log, [
      { key: "clients/absent", before: owner("absent"), after: { ...owner("absent"), notes: "Later" } },
    ]);
    const gap = structuredClone(offer);
    gap.journal!.log.waiting.push(child.operation!);
    const mixed = structuredClone(offer);
    const next = appendLocal(mixed.journal!.log, [
      { key: "clients/other", before: null, after: owner("other") },
      { key: "availability/2027-01-01", before: null, after: {
        ...defaultAvailability(), kind: "unavailable", revision: 1, updatedAt: 1, date: "2027-01-01",
      } },
    ]);
    mixed.journal!.log = next.log;
    mixed.journal!.appliedLocal.push(dotId(next.operation!));
    const initial = await b.repo.read();
    for (const [source, reason] of [[gap, "Brakuje poprzedników"], [mixed, "mieszana operacja"]] as const) {
      const plan = await b.repo.previewSyncAdmission(b.device, source, a.device, b.id);
      expect(plan.application.blocked[0].reason).toContain(reason);
      await expect(b.repo.commitSyncAdmission(b.device, source, a.device, {
        id: crypto.randomUUID(), token: plan.token, targetInstallation: b.id,
        stateRevision: plan.localRevision, receiverRevision: plan.receiverRevision, intent: "bootstrap-empty",
      })).rejects.toThrow("bezpieczny plan");
      expect(await b.repo.read()).toEqual(initial);
      expect(await b.repo.readSyncJournal()).toBeNull();
      expect(await b.repo.readSyncReceiver()).toBeNull();
    }
  });
});
