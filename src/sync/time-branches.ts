import type { Data } from "../domain";
import { same,recordMutations } from "./causal";
import { businessRecords,validateWireProjection } from "./records";
import { validateVisitValue,validateSourceHistoryTransition,applyVisit,type VisitUnit } from "./visits";
import { validateReportHeaders } from "./report-registry";
import { ApplyBlocked } from "./basic";
import { SyncError,type Json,type Mutation,type Operation,type ReplicaLog } from "./model";
import { timeBranch,timeBranchKey,validateTimeBranch,type TimeBranch } from "./time-branch-model";
const json=(v:unknown):Json=>JSON.parse(JSON.stringify(v));
function ownParent(log:ReplicaLog,key:string,value:Json) {
  return log.operations.filter(o=>o.origin===log.installation&&recordMutations(o).some(c=>c.key===key&&same(c.after,value)))
    .sort((a,b)=>b.sequence-a.sequence)[0];
}
export function hasOwnedTimeBranch(log:ReplicaLog,data:Data) {
  if(!data.timer)return false;
  const key="visits/"+encodeURIComponent(data.timer.jobId),value=businessRecords(data).get(key);
  const parent=value?ownParent(log,key,value):undefined;
  return !!parent&&!!timeBranch(parent,same);
}
export function ownedTimerMutation(log:ReplicaLog,before:Data,after:Data,changes:Mutation[]):Mutation|null {
  const t=before.timer;if(!t)return null;
  const key="visits/"+encodeURIComponent(t.jobId),change=changes[0];
  if(changes.length!==1||change.key!==key||change.before===null||change.after===null)return null;
  for(const k of Object.keys(before) as (keyof Data)[])
    if(k!=="jobs"&&k!=="timer"&&!same(before[k],after[k]))return null;
  if(before.jobs.length!==after.jobs.length||before.jobs.some((j,i)=>j.id!==after.jobs[i].id||
    j.id!==t.jobId&&!same(j,after.jobs[i])))return null;
  const old=before.jobs.find(j=>j.id===t.jobId),job=after.jobs.find(j=>j.id===t.jobId);
  if(!old||!job||!same(old.reports??[],job.reports??[]))return null;
  const event=job.timeHistory?.at(-1),next=after.timer;
  const action=next===null?"stop":next.jobId===t.jobId&&next.paused!==t.paused?(next.paused?"pause":"resume"):null;
  if(!event||!action)return null;
  const parent=ownParent(log,key,change.before);
  if(!parent)throw new SyncError("PRECONDITION","TIME_BRANCH_PARENT: Brak dowodu własnej materializowanej gałęzi.");
  const value:TimeBranch={version:1,id:event.id,key,parentId:parent.id,action,
    before:change.before,after:change.after,timerBefore:structuredClone(t),timerAfter:structuredClone(next)};
  validateTimeBranch(value,same);validateTimeBranchValue(before,timeBranchKey(value.id),json(value));
  return {key:timeBranchKey(value.id),before:null,after:json(value)};
}
export function validateTimeBranchValue(data:Data,key:string,value:Json) {
  if(!key.startsWith("localTimeBranches/")||value===null)return;
  validateTimeBranch(value,same);
  if(key!==timeBranchKey(value.id))throw new SyncError("INVALID","TIME_BRANCH_ID: Niezgodna tożsamość.");
  for(const v of [value.before,value.after]) {
    validateWireProjection(value.key,v);validateVisitValue(data,value.key,v);validateReportHeaders(v);
  }
  try{validateSourceHistoryTransition(value.before as unknown as VisitUnit,value.after as unknown as VisitUnit);}
  catch(error){throw new SyncError("INVALID","TIME_BRANCH_HISTORY: "+(error as Error).message);}
}
export function applyTimeBranch(data:Data,o:Operation):Data {
  const b=timeBranch(o,same);if(!b)throw new SyncError("INVALID","Brak gałęzi pomiaru.");
  validateTimeBranchValue(data,timeBranchKey(b.id),json(b));
  if(!same(businessRecords(data).get(b.key)??null,b.before))
    throw new ApplyBlocked("dependency","TIME_BRANCH_BASE: Najpierw zastosuj udowodnionego rodzica.");
  // Reuse immutable financial/history guards. Incoming timer evidence is NEVER runtime state.
  return applyVisit(data,b.key,b.before,b.after);
}
