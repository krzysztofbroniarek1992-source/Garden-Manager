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


/** Settings are authorized solely as part of a complete empty-target replay.
 * No rate is applied to an existing visit or written to an existing dataset. */
export function applyBootstrapRate(data: Data, materialized: ReplicaLog, known: ReplicaLog,
  operation: Operation): Data | null {
  if (operation.resolution || operation.changes.length !== 1) return null;
  const change = operation.changes[0], value = change.after;
  if (change.key !== "settings/business" || !value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== 1 || typeof value.hourlyRate !== "number" ||
      !Number.isFinite(value.hourlyRate) || value.hourlyRate < 0 ||
      recordView(known, change.key).status !== "value") return null;
  const before = recordView(materialized, change.key);
  if (before.status === "conflict" || !same(change.before, before.value) || (before.status === "missing" ?
    !isFactoryRecord(change.key, data.settings) : !same(data.settings, before.value))) return null;
  const next = { ...data, settings: { hourlyRate: value.hourlyRate } };
  validateData(next);
  return next;
}
