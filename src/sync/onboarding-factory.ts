import type { Data } from "../domain";
import { validateData } from "../data/repository";
import { keyParts } from "./basic";
import { recordView, same } from "./causal";
import type { Operation, ReplicaLog } from "./model";
import { isFactoryRecord } from "./onboarding";
import { businessRecords } from "./records";

/** A new receiver already has factory presets, before it has any history.
 * A source can attest the exact same presets once. A template's original
 * timestamps are retained. The whole operation must be factory-only. */
export function applyFactoryBootstrap(data: Data, materialized: ReplicaLog, operation: Operation): Data | null {
  if (operation.resolution) return null;
  const records = businessRecords(data);
  if (!operation.changes.every(change => {
    const current = records.get(change.key) ?? null;
    const history = recordView(materialized, change.key);
    if (change.before !== null || !isFactoryRecord(change.key, change.after) || !isFactoryRecord(change.key, current)) return false;
    return history.status === "missing" ||
      history.status === "value" && same(history.value, current) && same(change.after, current);
  })) return null;
  let next = data;
  for (const change of operation.changes) {
    if (same(change.after, records.get(change.key))) continue;
    const { kind, id } = keyParts(change.key);
    if (kind !== "workTemplates") return null;
    const template = change.after as unknown as Data["workTemplates"][number];
    next = { ...next, workTemplates: next.workTemplates.map(row => row.id === id ? template : row) };
  }
  validateData(next);
  return next;
}
