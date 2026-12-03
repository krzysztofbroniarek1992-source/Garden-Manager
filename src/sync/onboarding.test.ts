import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { AtomicRepository } from "../data/atomic";
import { createDemoData } from "../data/demo";
import { STORAGE_KEY } from "../data/repository";
import { previewOnboarding } from "./onboarding";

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

async function replica(i: number) {
  const values = new Map([[STORAGE_KEY, JSON.stringify({ version: 12, data: blank() })]]);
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
