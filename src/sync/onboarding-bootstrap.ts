import type { Data } from "../domain";
import { validateData } from "../data/repository";
import { keyParts } from "./basic";
import { covers, recordMutations, recordView, same } from "./causal";
import { validateFinanceValue } from "./finance";
import { SyncError, type Json, type Operation, type ReplicaLog } from "./model";
import { emptyOnboardingTarget, isFactoryRecord } from "./onboarding";
import { businessRecords } from "./records";
import type { VisitUnit } from "./visits";

type Row = { [name: string]: Json };
const scope = "clientId gardenId zoneId zoneName";
const stamps = "revision updatedAt";
const template = "id name description category items createdAt " + stamps;
const task = "id title notes time " + scope + " " + stamps;
const fields: Record<string, string> = {
  workTemplates: template + " archivedAt",
  checklists: template + " kind jobId gardenId zoneId gardenName zoneName jobTitle templateId templateName templateRevision sourcePlanId assignmentKey",
  checklistTombstones: "id kind deletedAt revision",
  taskSchedules: task + " startDate endDate recurrence endedOn checklistTemplateId care",
  taskOccurrences: task + " scheduleId originalDate date status jobId careCycle completion closedReason",
  availability: "date kind from to reason note " + stamps,
};
function tombstone(kind: string, id: string) {
  return (kind === "workTemplates" || kind === "checklists" ? "checklistTombstones/" : "deskTombstones/") +
    encodeURIComponent((kind === "workTemplates" ? "template" : kind.slice(0, -1)) + "/" + id);
}
function block(reason: string): never {
  throw new SyncError("PRECONDITION", "BOOTSTRAP: " + reason);
}
function row(value: Json, allowed?: string): Row {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      allowed && Object.keys(value).some(key => !allowed.split(" ").includes(key)))
    block("Nieprawidłowa struktura przenośnego rekordu.");
  return value;
}

// Validate the wire boundary as well as running the full v12 validators on
// the reconstructed graph. Desk shapes are already checked at receipt.
function checkRow(kind: string, id: string, value: Json) {
  const v = row(value, fields[kind]);
  const key = kind === "availability" ? v.date :
    kind.endsWith("Tombstones") ? String(v.kind) + "/" + String(v.id) : v.id;
  if (key !== id) block("Klucz nie odpowiada rekordowi " + kind);
  if (kind === "workTemplates" || kind === "checklists") {
    if (!Array.isArray(v.items)) block("Brak listy czynności.");
    for (const item of v.items) row(item, kind === "workTemplates" ? "id title" :
      "id title status note completedAt photoId photoName createdAt revision updatedAt");
  }
  if (kind === "taskSchedules") {
    row(v.recurrence, "frequency interval months");
    if (v.care !== undefined) {
      const care = row(v.care, "season material notes");
      if (care.season !== null) row(care.season, "from to");
    }
  }
  if (kind === "taskOccurrences" && v.completion != null)
    row(v.completion, "performedOn recordedAt jobId jobTitle frequency interval material");
  if (kind === "notes" && v.reminder !== null)
    row(v.reminder, "date time status completedAt");
  return v;
}

function validate(data: Data) {
  try { validateData(data); }
  catch (error) { block((error as Error).message); }
}

/** Empty admission only. An activation log may contain the occurrence before
 * its schedule, and the linked visit after both. Stage these cycles together.
 * The temporary adapter view is never written to the log or to a receipt. */
