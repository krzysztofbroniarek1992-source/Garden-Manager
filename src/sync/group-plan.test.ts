import { describe, expect, it } from "vitest";
import { appendLocal, newLog, receive, same } from "./causal";
import { planResolutionGroup } from "./group-plan";
import type { Json, Mutation, Operation, ReplicaLog } from "./model";

const aId = "11111111-1111-4111-8111-111111111111";
const bId = "22222222-2222-4222-8222-222222222222";
const cId = "33333333-3333-4333-8333-333333333333";
const write = (key: string, before: Json, after: Json): Mutation => ({ key, before, after });
function add(log: ReplicaLog, ...writes: Mutation[]) {
  const result = appendLocal(log, writes);
  return [result.log, result.operation!] as const;
}

describe("source-derived scope of indivisible reconciliation", () => {
  it("expands overlapping groups and transitive prerequisites without splitting source operations", () => {
    const visit = "visits/v", client = "clients/c", garden = "gardens/g", material = "materialCatalog/m";
    const original: Json = { job: { gardenId: "home", seconds: 3600, materials: [] } };
    const left: Json = { job: { gardenId: "home", seconds: 7200, materials: [] } };
    const right: Json = { job: { gardenId: "home", seconds: 9000, materials: [] } };
    const [base] = add(newLog(aId), write(visit, null, original));
    const [a, first] = add(base, write(visit, original, left), write(client, null, { id: "c", name: "Synthetic" }));
    const [a2, second] = add(a, write(client, { id: "c", name: "Synthetic" }, { id: "c", name: "Synthetic edit" }),
      write(garden, null, { id: "g", clientId: "c" }));
    const [a3, third] = add(a2, write(garden, { id: "g", clientId: "c" }, { id: "g", clientId: "c", name: "Synthetic" }),
      write(material, null, { id: "m" }));
    const [, competing] = add(receive(newLog(bId), base.operations), write(visit, original, right));
    const knownA = receive(a3, [competing]);
    const knownC = receive(newLog(cId), [third, competing, second, first, ...base.operations]);
    const plan = planResolutionGroup(knownA, visit);
    expect(plan.records.map(record => record.key)).toEqual([client, garden, material, visit]);
    expect(plan.records.every(record => record.requiresIntent)).toBe(true);
    expect(plan.groups).toEqual([first, second, third]);
    expect(plan.dependencies.map(record => record.key)).toEqual(["gardens/home"]);
    expect(plan.references).toContainEqual({ key: garden, parents: [client] });
    expect(plan.records.find(record => record.key === visit)?.base.value).toEqual(original);
    expect(plan.records.find(record => record.key === visit)?.alternatives.map(v => v.after)).toEqual([left, right]);
    expect(same(planResolutionGroup(knownC, visit), plan)).toBe(true);
    expect(plan.sources.every((operation: Operation) => knownA.operations.some(source => same(source, operation)))).toBe(true);
  });

  it("keeps a second conflicting member, its tombstone and independent roots visible", () => {
    const visit = "visits/v", client = "clients/c", independent = "clients/separate";
    const [base] = add(newLog(aId), write(visit, null, { seconds: 1 }), write(client, null, { id: "c", name: "Synthetic" }));
    const [a] = add(base, write(visit, { seconds: 1 }, { seconds: 2 }), write(client, { id: "c", name: "Synthetic" }, null));
    const [, right] = add(receive(newLog(bId), base.operations), write(visit, { seconds: 1 }, { seconds: 3 }),
      write(client, { id: "c", name: "Synthetic" }, { id: "c", name: "Edited" }));
    const [leftKnown] = add(receive(a, [right]), write(independent, null, { id: "separate", name: "Edited" }));
    const plan = planResolutionGroup(leftKnown, visit);
    expect(plan.records.map(record => record.key)).toEqual([client, visit]);
    expect(plan.records[0].view.reason).toBe("edit-delete");
    expect(plan.records[0].alternatives.map(v => v.after)).toEqual([null, { id: "c", name: "Edited" }]);
    expect(plan.dependencies).toEqual([]);
    const [one] = add(newLog(aId), write(client, null, { id: "c", name: "A" }));
    const [, other] = add(newLog(bId), write(client, null, { id: "c", name: "B" }));
    const roots = planResolutionGroup(receive(one, [other]), client);
    expect(roots.cut).toEqual({});
    expect(roots.records[0].view.reason).toBe("independent-create");
    expect(roots.records[0].base.status).toBe("missing");
  });
});

it("revisits a read prerequisite promoted by a transitive overlapping group", () => {
  const seed = "visits/v", aGarden = "gardens/a", zGarden = "gardens/z";
  const client = "clients/c", material = "materialCatalog/m";
  const aBefore = { id: "a", clientId: "stable", name: "Synthetic baseline" };
  const changed = { ...aBefore, name: "Synthetic change" };
  const old = { job: { gardenId: "a", seconds: 1 } };
  const left = { job: { gardenId: "z", seconds: 2 } };
  const right = { job: { gardenId: "a", seconds: 3 } };
  const [base] = add(newLog(aId),
    write(aGarden, null, aBefore),
    write(zGarden, null, { id: "z", clientId: "c" }),
    write(client, null, { id: "c", name: "Before" }),
    write(seed, null, old));
  const [a, first] = add(base, write(aGarden, aBefore, changed), write(material, null, { id: "m" }));
  const [a2, second] = add(a, write(aGarden, changed, aBefore),
    write(client, { id: "c", name: "Before" }, { id: "c", name: "After" }));
  const [a3, visit] = add(a2, write(seed, old, left));
  const [, competitor] = add(receive(newLog(bId), base.operations), write(seed, old, right));
  const merged = receive(a3, [competitor]);
  const reordered = receive(newLog(cId), [competitor, visit, second, first, ...base.operations]);
  const strict = planResolutionGroup(merged, seed, merged.known, 2);
  expect(strict.records.map(record => record.key)).toEqual([client, aGarden, material, seed]);
  expect(strict.dependencies.map(record => record.key)).toContain(zGarden);
  expect(strict.dependencies.map(record => record.key)).not.toContain(aGarden);
  expect(strict.groups).toEqual([first, second]);
  expect(planResolutionGroup(reordered, seed, reordered.known, 2)).toEqual(strict);
  expect(planResolutionGroup(merged, seed).records.map(record => record.key)).not.toContain(material);
});
