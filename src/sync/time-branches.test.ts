import { afterEach,describe,expect,it,vi } from "vitest";
import { IDBFactory,IDBObjectStore } from "fake-indexeddb";
import { AtomicRepository } from "../data/atomic";
import { createDemoData } from "../data/demo";
import { STORAGE_KEY,validateData } from "../data/repository";
import { JOURNAL_KEY } from "./journal";
import { appendLocal, dotId, newLog, receive, recordView,canonical } from "./causal";
import { timeBranch } from "./time-branch-model";
import { same } from "./causal";
import { prepareTransfer,TransferAssembler } from "./packets";
import type { Job } from "../domain";
import { defaultOptions, otherCategory, reviewRows, rowIdentity, rulesKey, type Expense } from "../expenses/model";
import { decisionKey, financialSources, type FinancialDecisionRequest, type FinancialEvidence } from "./resolution-model";
import { applyFinancialDecision, reconstructFinancialResult } from "./resolutions";
import { businessRecords } from "./records";
import { applyGroupDecision, verifyGroupDecision, type GroupDecisionRequest } from "./group-decision";
import type { Json, Operation } from "./model";
const origins=["11111111-1111-4111-8111-111111111111","22222222-2222-4222-8222-222222222222","33333333-3333-4333-8333-333333333333"];
class Storage {rows=new Map<string,string>();getItem(k:string){return this.rows.get(k)??null;}setItem(k:string,v:string){this.rows.set(k,v);}}
async function replica(n:number) {
  const factory=new IDBFactory(),storage=new Storage(),d=createDemoData(new Date("2026-11-23T12:00:00Z"));d.jobs=[];d.payments=[];
  storage.setItem(STORAGE_KEY,JSON.stringify({version:12,data:d}));
  const name="owned-time-"+n,repo=new AtomicRepository(storage,factory,name);
  await repo.initialize();await repo.enableSyncJournal(origins[n]);return{n,factory,storage,name,repo};
}
type Replica=Awaited<ReturnType<typeof replica>>;
async function restart(r:Replica){await r.repo.close();r.repo=new AtomicRepository(r.storage,r.factory,r.name);await r.repo.initialize();}
const data=async(r:Replica)=>(await r.repo.read()).data;
const job=async(r:Replica)=>(await data(r)).jobs.find(j=>j.id==="visit")!;
const log=async(r:Replica)=>(await r.repo.readSyncJournal())!.log;
async function send(a:Replica,b:Replica,apply=true,reverse=false) {
  if(Math.abs(a.n-b.n)===2)throw Error("A-C link forbidden");
  const packet=await prepareTransfer((await a.repo.readSyncJournal())!,(await log(b)).known),parser=new TransferAssembler(packet.offer);
  for(const p of [...packet.chunks].reverse())parser.accept(p);
  const operations = (await parser.finish()).operations;
  await b.repo.receiveSyncOperations(reverse ? [...operations].reverse() : operations);
  const plan=await b.repo.planSyncOperations();if(apply&&plan.plan)await b.repo.applySyncPlan(plan.plan.id);return plan;
}
async function base() {
  const a=await replica(0),b=await replica(1),c=await replica(2);
  const j:Job={id:"visit",gardenId:"garden-1",title:"Synthetic timer",date:"2026-11-23",time:"09:00",status:"planned",
    billing:"hourly",rate:100,fixedPrice:0,seconds:3600,materials:[],notes:"",activities:[],settlement:null};
  await a.repo.command(s=>s.saveJob(j));await send(a,b);await send(b,c);return{a,b,c};
}
async function decision(r:Replica,seconds:number) {
  await r.repo.planSyncOperations();
  const cf=(await r.repo.readSyncReceiver())!.conflicts.find(c=>c.key==="visits/visit"&&c.status==="open")!;
  const payments=new Map<string,string>();for(const v of cf.remote)for(const p of (v.value as any).payments)payments.set(p.id,v.operationId);
  const request:FinancialDecisionRequest={id:crypto.randomUUID(),conflictId:cf.id,token:cf.token,rationale:"Synthetic measured-time review",
    intent:{kind:"visit",basisOperationId:cf.remote.find(v=>(v.value as any).job.timeHistory?.some((e:any)=>e.kind==="stopped"))?.operationId??cf.remote[0].operationId,
      labor:{kind:"source"},time:{kind:"seconds",seconds},payments:[...payments].map(([id,sourceOperationId])=>({id,sourceOperationId,action:"keep"}))}};
  await r.repo.resolveFinancialSyncConflict(request);return request;
}
afterEach(()=>vi.restoreAllMocks());
describe("owned local time closures in three independent persistent IndexedDB stores",()=>{
  it.each([false,true])("STOP survives receipt/restart; pause before receipt=%s; a separate decision relays A-B-C",async paused=>{
    const {a,b,c}=await base();await a.repo.command(s=>s.startTimer("visit"),()=>1000);
    if(paused)await a.repo.command(s=>s.pauseTimer(),()=>4100);
    await b.repo.command(s=>s.correctJobTime("visit",9000,3600),()=>2000);
    const foreign=(await log(b)).operations.at(-1)!;await send(b,a);
    const timer=(await data(a)).timer;await restart(a);expect((await data(a)).timer).toEqual(timer);
    await a.repo.command(s=>s.stopTimer(),()=>7200);
    const stopped=await data(a),proof=(await log(a)).operations.at(-1)!,branch=timeBranch(proof,same)!;
    expect(stopped.timer).toBeNull();expect((await job(a)).seconds).toBe(paused?3603:3606);
    expect(proof.resolution).toBe(false);expect(branch.action).toBe("stop");expect(proof.id).toBe((await job(a)).timeHistory!.at(-1)!.id);
    expect(recordView(await log(a),"visits/visit").status).toBe("conflict");
    expect((await log(a)).operations.find(o=>o.id===foreign.id)).toEqual(foreign);
    expect((await a.repo.readSyncReceiver())!.receipts.find(r=>r.operation.id===foreign.id)?.appliedRevision).toBeNull();
    await restart(a);expect(await data(a)).toEqual(stopped);
    const count=(await log(a)).operations.length;await a.repo.command(s=>s.stopTimer(),()=>9000);
    expect(await data(a)).toEqual(stopped);expect((await log(a)).operations).toHaveLength(count);
    const request=await decision(a,8000),original=(await log(a)).operations.find(o=>o.id===request.id)!;
    await send(a,b);await restart(b);await send(b,c);await restart(c);
    for(const r of [a,b,c]) {
      expect((await job(r)).seconds).toBe(8000);expect((await data(r)).timer).toBeNull();
      expect((await log(r)).operations.find(o=>o.id===original.id)).toEqual(original);validateData(await data(r));
    }
    const before=await data(c);await send(a,b);await send(b,c);expect(await data(c)).toEqual(before);
  },60000);
  it("can PAUSE/RESUME/STOP after knowing the alternative, retaining exact seconds, events and full vectors",async()=>{
    const {a,b,c}=await base();await a.repo.command(s=>s.startTimer("visit"),()=>1000);
    await b.repo.command(s=>s.correctJobTime("visit",9000,3600));const foreign=(await log(b)).operations.at(-1)!;await send(b,a);
    await a.repo.command(s=>s.pauseTimer(),()=>4100);await restart(a);
    await a.repo.command(s=>s.resumeTimer(),()=>5100);await a.repo.command(s=>s.stopTimer(),()=>7200);
    const before=await job(a),branches=(await log(a)).operations.filter(o=>timeBranch(o,same));
    expect(before.seconds).toBe(3605);expect(before.timeHistory!.map(e=>e.kind)).toEqual(["started","paused","resumed","stopped"]);
    expect(branches.map(o=>timeBranch(o,same)!.action)).toEqual(["pause","resume","stop"]);
    for(const o of branches){expect(o.context[foreign.origin]).toBeGreaterThanOrEqual(foreign.sequence);expect(o.resolution).toBe(false);}
    await decision(a,8000);await send(a,b);await send(b,c);
    expect((await job(c)).seconds).toBe(8000);
    for(const o of branches)expect((await log(c)).operations.find(p=>p.id===o.id)).toEqual(o);
  },60000);
  it("keeps a foreign OPEN blocked; a delayed real STOP supplies the other closed audit",async()=>{
    const {a,b,c}=await base();await a.repo.command(s=>s.startTimer("visit"),()=>1000);
    await b.repo.command(s=>s.startTimer("visit"),()=>2000);await send(b,a);
    await a.repo.command(s=>s.stopTimer(),()=>7000);
    const before=await data(a);await expect(decision(a,8000)).rejects.toThrow(/OPEN_TIME|SCOPE/);expect(await data(a)).toEqual(before);
    await b.repo.command(s=>s.stopTimer(),()=>9000);const foreign=(await log(b)).operations.at(-1)!;await send(b,a);
    const cf=recordView(await log(a),"visits/visit");expect(cf.status).toBe("conflict");
    expect((cf.conflicts[0].base as any).job.timeHistory??[]).toEqual([]); // Receipt vectors are not the common record ancestry.
    const request=await decision(a,6000);await send(a,b);await send(b,c);
    expect((await job(c)).seconds).toBe(6000);expect((await log(c)).operations.find(o=>o.id===foreign.id)).toEqual(foreign);
    expect((await log(c)).operations.some(o=>o.id===request.id)).toBe(true);
  },60000);
  it.each(["quota","abort"] as const)("rolls back Timer, Data and branch proof on %s and safely retries a lost reply",async failure=>{
    const {a,b}=await base();await a.repo.command(s=>s.startTimer("visit"),()=>1000);
    await b.repo.command(s=>s.correctJobTime("visit",9000,3600));await send(b,a);
    const before=await a.repo.read(),journal=await a.repo.readSyncJournal(),receiver=await a.repo.readSyncReceiver();
    const original=IDBObjectStore.prototype.put,spy=vi.spyOn(IDBObjectStore.prototype,"put").mockImplementation(function(this:IDBObjectStore,...args:Parameters<IDBObjectStore["put"]>){
      if(this.name==="sync"&&args[1]===JOURNAL_KEY)throw new DOMException("Synthetic failure",failure==="quota"?"QuotaExceededError":"AbortError");
      return original.apply(this,args);
    });
    await expect(a.repo.command(s=>s.stopTimer(),()=>7000)).rejects.toThrow();spy.mockRestore();
    expect(await a.repo.read()).toEqual(before);expect(await a.repo.readSyncJournal()).toEqual(journal);
    expect(await a.repo.readSyncReceiver()).toEqual(receiver);await restart(a);
    await a.repo.command(s=>s.controlVisitTimer("visit","stop",before.data.timer,before.data.jobs[0].timeHistory!.at(-1)!.id),()=>7000);
    const committed=await data(a),wire=canonical(await log(a));await restart(a);
    await expect(a.repo.command(s=>s.controlVisitTimer("visit","stop",before.data.timer,before.data.jobs[0].timeHistory!.at(-1)!.id),()=>8000)).rejects.toThrow();
    expect(await data(a)).toEqual(committed);expect(canonical(await log(a))).toBe(wire);
    expect((await log(a)).operations.filter(o=>timeBranch(o,same)?.action==="stop")).toHaveLength(1);
  },30000);
  it("reconciles two parallel conscious decisions with the older proven base and retains all original audits",async()=>{
    const {a,b,c}=await base();await a.repo.command(s=>s.startTimer("visit"),()=>1000);
    await b.repo.command(s=>s.correctJobTime("visit",9000,3600));await send(b,a);
    await a.repo.command(s=>s.stopTimer(),()=>7000);await send(a,b);
    const da=await decision(a,6000),db=await decision(b,7000);
    const originalA=(await log(a)).operations.find(o=>o.id===da.id)!,originalB=(await log(b)).operations.find(o=>o.id===db.id)!;
    await send(a,b);await send(b,c);await restart(c);
    const cf=(await c.repo.readSyncReceiver())!.conflicts.find(c=>c.key==="visits/visit"&&c.status==="open")!;
    expect(cf.operations.sort()).toEqual([da.id,db.id].sort());expect(cf.baseAvailable).toBe(true);
    expect((cf.base as any).job.seconds).toBe(3600);
    const final=await decision(c,6500);await send(c,b);await send(b,a);
    for(let i=0;i<2;i++){await send(a,b);await send(b,c);await send(c,b);await send(b,a);}
    for(const r of [a,b,c]) {
      expect((await job(r)).seconds).toBe(6500);expect((await data(r)).timer).toBeNull();
      expect((await log(r)).operations.find(o=>o.id===da.id)).toEqual(originalA);
      expect((await log(r)).operations.find(o=>o.id===db.id)).toEqual(originalB);
      expect((await log(r)).operations.some(o=>o.id===final.id)).toBe(true);
    }
    const receipts=(await c.repo.readSyncReceiver())!.receipts.filter(r=>[da.id,db.id].includes(r.operation.id));
    expect(receipts).toHaveLength(2);expect(receipts.every(r=>r.stage==="resolved"&&r.appliedRevision===null&&r.resolvedBy===final.id)).toBe(true);
    await a.repo.command(s=>s.correctJobTime("visit",6600,6500),()=>10000);
    await c.repo.command(s=>s.correctJobTime("visit",6700,6500),()=>1);
    await send(a,b,false);await send(c,b);await decision(b,6650);await send(b,a);await send(b,c);
    for(const r of [a,b,c]) {
      expect((await job(r)).seconds).toBe(6650);
      expect((await job(r)).timeHistory!.at(-1)!.kind).toBe("corrected");
      expect((await log(r)).operations.find(o=>o.id===da.id)).toEqual(originalA);
      expect((await log(r)).operations.find(o=>o.id===db.id)).toEqual(originalB);
    }

  },60000);
  it("rolls back a mixed STOP command instead of splitting it into an owned timer branch",async()=>{
    const {a,b}=await base();await a.repo.command(s=>s.startTimer("visit"),()=>1000);
    await b.repo.command(s=>s.correctJobTime("visit",9000,3600));await send(b,a);
    const before=await a.repo.read(),journal=await a.repo.readSyncJournal(),receiver=await a.repo.readSyncReceiver();
    await expect(a.repo.command(s=>{
      s.stopTimer();s.saveClient({id:"mixed-stop-client",name:"Synthetic",phone:"",email:"",notes:""},null);
    },()=>7000)).rejects.toThrow();
    expect(await a.repo.read()).toEqual(before);expect(await a.repo.readSyncJournal()).toEqual(journal);
    expect(await a.repo.readSyncReceiver()).toEqual(receiver);await restart(a);
    expect(await a.repo.read()).toEqual(before);expect((await data(a)).clients.some(c=>c.id==="mixed-stop-client")).toBe(false);
    await a.repo.command(s=>s.stopTimer(),()=>7000);
    expect((await data(a)).timer).toBeNull();expect((await job(a)).seconds).toBe(3606);
    expect((await log(a)).operations.filter(o=>timeBranch(o,same)?.action==="stop")).toHaveLength(1);
  },30000);
  it("does not split an older multi-record timer command during decision relay",async()=>{
    const {a,b}=await base();
    await a.repo.command(s=>{s.startTimer("visit");s.saveClient({id:"atomic-owned-client",name:"Synthetic",phone:"",email:"",notes:""},null);},()=>1000);
    const source=(await log(a)).operations.at(-1)!;
    await b.repo.command(s=>s.correctJobTime("visit",9000,3600));await send(b,a);
    await a.repo.command(s=>s.stopTimer(),()=>7000);expect((await data(a)).timer).toBeNull();
    const before = await a.repo.read();
    await expect(decision(a,6000)).rejects.toThrow("ATOMIC_GROUP");
    expect(await a.repo.read()).toEqual(before);
    // Construct the exact legacy single-record envelope to preserve the
    // regression for peers that already wrote this incomplete decision.
    const history = await log(a);
    const proof = financialSources(history, "visits/visit");
    const e: FinancialEvidence = {
      version: 1, id: crypto.randomUUID(), key: "visits/visit", ...proof,
      rationale: "Synthetic legacy decision", at: 8000, result: null,
      intent: { kind: "visit", basisOperationId: proof.sources.find(v => (v.after as any).job.seconds === 3606)!.operationId,
        labor: { kind: "source" }, time: { kind: "seconds", seconds: 6000 }, payments: [] },
    };
    e.result = reconstructFinancialResult(before.data, e, history);
    const legacy = appendLocal(history, [
      { key: e.key, before: businessRecords(before.data).get(e.key)!, after: e.result },
      { key: decisionKey(e.id), before: null, after: JSON.parse(JSON.stringify(e)) as Json },
    ], { id: e.id, resolution: true }).operation!;
    await send(a,b,false);
    await b.repo.receiveSyncOperations([legacy]);
    const plan = await b.repo.planSyncOperations();
    if (plan.plan) await b.repo.applySyncPlan(plan.plan.id);
    expect((await log(b)).operations.find(o=>o.id===source.id)).toEqual(source);
    expect((await data(b)).clients.some(c=>c.id==="atomic-owned-client")).toBe(false);
    expect((await job(b)).seconds).toBe(9000);
    const receipt=(await b.repo.readSyncReceiver())!.receipts.find(r=>r.operation.id===legacy.id)!;
    expect(receipt.stage).toBe("blocked");expect(receipt.reason).toContain("ATOMIC_GROUP");expect(receipt.appliedRevision).toBeNull();
  },30000);
  it("reconciles an older START + client group as one auditable A→B→C decision", async () => {
    const { a, b, c } = await base();
    const client = { id: "group-client", name: "Synthetic", phone: "", email: "", notes: "" };
    await a.repo.command(s => { s.startTimer("visit"); s.saveClient(client, null); }, () => 1000);
    const original = (await log(a)).operations.at(-1)!;
    await b.repo.command(s => s.correctJobTime("visit", 9000, 3600));
    await send(b, a);
    await a.repo.command(s => s.stopTimer(), () => 7000);
    const plan = await a.repo.previewSyncGroupConflict("visits/visit");
    expect(plan.records.map(record => record.key)).toEqual(["clients/group-client", "visits/visit"]);
    expect(plan.groups).toEqual([original]);
    const branch = (await log(a)).operations.at(-1)!;
    const request: GroupDecisionRequest = {
      id: crypto.randomUUID(), seed: plan.seed, token: plan.token, stateRevision: plan.stateRevision,
      rationale: "Synthetic complete group review",
      members: [
        { key: "clients/group-client", kind: "retain" },
        { key: "visits/visit", kind: "financial", evidenceId: crypto.randomUUID(),
          intent: { kind: "visit", basisOperationId: branch.id,
            labor: { kind: "source" }, time: { kind: "seconds", seconds: 6000 }, payments: [] } },
      ],
    };
    const previous = await a.repo.read(), journal = await a.repo.readSyncJournal();
    await expect(a.repo.resolveSyncGroupConflict({ ...request, members: request.members.slice(1) })).rejects.toThrow("GROUP_PROOF");
    expect(await a.repo.read()).toEqual(previous);
    expect(await a.repo.readSyncJournal()).toEqual(journal);
    const receipt = await a.repo.resolveSyncGroupConflict(request);
    await restart(a);
    expect(await a.repo.resolveSyncGroupConflict(request)).toEqual(receipt);
    await send(a, b); await restart(b); await send(b, c); await restart(c);
    for (const replica of [a, b, c]) {
      const current = await data(replica);
      expect(current.clients.filter(v => v.id === client.id)).toEqual([client]);
      expect((await job(replica)).seconds).toBe(6000);
      expect(current.timer).toBeNull();
      expect((await log(replica)).operations.find(o => o.id === original.id)).toEqual(original);
      expect((await log(replica)).operations.find(o => o.id === request.id)).toEqual((await log(a)).operations.at(-1));
    }
    const originalOnC = (await c.repo.readSyncReceiver())!.receipts.find(r => r.operation.id === original.id)!;
    expect(originalOnC.stage).toBe("resolved");
    expect(originalOnC.appliedRevision).toBeNull();
    expect(originalOnC.resolvedBy).toBe(request.id);
    const current = await c.repo.read();
    await send(a, b); await send(b, c);
    expect(await c.repo.read()).toEqual(current);
  }, 60000);
  it.each(["tampered", "parallel", "triple"] as const)("keeps %s group proofs from partially applying", async scenario => {
    const { a, b, c } = await base();
    const client = { id: "group-review-client", name: "Synthetic proof", phone: "", email: "", notes: "" };
    await a.repo.command(s => { s.startTimer("visit"); s.saveClient(client, null); }, () => 1000);
    await b.repo.command(s => s.correctJobTime("visit", 9000, 3600));
    await send(b, a);
    await a.repo.command(s => s.stopTimer(), () => 7000);
    await send(a, b, false);
    await send(b, c, false);
    const branch = (await log(a)).operations.at(-1)!;
    const review = async (target: Replica, seconds: number) => {
      const plan = await target.repo.previewSyncGroupConflict("visits/visit");
      const request: GroupDecisionRequest = {
        id: crypto.randomUUID(), seed: plan.seed, token: plan.token, stateRevision: plan.stateRevision,
        rationale: "Synthetic whole group decision",
        members: [{ key: "clients/group-review-client", kind: "retain" },
          { key: "visits/visit", kind: "financial", evidenceId: crypto.randomUUID(),
            intent: { kind: "visit", basisOperationId: branch.id,
              labor: { kind: "source" }, time: { kind: "seconds", seconds }, payments: [] } }],
      };
      return { request, receipt: await target.repo.resolveSyncGroupConflict(request) };
    };
    const left = await review(a, 6000);
    const original = (await log(a)).operations.at(-1)!;
    const before = await c.repo.read();
    if (scenario === "tampered") {
      const bad = structuredClone(original);
      bad.changes = bad.changes.filter(change => change.key !== "clients/group-review-client");
      const result = await c.repo.receiveSyncOperations([bad]);
      expect(result.rejected).toHaveLength(1);
      expect((await log(c)).operations.some(o => o.id === left.request.id)).toBe(false);
      expect((await c.repo.readSyncReceiver())!.receipts.find(r => r.operation.id === left.request.id)?.stage).toBe("rejected");
      expect(await c.repo.read()).toEqual(before);
    } else {
      const right = await review(b, 6500);
      const third = scenario === "triple" ? await review(c, 6700) : null;
      await send(a,b); await send(b,c);
      const competing = (await c.repo.readSyncReceiver())!.receipts.filter(r => [left.request.id, right.request.id].includes(r.operation.id));
      expect(competing).toHaveLength(2);
      expect(competing.every(r => r.stage === "conflict" && r.appliedRevision === null)).toBe(true);
      const current = await data(c);
      expect(current.clients.some(v => v.id === client.id)).toBe(!!third);
      expect((await job(c)).seconds).toBe(third ? 6700 : 3600);
      expect((await job(a)).seconds).toBe(6000);
      expect((await job(b)).seconds).toBe(6500);
      await restart(c);
      expect(recordView(await log(c), "visits/visit").status).toBe("conflict");

      const plan = await c.repo.previewSyncGroupConflict("visits/visit");
      const prior = [left.request.id, right.request.id, ...(third ? [third.request.id] : [])];
      expect(plan.groups.filter(o => prior.includes(o.id))).toHaveLength(prior.length);
      expect(plan.records.find(r => r.key === "visits/visit")?.base.value)
        .toMatchObject({ job: { seconds: 3600 } });
      const decision: GroupDecisionRequest = {
        id: crypto.randomUUID(), seed: plan.seed, token: plan.token, stateRevision: plan.stateRevision,
        rationale: "Synthetic subsequent group decision",
        members: [{ key: "clients/group-review-client", kind: "retain" },
          { key: "visits/visit", kind: "financial", evidenceId: crypto.randomUUID(),
            intent: { kind: "visit", basisOperationId: left.request.id, labor: { kind: "source" },
              time: { kind: "seconds", seconds: 6300 }, payments: [] } }],
      };
      const receipt = await c.repo.resolveSyncGroupConflict(decision);
      await restart(c);
      expect(await c.repo.resolveSyncGroupConflict(decision)).toEqual(receipt);
      const originalA = (await log(c)).operations.find(o => o.id === left.request.id);
      const originalB = (await log(c)).operations.find(o => o.id === right.request.id);
      await send(c,b); await send(b,a);
      for (const r of [a,b,c]) {
        expect((await job(r)).seconds).toBe(6300);
        expect((await data(r)).clients.filter(v => v.id === client.id)).toEqual([client]);
        expect((await log(r)).operations.find(o => o.id === left.request.id)).toEqual(originalA);
        expect((await log(r)).operations.find(o => o.id === right.request.id)).toEqual(originalB);
      }
      const history = (await c.repo.readSyncReceiver())!.receipts.filter(r => [left.request.id, right.request.id].includes(r.operation.id));
      expect(history.every(r => r.stage === "resolved" && r.appliedRevision === null && r.resolvedBy === decision.id)).toBe(true);
      const unchanged = await data(a);
      await send(a,b); await send(b,c); await send(c,b); await send(b,a);
      expect(await data(a)).toEqual(unchanged);
    }
  }, 60000);
  it.each([2, 3])("acknowledges %i equal business outcomes without generating financial events", async count => {
    const { a, b, c } = await base();
    const client = { id: "equal-group-client", name: "Synthetic evidence", phone: "", email: "", notes: "" };
    const key = "visits/visit", clientKey = "clients/" + client.id;
    await a.repo.command(s => { s.startTimer("visit"); s.saveClient(client, null); }, () => 1000);
    await b.repo.command(s => s.correctJobTime("visit", 9000, 3600));
    await send(b, a);
    await a.repo.command(s => s.stopTimer(), () => 7000);
    const branch = (await log(a)).operations.at(-1)!;
    await send(a, b, false); await send(b, c, false);
    const originals: Operation[] = [];
    for (const replica of (count === 2 ? [a, b] : [a, b, c])) {
      const plan = await replica.repo.previewSyncGroupConflict(key);
      const request: GroupDecisionRequest = {
        id: crypto.randomUUID(), seed: key, token: plan.token, stateRevision: plan.stateRevision,
        rationale: "Synthetic independent acknowledgement " + replica.n,
        members: [{ key: clientKey, kind: "retain" }, { key, kind: "financial", evidenceId: crypto.randomUUID(),
          intent: { kind: "visit", basisOperationId: branch.id,
            labor: { kind: "source" }, time: { kind: "source" }, payments: [] } }],
      };
      const receipt = await replica.repo.resolveSyncGroupConflict(request);
      expect(await replica.repo.resolveSyncGroupConflict(request)).toEqual(receipt);
      originals.push((await log(replica)).operations.at(-1)!);
    }
    const selected = await data(a);
    await send(a, b); await send(b, c, true, true); await restart(c);
    expect(recordView(await log(c), key).status).toBe("value");
    const duplicate = await c.repo.receiveSyncOperations([originals[0]]);
    expect(duplicate.received).toEqual([]);
    expect(duplicate.duplicates).toHaveLength(1);
    const plan = await c.repo.previewSyncGroupConflict(key);
    expect(plan.parallel).toEqual(originals.map(op => op.id).sort());
    expect(plan.records.map(record => record.key)).toEqual([clientKey, key]);
    const decision: GroupDecisionRequest = {
      id: crypto.randomUUID(), seed: key, token: plan.token, stateRevision: plan.stateRevision,
      rationale: "Synthetic confirmation of all independent proofs",
      members: plan.records.map(record => ({ key: record.key, kind: "retain" })),
    };
    const unchanged = await c.repo.read();
    await expect(c.repo.resolveSyncGroupConflict({ ...decision, token: decision.token + "x" }))
      .rejects.toThrow("Plan grupy zmienił się");
    await expect(c.repo.resolveSyncGroupConflict({ ...decision, members: decision.members.slice(1) }))
      .rejects.toThrow("GROUP_PROOF");
    expect(await c.repo.read()).toEqual(unchanged);
    const receipt = await c.repo.resolveSyncGroupConflict(decision);
    await restart(c);
    expect(await c.repo.resolveSyncGroupConflict(decision)).toEqual(receipt);
    await expect(c.repo.resolveSyncGroupConflict({ ...decision, rationale: "Synthetic rejected UUID reuse" }))
      .rejects.toThrow("UUID");
    await send(c, b); await send(b, a);
    for (const replica of [a, b, c]) {
      const saved = await data(replica);
      expect(saved.jobs).toEqual(selected.jobs);
      expect(saved.payments).toEqual(selected.payments);
      expect((await log(replica)).operations).toEqual(expect.arrayContaining(originals));
      await expect(replica.repo.previewSyncGroupConflict(key)).rejects.toThrow("konfliktu lub równoległych dowodów");
    }
    const waiting = (await c.repo.readSyncReceiver())!.receipts.filter(row =>
      originals.slice(0, 2).some(op => op.id === row.operation.id));
    expect(waiting).toHaveLength(2);
    expect(waiting.every(row => row.stage === "resolved" && row.appliedRevision === null && row.resolvedBy === decision.id)).toBe(true);
    await a.repo.command(s => s.correctJobTime("visit", 6100, 3606), () => 10000);
    await send(a, b); await send(b, c);
    expect((await job(c)).seconds).toBe(6100);
    expect((await job(c)).timeHistory).toEqual((await job(a)).timeHistory);
  }, 60000);

  it.each([false, true])("reconciles partially overlapping proofs from different seeds, equal overlap=%s", async equal => {
    const { a, b, c } = await base();
    const client = { id: "shared-group-client", name: "Synthetic baseline", phone: "", email: "", notes: "" };
    const other = { ...(await job(a)), id: "other-visit", time: "14:00" };
    await a.repo.command(s => s.saveClient(client, null));
    await a.repo.command(s => s.saveJob(other));
    await send(a, b); await send(b, c);
    await a.repo.command(s => { s.startTimer("visit"); s.saveClient({ ...client, name: "Synthetic A" }, client); }, () => 1000);
    await c.repo.command(s => { s.startTimer("other-visit"); s.saveClient({ ...client, name: equal ? "Synthetic A" : "Synthetic C" }, client); }, () => 1000);
    await b.repo.command(s => s.correctJobTime("visit", 9000, 3600));
    await b.repo.command(s => s.correctJobTime("other-visit", 9000, 3600));
    await send(b, a); await send(b, c);
    const clientKey = "clients/" + client.id;
    const review = async (target: Replica, visitId: string, seconds: number) => {
      await target.repo.command(s => s.stopTimer(), () => 7000);
      const branch = (await log(target)).operations.at(-1)!;
      const key = "visits/" + visitId;
      const plan = await target.repo.previewSyncGroupConflict(key);
      expect(plan.records.map(record => record.key)).toEqual([clientKey, key]);
      const request: GroupDecisionRequest = {
        id: crypto.randomUUID(), seed: key, token: plan.token, stateRevision: plan.stateRevision,
        rationale: "Synthetic earlier group review",
        members: [{ key: clientKey, kind: "retain" }, { key, kind: "financial", evidenceId: crypto.randomUUID(),
          intent: { kind: "visit", basisOperationId: branch.id,
            labor: { kind: "source" }, time: { kind: "seconds", seconds }, payments: [] } }],
      };
      await target.repo.resolveSyncGroupConflict(request);
      return (await log(target)).operations.find(o => o.id === request.id)!;
    };
    const left = await review(a, "visit", 6000);
    const right = await review(c, "other-visit", 6500);
    await send(a, b, false); await send(c, b);
    expect(recordView(await log(b), clientKey).status).toBe(equal ? "value" : "conflict");
    const plan = await b.repo.previewSyncGroupConflict(clientKey);
    expect(plan.parallel).toEqual(equal ? [left.id, right.id].sort() : []);
    expect(plan.records.map(record => record.key)).toEqual([clientKey, "visits/other-visit", "visits/visit"]);
    expect(plan.groups).toEqual(expect.arrayContaining([left, right]));
    const req: GroupDecisionRequest = {
      id: crypto.randomUUID(), seed: clientKey, token: plan.token, stateRevision: plan.stateRevision,
      rationale: "Synthetic union of earlier atomic choices",
      members: [equal ? { key: clientKey, kind: "retain" } : { key: clientKey, kind: "source", operationId: left.id },
        { key: "visits/other-visit", kind: "retain" }, { key: "visits/visit", kind: "retain" }],
    };
    await b.repo.resolveSyncGroupConflict(req);
    const journal = await log(b);
    const decision = journal.operations.find(o => o.id === req.id)!;
    const damaged = structuredClone(journal);
    const altered = damaged.operations.find(o => o.id === left.id)!;
    altered.changes.find(change => change.key === clientKey)!.after = { ...client, name: "Tampered prior result" };
    const currentB = await data(b);
    expect(() => verifyGroupDecision(currentB, damaged, decision)).toThrow("GROUP_PROOF");
    await send(b, a); await send(b, c);
    for (const r of [a, b, c]) {
      const current = await data(r);
      expect(current.clients.find(v => v.id === client.id)?.name).toBe("Synthetic A");
      expect(current.jobs.find(v => v.id === "visit")?.seconds).toBe(6000);
      expect(current.jobs.find(v => v.id === "other-visit")?.seconds).toBe(6500);
      expect((await log(r)).operations).toEqual(expect.arrayContaining([left, right, decision]));
    }
  }, 60000);
  it.each([false, true])("recovers an already committed legacy fragment, later correction=%s", async later => {
    const { a, b, c } = await base();
    const client = { id: "legacy-review-client", name: "Synthetic legacy companion", phone: "", email: "", notes: "" };
    await a.repo.command(s => { s.startTimer("visit"); s.saveClient(client, null); }, () => 1000);
    const original = (await log(a)).operations.at(-1)!;
    await b.repo.command(s => s.correctJobTime("visit", 9000, 3600));
    await send(b, a);
    await a.repo.command(s => s.stopTimer(), () => 7000);
    const branch = (await log(a)).operations.at(-1)!;
    const key = "visits/visit";

    // Install the exact state that an old version wrote, with an applied
    // local entry and the original evidence. The public writer still blocks it.
    const legacy = await a.repo["syncTransition"](context => {
      const current = context.journal.log;
      const evidence: FinancialEvidence = {
        version: 1, id: crypto.randomUUID(), key, ...financialSources(current, key),
        rationale: "Synthetic legacy applied evidence", at: 8000, result: null,
        intent: { kind: "visit", basisOperationId: branch.id,
          labor: { kind: "source" }, time: { kind: "seconds", seconds: 6000 }, payments: [] },
      };
      evidence.result = reconstructFinancialResult(context.data, evidence, current);
      const built = appendLocal(current, [
        { key, before: businessRecords(context.data).get(key)!, after: evidence.result },
        { key: decisionKey(evidence.id), before: null, after: JSON.parse(JSON.stringify(evidence)) as Json },
      ], { id: evidence.id, resolution: true });
      const operation = built.operation!;
      context.data = applyFinancialDecision(context.data, current, operation);
      context.revision++;
      context.journal.log = built.log;
      context.journal.lastRevision = context.revision;
      context.journal.appliedLocal.push(operation.origin + ":" + operation.sequence);
      return operation;
    });
    if (later) await a.repo.command(s => s.correctJobTime("visit", 6200, 6000), () => 9000);
    await send(a, b);
    expect(recordView(await log(b), key).status).toBe("value");
    const pending = (await b.repo.readSyncReceiver())!.receipts.find(r => r.operation.id === legacy.id)!;
    expect(pending.reason).toContain("ATOMIC_GROUP");
    expect(pending.appliedRevision).toBeNull();
    expect((await job(b)).seconds).toBe(9000);
    expect((await data(b)).clients.some(v => v.id === client.id)).toBe(false);
    await expect(b.repo.previewSyncGroupConflict(key)).rejects.toThrow("konfliktu");
    await restart(a); await restart(b);
    const plan = await b.repo.previewSyncGroupRecovery(legacy.id);
    expect(plan.records.map(record => record.key)).toEqual(["clients/legacy-review-client", key]);
    expect(plan.sources.map(source => source.id)).toContain(legacy.id);
    expect(plan.groups).toContainEqual(original);
    const request: GroupDecisionRequest = {
      id: crypto.randomUUID(), seed: plan.seed, token: plan.token, stateRevision: plan.stateRevision,
      recovery: legacy.id, rationale: "Synthetic explicit legacy group recovery",
      members: [{ key: "clients/legacy-review-client", kind: "retain" }, { key, kind: "retain" }],
    };
    const result = await b.repo.resolveSyncGroupConflict(request);
    await restart(b);
    expect(await b.repo.resolveSyncGroupConflict(request)).toEqual(result);
    await send(b, a); await send(b, c); await restart(c);
    for (const r of [a, b, c]) {
      expect((await data(r)).clients.filter(v => v.id === client.id)).toEqual([client]);
      expect((await job(r)).seconds).toBe(later ? 6200 : 6000);
      expect((await log(r)).operations.find(o => o.id === legacy.id)).toEqual(legacy);
      expect((await log(r)).operations.find(o => o.id === original.id)).toEqual(original);
      expect((await log(r)).operations.find(o => o.id === request.id)?.resolution).toBe(true);
    }
    expect((await a.repo.readSyncJournal())!.appliedLocal).toContain(legacy.origin + ":" + legacy.sequence);
    for (const r of [b, c]) {
      const old = (await r.repo.readSyncReceiver())!.receipts.find(receipt => receipt.operation.id === legacy.id)!;
      expect(old).toMatchObject({ stage: "resolved", appliedRevision: null, resolvedBy: request.id });
    }
  }, 60000);
  it.each(["branches", "later-decision", "parallel-recovery"] as const)(
    "reconciles an incomplete historical group with %s", async mode => {
      const { a, b, c } = await base();
      const key = "visits/visit";
      const otherKey = "visits/late-visit";
      const expenseKey = "expenses/history-dag-expense";
      const expense: Expense = { id: "history-dag-expense", revision: 1, createdAt: 0, updatedAt: 0,
        date: "2026-11-23", amountCents: 1000, direction: "outgoing", counterparty: "Synthetic vendor",
        description: "Synthetic grouped expense", categoryId: (await data(a)).expenseCategories.find(row => !row.archived)!.id,
        source: "manual", origin: null, status: "approved", note: "", history: [] };
      const client = { id: "history-dag-client", name: "Synthetic original", phone: "", email: "", notes: "" };
      const clientKey = "clients/" + client.id;
      const companion = { ...(await job(a)), id: "late-visit", time: "14:00" };
      async function legacyDecision(replica: Replica, basisOperationId: string, seconds: number) {
        return replica.repo["syncTransition"](context => {
          const prior = context.journal.log;
          const e: FinancialEvidence = {
            version: 1, id: crypto.randomUUID(), key, ...financialSources(prior, key),
            rationale: "Synthetic prior-version financial decision", at: 8000, result: null,
            intent: { kind: "visit", basisOperationId, labor: { kind: "source" },
              time: { kind: "seconds", seconds }, payments: [] },
          };
          e.result = reconstructFinancialResult(context.data, e, prior);
          const written = appendLocal(prior, [
            { key, before: businessRecords(context.data).get(key)!, after: e.result },
            { key: decisionKey(e.id), before: null, after: JSON.parse(JSON.stringify(e)) as Json },
          ], { id: e.id, resolution: true });
          const operation = written.operation!;
          context.data = applyFinancialDecision(context.data, prior, operation);
          context.revision++;
          context.journal.log = written.log;
          context.journal.lastRevision = context.revision;
          context.journal.appliedLocal.push(operation.origin + ":" + operation.sequence);
          return operation;
        });
      }
      await a.repo.command(s => { s.startTimer("visit"); s.saveClient(client, null); }, () => 1000);
      await b.repo.command(s => s.correctJobTime("visit", 9000, 3600));
      await send(b, a);
      await a.repo.command(s => s.stopTimer(), () => 7000);
      const anchor = await legacyDecision(a, (await log(a)).operations.at(-1)!.id, 6000);
      await send(a, b); await send(b, c);
      expect((await b.repo.readSyncReceiver())!.receipts.find(r => r.operation.id === anchor.id)?.reason).toContain("ATOMIC_GROUP");

      if (mode !== "parallel-recovery") {
        // C represents an installation that already stored the old fragment.
        // Keep that receipt applied when the new full group is committed.
        await c.repo["syncTransition"](context => {
          const row = context.receiver.receipts.find(r => r.operation.id === anchor.id)!;
          context.data = applyFinancialDecision(context.data, context.journal.log, anchor);
          context.revision++;
          context.journal.lastRevision = context.revision;
          row.stage = "applied";
          row.reason = "";
          row.appliedRevision = context.revision;
          context.receiver.plan = null;
        });
        await c.repo.command(s => s.correctJobTime("visit", 7000, 6000), () => 10000);
      }
      await a.repo.command(s => {
        s.correctJobTime("visit", 6500, 6000);
        s.saveClient({ ...client, name: "Synthetic later edit" }, client);
        s.saveJob(companion);
        if (mode === "later-decision") s.saveExpense(expense, null);
      }, () => 11000);
      const later = (await log(a)).operations.at(-1)!;
      await send(a, b);
      if (mode !== "parallel-recovery") await send(c, b);
      if (mode === "later-decision") {
        await send(b, a);
        await legacyDecision(a, later.id, 7200);
        const savedExpense = (await data(a)).expenses.find(row => row.id === expense.id)!;
        await a.repo.command(s => {
          s.correctJobTime("visit", 7300, 7200);
          s.saveExpense({ ...savedExpense, amountCents: 1400 }, savedExpense);
        }, () => 12000);
        await send(a, b);
      }
      async function recovery(replica: Replica) {
        const plan = await replica.repo.previewSyncGroupRecovery(anchor.id);
        expect(plan.records.map(record => record.key)).toEqual([
          clientKey, ...(mode === "later-decision" ? [expenseKey] : []), otherKey, key,
        ]);
        expect(plan.groups).toContainEqual(later);
        const request: GroupDecisionRequest = {
          id: crypto.randomUUID(), seed: key, token: plan.token, stateRevision: plan.stateRevision,
          recovery: anchor.id, rationale: "Synthetic complete history review",
          members: [{ key: clientKey, kind: "retain" }, { key: otherKey, kind: "retain" },
            ...(mode === "later-decision" ? [{ key: expenseKey, kind: "retain" as const }] : []),
            mode === "branches" ? { key, kind: "financial", evidenceId: crypto.randomUUID(),
              intent: { kind: "visit", basisOperationId: later.id, labor: { kind: "source" },
                time: { kind: "seconds", seconds: 6800 }, payments: [] } } : { key, kind: "retain" }],
        };
        return replica.repo.resolveSyncGroupConflict(request);
      }
      if (mode === "parallel-recovery") {
        const left = await recovery(a), right = await recovery(b);
        await send(a, b); await send(b, c); await restart(c);
        expect(recordView(await log(c), key).status).toBe("value");
        const plan = await c.repo.previewSyncGroupConflict(key);
        expect(plan.parallel).toEqual([left.operationId, right.operationId].sort());
        const request: GroupDecisionRequest = {
          id: crypto.randomUUID(), seed: key, token: plan.token, stateRevision: plan.stateRevision,
          rationale: "Synthetic verification of concurrent recoveries",
          members: plan.records.map(record => ({ key: record.key, kind: "retain" })),
        };
        const written = await c.repo.resolveSyncGroupConflict(request);
        await restart(c);
        expect(await c.repo.resolveSyncGroupConflict(request)).toEqual(written);
        await send(c, b); await send(b, a);
      } else {
        const appliedRevision = (await c.repo.readSyncReceiver())!.receipts.find(r => r.operation.id === anchor.id)!.appliedRevision;
        const written = await recovery(b);
        await send(b, a); await send(b, c);
        const receiver = (await c.repo.readSyncReceiver())!;
        expect(receiver.receipts.find(r => r.operation.id === anchor.id)).toMatchObject({ stage: "applied", appliedRevision });
        expect((await b.repo.readSyncReceiver())!.receipts.find(r => r.operation.id === anchor.id))
          .toMatchObject({ stage: "resolved", appliedRevision: null, resolvedBy: written.operationId });
      }
      const result = await job(a);
      const finalExpense = (await data(a)).expenses.find(row => row.id === expense.id);
      if (mode === "later-decision") expect(finalExpense).toMatchObject({ amountCents: 1400, revision: 2 });
      expect(result.seconds).toBe(mode === "branches" ? 6800 : mode === "later-decision" ? 7300 : 6500);
      for (const replica of [a, b, c]) {
        expect((await data(replica)).clients.find(row => row.id === client.id)?.name).toBe("Synthetic later edit");
        expect((await data(replica)).jobs.find(row => row.id === companion.id)).toEqual(companion);
        expect(await job(replica)).toEqual(result);
        expect((await data(replica)).expenses.find(row => row.id === expense.id)).toEqual(finalExpense);
        expect((await log(replica)).operations).toEqual(expect.arrayContaining([anchor, later]));
      }
    }, 90000);

  it("replays only missing CSV steps of an existing import while recovering a full group", async () => {
    const { a, b, c } = await base();
    const key = "visits/visit";
    const client = { id: "csv-recovery-client", name: "Synthetic CSV recovery", phone: "", email: "", notes: "" };
    const options = defaultOptions();
    options.mapping = { ...options.mapping, date: 0, amount: 1, counterparty: 2, description: 3, transactionId: 4 };
    await a.repo.command(s => s.saveExpenseProfile({
      id: "csv-recovery-profile", name: "Synthetic statement profile", headers: ["date", "amount", "party", "description", "id"],
      options, archived: false, revision: 1, createdAt: 0, updatedAt: 0,
    }, null));
    const input = await data(a), profile = input.expenseProfiles[0], statementKey = "a".repeat(64);
    const rows = reviewRows(input, profile.id, statementKey, [{
      line: 2, error: "", row: { line: 2, date: "2026-11-23", signedCents: -12345,
        counterparty: "Synthetic vendor", description: "Synthetic original statement",
        transactionId: "csv-recovery-original", occurrence: 1 },
    }]);
    await a.repo.command(s => s.importExpenses({
      id: "csv-recovery-import", profile, rulesKey: rulesKey(input), statementKey, fileHash: "b".repeat(64),
      filename: "synthetic.csv", requestKey: "c".repeat(64),
      rows: rows.map(row => ({ ...row, selected: true, status: "approved", categoryId: otherCategory })),
    }), () => 3000);
    const baseline = await data(a), expense = baseline.expenses[0];
    const expenseKey = "expenses/" + encodeURIComponent(expense.id);
    // The true original import is newer than the visit's shared base.
    // It must be applied on every replica before any recovery is offered.
    await send(a, b); await send(b, c);
    await a.repo.command(s => s.saveExpense({ ...expense, categoryId: "expense-category-0" }, expense), () => 4000);
    const prefix = (await data(a)).expenses[0];
    await send(a, b); await send(b, c);
    await a.repo.command(s => { s.startTimer("visit"); s.saveClient(client, null); }, () => 1000);
    await b.repo.command(s => s.correctJobTime("visit", 9000, 3600));
    await send(b, a);
    await a.repo.command(s => s.stopTimer(), () => 7000);
    const branch = (await log(a)).operations.at(-1)!;
    const legacy = await a.repo["syncTransition"](context => {
      const current = context.journal.log;
      const evidence: FinancialEvidence = {
        version: 1, id: crypto.randomUUID(), key, ...financialSources(current, key),
        rationale: "Synthetic historical incomplete decision", at: 8000, result: null,
        intent: { kind: "visit", basisOperationId: branch.id,
          labor: { kind: "source" }, time: { kind: "seconds", seconds: 6000 }, payments: [] },
      };
      evidence.result = reconstructFinancialResult(context.data, evidence, current);
      const written = appendLocal(current, [
        { key, before: businessRecords(context.data).get(key)!, after: evidence.result },
        { key: decisionKey(evidence.id), before: null, after: JSON.parse(JSON.stringify(evidence)) as Json },
      ], { id: evidence.id, resolution: true });
      const operation = written.operation!;
      context.data = applyFinancialDecision(context.data, current, operation);
      context.revision++;
      context.journal.log = written.log;
      context.journal.lastRevision = context.revision;
      context.journal.appliedLocal.push(dotId(operation));
      return operation;
    });
    await a.repo.command(s => {
      s.correctJobTime("visit", 6200, 6000);
      s.saveExpense({ ...prefix, categoryId: otherCategory }, prefix);
    }, () => 9000);
    const later = (await log(a)).operations.at(-1)!;
    const expected = (await data(a)).expenses[0];
    await send(a, b); await send(b, c);
    const before = await b.repo.read();
    expect(before.data.expenses[0]).toEqual(prefix);
    expect((await data(c)).expenses[0]).toEqual(prefix);
    expect((await b.repo.readSyncReceiver())!.receipts.find(row => row.operation.id === later.id)?.appliedRevision).toBeNull();

    const plan = await a.repo.previewSyncGroupRecovery(legacy.id);
    expect(plan.records.map(record => record.key)).toEqual(["clients/" + client.id, expenseKey, key]);
    expect(plan.groups).toContainEqual(later);
    const request: GroupDecisionRequest = {
      id: crypto.randomUUID(), seed: key, token: plan.token, stateRevision: plan.stateRevision,
      recovery: legacy.id, rationale: "Synthetic full group review",
      members: plan.records.map(record => ({ key: record.key, kind: "retain" })),
    };
    const ack = await a.repo.resolveSyncGroupConflict(request);
    const actual = (await log(a)).operations.find(op => op.id === ack.operationId)!;
    const journal = (await b.repo.readSyncJournal())!;
    const receiver = (await b.repo.readSyncReceiver())!;
    const settled = new Set([...journal.appliedLocal, ...receiver.receipts
      .filter(row => row.stage === "applied" || row.stage === "resolved").map(row => dotId(row.operation))]);
    const materialized = { ...journal.log, operations: journal.log.operations.filter(op =>
      settled.has(dotId(op)) && (journal.appliedLocal.includes(dotId(op)) ||
        receiver.receipts.find(row => row.operation.id === op.id)?.stage === "applied")) };
    const attempt = (values = before.data, history = journal.log, operation = actual) =>
      applyGroupDecision(values, history, materialized, settled, operation);

    expect(attempt().data.expenses).toEqual([expected]);
    const agreed = await data(a);
    expect(agreed.expenses).toEqual([expected]);
    expect(agreed.expenseImports).toEqual(baseline.expenseImports);
    // A previous envelope cannot acquire the broader v4 interpretation.
    const v3 = structuredClone(actual);
    (v3.changes.find(change => change.key.startsWith("groupDecisions/"))!.after as { version: number }).version = 3;
    expect(() => attempt(before.data, journal.log, v3)).toThrow();
    const partial = { ...actual, changes: actual.changes.filter(change => change.key !== expenseKey) };
    expect(() => attempt(before.data, journal.log, partial)).toThrow("GROUP_PROOF");
    // The existing visit verifier also validates complete Data. A missing
    // bank dependency in Data fails there, before the group can write.
    for (const dataKey of ["expenseImports", "expenseProfiles", "expenseCategories"] as const) {
      expect(() => attempt({ ...before.data, [dataKey]: [] })).toThrow("VISIT_INVALID");
    }
    const invalidRow = structuredClone(before.data);
    invalidRow.expenseImports[0].rows[0].description = "Synthetic substituted bank row";
    validateData(invalidRow);
    expect(() => attempt(invalidRow)).toThrow("GROUP_PARENT");
    const noImportProof = { ...materialized, operations: materialized.operations.filter(op =>
      !op.changes.some(change => change.key.startsWith("expenseImports/"))) };
    expect(() => applyGroupDecision(before.data, journal.log, noImportProof, settled, actual)).toThrow("GROUP_PARENT");

    const forged = structuredClone(journal.log);
    const edited = forged.operations.find(op => op.id === later.id)!.changes.find(change => change.key === expenseKey)!.after as unknown as Expense;
    edited.origin!.transactionId = "csv-recovery-forged";
    edited.origin!.identity = rowIdentity(profile.id, statementKey, {
      line: 2, date: "2026-11-23", signedCents: -12345, counterparty: "Synthetic vendor",
      description: "Synthetic original statement", transactionId: "csv-recovery-forged", occurrence: 1,
    });
    expect(() => attempt(before.data, forged)).toThrow(/CSV_HISTORY|CSV_LINK|GROUP_PROOF/);

    const profileKey = "expenseProfiles/" + profile.id;
    const alias = appendLocal(newLog("77777777-7777-4777-8777-777777777777"), [
      { key: profileKey, before: null, after: businessRecords(baseline).get(profileKey)! },
    ]).operation!;
    const duplicateProfile = receive(journal.log, [alias]);
    expect(() => attempt(before.data, duplicateProfile)).toThrow("CSV_PROFILE_SCOPE");
    expect(await b.repo.read()).toEqual(before);

    await restart(a); await restart(b);
    expect(await a.repo.resolveSyncGroupConflict(request)).toEqual(ack);
    await send(a, b); await send(b, c); await restart(c);
    for (const replica of [a, b, c]) {
      const result = await data(replica);
      expect(result.expenses).toEqual([expected]);
      expect(result.expenses[0].origin).toEqual(expense.origin);
      expect(result.expenses[0].amountCents).toBe(12345);
      expect(result.expenses[0].history.slice(0, prefix.history.length)).toEqual(prefix.history);
      expect(result.expenseImports).toEqual(baseline.expenseImports);
      expect(result.expenseProfiles).toEqual(baseline.expenseProfiles);
      expect(result.clients.filter(value => value.id === client.id)).toEqual([client]);
      expect((await job(replica)).seconds).toBe(6200);
      expect((await log(replica)).operations.find(op => op.id === later.id)).toEqual(later);
    }
    const priorReceipt = (await b.repo.readSyncReceiver())!.receipts.find(row => row.operation.id === later.id)!;
    expect(priorReceipt).toMatchObject({ stage: "resolved", appliedRevision: null, resolvedBy: actual.id });
  }, 90000);

  it.each(["delete", "restore", "linked"] as const)("checks explicit client %s for an edit-delete group", async mode => {
    const { a, b, c } = await base();
    const client = { id: "removed-client", name: "Synthetic original", phone: "", email: "", notes: "" };
    const edited = { ...client, name: "Synthetic edited" };
    await a.repo.command(s => s.saveClient(client, null));
    await send(a, b); await send(b, c);
    await a.repo.command(s => { s.startTimer("visit"); s.deleteClient(client.id); }, () => 1000);
    const deletion = (await log(a)).operations.at(-1)!;
    await b.repo.command(s => s.saveClient(edited, client));
    const edit = (await log(b)).operations.at(-1)!;
    await b.repo.command(s => s.correctJobTime("visit", 9000, 3600));
    if (mode === "linked") {
      const fixture = (await data(b)).gardens[0];
      await b.repo.command(s => s.saveGarden({ ...fixture, id: "dependent-garden", clientId: client.id, zones: [] }, null));
    }
    await send(b, a);
    await a.repo.command(s => s.stopTimer(), () => 7000);
    const branch = (await log(a)).operations.at(-1)!;
    const plan = await a.repo.previewSyncGroupConflict("visits/visit");
    const clientKey = "clients/" + client.id;
    expect(plan.records.find(record => record.key === clientKey)?.view.reason).toBe("edit-delete");
    const request: GroupDecisionRequest = {
      id: crypto.randomUUID(), seed: plan.seed, token: plan.token, stateRevision: plan.stateRevision,
      rationale: "Synthetic explicit edit-delete decision",
      members: [
        { key: clientKey, kind: mode === "restore" ? "restore" : "delete", operationId: mode === "restore" ? edit.id : deletion.id },
        { key: "visits/visit", kind: "financial", evidenceId: crypto.randomUUID(),
          intent: { kind: "visit", basisOperationId: branch.id,
            labor: { kind: "source" }, time: { kind: "seconds", seconds: 6100 }, payments: [] } },
      ],
    };
    const before = await a.repo.read();
    const journal = await a.repo.readSyncJournal();
    await expect(a.repo.resolveSyncGroupConflict({ ...request, members: [
      { key: clientKey, kind: "source", operationId: edit.id }, request.members[1],
    ] })).rejects.toThrow("Usunięcie");
    if (mode === "linked") {
      await expect(a.repo.resolveSyncGroupConflict(request)).rejects.toThrow("powiązanej historii");
      expect(await a.repo.read()).toEqual(before);
      expect(await a.repo.readSyncJournal()).toEqual(journal);
      expect((await data(b)).gardens.some(g => g.id === "dependent-garden" && g.clientId === client.id)).toBe(true);
      return;
    }
    const proof = await a.repo.resolveSyncGroupConflict(request);
    await send(a, b); await send(b, c); await restart(c);
    for (const r of [a, b, c]) {
      expect((await job(r)).seconds).toBe(6100);
      expect((await data(r)).clients.filter(value => value.id === client.id)).toEqual(mode === "restore" ? [edited] : []);
      expect((await log(r)).operations.find(o => o.id === deletion.id)).toEqual(deletion);
      expect((await log(r)).operations.find(o => o.id === edit.id)).toEqual(edit);
      expect((await log(r)).operations.some(o => o.id === proof.operationId)).toBe(true);
    }
  }, 60000);
  it("does not turn equally named same-ID companion roots into common history", async () => {
    const { a, b } = await base();
    const client = { id: "group-independent", name: "Synthetic equal snapshot", phone: "", email: "", notes: "" };
    await a.repo.command(s => { s.startTimer("visit"); s.saveClient(client, null); }, () => 1000);
    await b.repo.command(s => s.saveClient(client, null));
    await b.repo.command(s => s.correctJobTime("visit", 9000, 3600));
    await send(b, a);
    await a.repo.command(s => s.stopTimer(), () => 7000);
    const branch = (await log(a)).operations.at(-1)!;
    const plan = await a.repo.previewSyncGroupConflict("visits/visit");
    expect(plan.records.find(record => record.key === "clients/group-independent")?.rootOperations).toHaveLength(2);
    const before = await a.repo.read();
    const journal = await a.repo.readSyncJournal();
    await expect(a.repo.resolveSyncGroupConflict({
      id: crypto.randomUUID(), seed: plan.seed, token: plan.token, stateRevision: plan.stateRevision,
      rationale: "Synthetic independent root check",
      members: [{ key: "clients/group-independent", kind: "retain" },
        { key: "visits/visit", kind: "financial", evidenceId: crypto.randomUUID(),
          intent: { kind: "visit", basisOperationId: branch.id,
            labor: { kind: "source" }, time: { kind: "seconds", seconds: 6000 }, payments: [] } }],
    })).rejects.toThrow("Niezależne korzenie");
    expect(await a.repo.read()).toEqual(before);
    expect(await a.repo.readSyncJournal()).toEqual(journal);
    expect((await data(a)).timer).toBeNull();
  }, 60000);
  it("keeps separately created similar clients under their own original IDs", async () => {
    const { a, b, c } = await base();
    const info = { name: "Synthetic similar name", phone: "", email: "", notes: "" };
    await a.repo.command(s => s.saveClient({ ...info, id: "similar-a" }, null));
    const opA = (await log(a)).operations.at(-1)!;
    await b.repo.command(s => s.saveClient({ ...info, id: "similar-b" }, null));
    const opB = (await log(b)).operations.at(-1)!;
    await send(a, b); await send(b, c); await send(b, a);
    for (const r of [a, b, c]) {
      expect((await data(r)).clients.filter(client => client.name === info.name).map(client => client.id).sort())
        .toEqual(["similar-a", "similar-b"]);
      expect((await log(r)).operations.find(o => o.id === opA.id)).toEqual(opA);
      expect((await log(r)).operations.find(o => o.id === opB.id)).toEqual(opB);
    }
  }, 30000);
  it("stops an owned branch but refuses to invent common history for independent same-ID visits",async()=>{
    const a=await replica(0),b=await replica(1);
    const make=(title:string):Job=>({id:"visit",gardenId:"garden-1",title,date:"2026-11-23",time:"09:00",status:"planned",
      billing:"hourly",rate:100,fixedPrice:0,seconds:3600,materials:[],notes:"",activities:[],settlement:null});
    await a.repo.command(s=>s.saveJob(make("Synthetic A")));await b.repo.command(s=>s.saveJob(make("Synthetic B")));
    await a.repo.command(s=>s.startTimer("visit"),()=>1000);await send(b,a);
    await a.repo.command(s=>s.stopTimer(),()=>7000);const before=await data(a);
    expect(before.timer).toBeNull();expect((await job(a)).seconds).toBe(3606);
    await expect(decision(a,6000)).rejects.toThrow("ANCESTRY");expect(await data(a)).toEqual(before);
  });

});