export function stageEmptyBootstrap(blank: Data, log: ReplicaLog) {
  if (!emptyOnboardingTarget(blank, null) || log.waiting.length ||
      log.operations.some(o => o.origin === log.installation))
    block("Cel nie jest nową pustą instalacją.");
  const scoped = new Set<string>();
  for (const op of log.operations) for (const change of op.changes) {
    const { kind, id } = keyParts(change.key);
    if ((kind === "notes" || kind === "todos") && [change.before, change.after].some(v =>
      v !== null && ["clientId","gardenId","zoneId","jobId"].some(k => row(v)[k] !== null))) {
      scoped.add(change.key);
      scoped.add(tombstone(kind, id));
    }
  }
  const last = new Map<string, Operation>();
  const extra = new Map<string, Row>();
  const links = new Map<string, string>();
  const technical = new Set<string>();
  const categories: Data["expenseCategories"] = [], rules: Data["expenseRules"] = [];
  const roots = new Map<string, Json>();
  const archivedRoots = new Map<string, Operation>();
  const historicalExpenses = new Set<string>();
  let watermark = 0;
  const operations = log.operations.map(op => {
    const core = [];
    for (const change of op.changes) {
      const { key, before, after } = change;
      const { kind, id } = keyParts(key);
      if (Object.hasOwn(fields, kind) || scoped.has(key)) {
        const previous = last.get(key);
        if (kind === "workTemplates" && previous && !op.resolution && before === null &&
            op.changes.length === 1 && previous.changes.length === 1 && previous.changes[0].before === null &&
            isFactoryRecord(key, after) && same(extra.get(key), after)) continue;
        if (op.resolution || previous && !covers(op.context, previous) ||
            !same(before, extra.get(key) ?? null))
          block("Rozbieżna historia " + key);
        last.set(key, op);
        if (after === null) {
          if (kind.endsWith("Tombstones")) block("Nie wolno wymazać historii usunięcia.");
          if (["notes","todos","checklists","workTemplates"].includes(kind) &&
              !op.changes.some(c => c.key === tombstone(kind, id) && c.after !== null))
            block("Brak powiązanego dowodu usunięcia " + key);
          extra.delete(key);
        } else {
          const value = checkRow(kind, id, after);
          const old = extra.get(key);
          if (old && (typeof value.revision !== "number" || value.revision <= Number(old.revision) ||
              value.createdAt !== old.createdAt)) block("Niespójna rewizja " + key);
          extra.set(key, value);
        }
        continue;
      }
      if (op.changes.length === 1 && !op.resolution && before === null && after !== null &&
          (kind === "expenseCategories" || kind === "expenseRules")) {
        // Rebuild roots as one dictionary, including renamed/archived presets.
        // Later edits, bank imports and expenses still use the ordinary adapters.
        if (roots.has(key)) {
          if (!isFactoryRecord(key, after) || !same(roots.get(key), after))
            block("Niezależne źródła słownika " + key);
          technical.add(op.id);
          continue;
        }
        validateFinanceValue(blank, key, after);
        roots.set(key, after);
        if (kind === "expenseCategories") {
          const category = after as unknown as Data["expenseCategories"][number];
          if (category.archived) archivedRoots.set(id, op);
          categories.push(category);
        } else rules.push(after as unknown as Data["expenseRules"][number]);
        technical.add(op.id);
      }
      // A category archived before activation still owns its historical
      // expenses. Never authorize a reassignment or a later archive edit.
      if (kind === "expenses" && op.changes.length === 1 && !op.resolution && before === null && after) {
        const expense = row(after);
        const category = typeof expense.categoryId === "string" && archivedRoots.get(expense.categoryId);
        if (expense.source === "manual" && category && category.origin === op.origin && covers(op.context, category))
          historicalExpenses.add(op.id);
      }
      if (kind === "reportNamespaces" || kind === "counters") {
        // validateNamespaceOperation and collision detection precede this step.
        if (kind === "counters") {
          if (key !== "counters/reportSequence" || op.resolution || typeof after !== "number" ||
              !Number.isSafeInteger(after) || after < watermark || before !== null && before !== watermark)
            block("Nieprawidłowy znacznik numeracji.");
          watermark = after;
        }
        if (op.changes.length === 1) technical.add(op.id);
      }
      if (kind === "visits") {
        const a = before as unknown as VisitUnit | null, b = after as unknown as VisitUnit | null;
        const link = b?.job.taskOccurrenceId;
        if (link || a?.job.taskOccurrenceId) {
          if (!link || op.resolution || a && a.job.taskOccurrenceId !== link ||
              links.has(id) && links.get(id) !== link) block("Zmiana powiązania wizyty " + id);
          links.set(id, link);
          const detach = (value: VisitUnit | null): Json => {
            if (!value) return null;
            const { taskOccurrenceId: _link, ...job } = value.job;
            return { ...value, job } as unknown as Json;
          };
          core.push({ key, before: detach(a), after: detach(b) });
          continue;
        }
      }
      core.push(change);
    }
    if (!core.length) technical.add(op.id);
    // Only the planning/visit cycle can require both adapters for one write.
    if (core.length && core.length !== op.changes.length && core.some(c => !c.key.startsWith("visits/")))
      block("Nieobsługiwana mieszana operacja źródłowa.");
    return core.length ? { ...op, changes: core } : op;
  });
  const seed = { ...blank, workTemplates: [], expenseCategories: categories, expenseRules: rules };
  validate(seed);
  return {
    seed, log: { ...log, operations }, technical, historicalExpenses,
    finish(data: Data): Data {
      const result: Data = { ...structuredClone(data), reportSequence: watermark,
        jobs: data.jobs.map(job => links.has(job.id) ? { ...job, taskOccurrenceId: links.get(job.id)! } : job) };
      for (const [key, value] of extra) {
        const kind = keyParts(key).kind;
        if (kind === "availability") result.availability ??= [];
        const target = result[kind as keyof Data];
        if (!Array.isArray(target)) block("Brak kolekcji " + kind);
        (target as unknown[]).push(structuredClone(value));
      }
      const position = new Map(blank.workTemplates.map((template, i) => [template.id, i]));
      result.workTemplates.sort((a,b) => (position.get(a.id) ?? Infinity) - (position.get(b.id) ?? Infinity));
      validate(result);
      for (const occurrence of result.taskOccurrences) {
        const job = result.jobs.find(j => j.id === occurrence.jobId);
        if (job && occurrence.gardenId && job.gardenId !== occurrence.gardenId)
          block("Niezgodny ogród wizyty i wystąpienia.");
      }
      // Never credit a default from the target for a missing source operation.
      const projection = businessRecords(result);
      const writes = new Map<string, Json | undefined>();
      for (const op of log.operations) for (const { key, after } of recordMutations(op))
        writes.set(key, writes.has(key) ? undefined : after);
      for (const [key, value] of projection) {
        // A sole write has exactly one possible frontier. All alternatives,
        // branch continuations and repeated presets use the full causal view.
        const sole = writes.get(key);
        if (sole !== undefined && same(sole, value)) continue;
        const view = recordView(log, key);
        if (view.status !== "value" || !same(view.value, value))
          block("Brak jednoznacznego źródła dla " + key);
      }
      return result;
    },
  };
}
