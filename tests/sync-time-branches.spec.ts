import { test, expect, chromium, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** Test-only harness: three separate durable business DBs and photo DBs.
 * It does not expose an application API or exercise native LAN. */
async function boot(page:Page) {
  await page.goto("/");await page.locator(".app-shell").waitFor();
  await page.evaluate(async()=>{
    const ap="/src/data/atomic.ts",dp="/src/data/demo.ts",cp="/src/sync/packets.ts",
      pp="/src/photos/assets.ts",sp="/src/reports/service.ts",mp="/src/reports/model.ts";
    const {AtomicRepository}=await import(ap),{createDemoData}=await import(dp),codec=await import(cp),
      {IndexedDbPhotoRepository}=await import(pp),{ReportService}=await import(sp),{defaultReportOptions}=await import(mp);
    const labels=["A","B","C"],origins=["11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222","33333333-3333-4333-8333-333333333333"],rigs:any={};
    const at=Date.parse("2026-11-23T12:00:00Z");
    for(let i=0;i<3;i++) {
      const label=labels[i],prefix="time-closure-fixture-"+label+":";
      const storage={getItem:(k:string)=>localStorage.getItem(prefix+k),setItem:(k:string,v:string)=>localStorage.setItem(prefix+k,v)};
      if(storage.getItem("garden-manager:v1")===null) {
        const data=createDemoData(new Date(at));data.jobs=[];data.payments=[];
        storage.setItem("garden-manager:v1",JSON.stringify({version:12,data}));
      }
      const repo=new AtomicRepository(storage,indexedDB,"gm011b-time-closures-"+label);
      await repo.initialize();if(!await repo.readSyncJournal())await repo.enableSyncJournal(origins[i]);
      rigs[label]={repo,assets:new IndexedDbPhotoRepository(undefined,"gm011b-time-closures-photos-"+label)};
    }
    const api:any={
      rigs,at,
      async data(label:string){return(await rigs[label].repo.read()).data;},
      async state(label:string){const r=rigs[label].repo;return{state:await r.read(),journal:await r.readSyncJournal(),receiver:await r.readSyncReceiver()};},
      async send(from:string,to:string,apply=true) {
        if([from,to].sort().join("")==="AC")throw Error("No A-C link");
        const a=rigs[from].repo,b=rigs[to].repo;
        await a.prepareSyncReports();
        const packet=await codec.prepareTransfer(await a.readSyncJournal(),(await b.readSyncJournal()).log.known),
          reader=new codec.TransferAssembler(packet.offer);
        for(const c of [...packet.chunks].reverse())reader.accept(c);
        await b.receiveSyncOperations((await reader.finish()).operations);
        const plan=await b.planSyncOperations();
        if(apply&&plan.plan)await b.applySyncPlan(plan.plan.id);return plan;
      },
      async base(approval:number|null=null,report=false) {
        await rigs.A.repo.command((s:any)=>s.saveJob({id:"visit",gardenId:"garden-1",title:"Synthetic",date:"2026-11-23",
          time:"09:00",status:"planned",billing:"hourly",rate:100,fixedPrice:0,seconds:3600,materials:[],
          notes:"",activities:["Synthetic"],settlement:null}),()=>at);
        await rigs.A.repo.command((s:any)=>s.completeJob("visit"),()=>at+1);
        if(approval!==null)await rigs.A.repo.command((s:any)=>s.approveSettlement("visit",approval,"manual"),()=>at+2);
        let issued=null;
        if(report) {
          const service=new ReportService({snapshot:()=>api.data("A"),
            reserveReportIdentity:(...a:any[])=>rigs.A.repo.reserveReportIdentity(...a),
            saveVisitReport:async(...a:any[])=>{await rigs.A.repo.command((s:any)=>s.saveVisitReport(...a));}},
            rigs.A.assets,undefined,()=>at+3);
          const p=await service.prepare("visit",{...defaultReportOptions(),showFinance:true});await service.save("visit",p);
          issued={record:p.record,header:new TextDecoder().decode(p.bytes.slice(0,5))};
        }
        await api.send("A","B");await api.send("B","C");return issued;
      },
      async approvals(left=25000,right=30000) {
        await rigs.A.repo.command((s:any)=>s.approveSettlement("visit",left,"manual"),()=>at+10);
        await rigs.C.repo.command((s:any)=>s.approveSettlement("visit",right,"manual"),()=>at+10);
        await api.send("A","B",false);await api.send("C","B");
      },
      async conflict(label:string,key="visits/visit"){
        await rigs[label].repo.planSyncOperations();
        return(await rigs[label].repo.readSyncReceiver()).conflicts.find((c:any)=>c.key===key&&c.status==="open");
      },
      async request(label:string,patch:any={},key="visits/visit") {
        const c=await api.conflict(label,key),payments=new Map<string,string>();
        for(const v of c.remote)for(const p of v.value.payments??[])if(!payments.has(p.id))payments.set(p.id,v.operationId);
        return{id:crypto.randomUUID(),conflictId:c.id,token:c.token,rationale:"Synthetic explicit reviewed result",
          intent:{kind:"visit",basisOperationId:c.remote[0].operationId,labor:{kind:"source"},time:{kind:"source"},
            payments:[...payments].map(([id,sourceOperationId])=>({id,action:"keep",sourceOperationId})),...patch}};
      },
      async audit(label:string,id:string) {
        const j=await rigs[label].repo.readSyncJournal();
        return j.log.operations.find((o:any)=>o.id===id).changes.find((c:any)=>c.key.startsWith("financialDecisions/")).after;
      },
      async hash(value:any) {
        const bytes=value instanceof Blob?await value.arrayBuffer():new TextEncoder().encode(JSON.stringify(value));
        return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))).map(n=>n.toString(16).padStart(2,"0")).join("");
      },
      async pixel(label:string) {
        const p="/src/photos/service.ts",i="/src/photos/images.ts",
          {PhotoService}=await import(p),{BrowserPhotoProcessor}=await import(i),r=rigs[label];
        const canvas=document.createElement("canvas");canvas.width=2;canvas.height=2;canvas.getContext("2d")!.fillRect(0,0,2,2);
        const blob=await new Promise<Blob>(ok=>canvas.toBlob(b=>ok(b!),"image/jpeg"));
        const service=new PhotoService({snapshot:()=>api.data(label),appendPhotos:async(p:any[])=>{await r.repo.command((s:any)=>s.appendPhotos(p));}},
          r.assets,new BrowserPhotoProcessor());
        return(await service.add([{id:"synthetic-resolution-jpeg",blob,name:"synthetic.jpg"}],
          {clientId:"client-1",gardenId:"garden-1",zoneId:null,jobId:"visit",category:"before",description:"Synthetic",capturedDate:null}))[0];
      },
      async close(){for(const r of Object.values(rigs) as any[]){await r.repo.close();}},
    };

    api.timeBase=async(protectedDocs=true)=>{
      let issued=null;
      if(protectedDocs) {
        issued=await api.base(25000,true);
        await rigs.A.repo.command((s:any)=>s.savePayment({id:"protected-payment",jobId:"visit",amountCents:1000,
          receivedDate:"2026-11-23",method:"cash",note:"Synthetic original"},null));
      }
      await rigs.A.repo.command((s:any)=>s.saveJob({id:"timer-visit",gardenId:"garden-1",title:"Synthetic active visit",date:"2026-11-23",
        time:"10:00",status:"planned",billing:"hourly",rate:100,fixedPrice:0,seconds:3600,materials:[],
        notes:"",activities:["Synthetic"],settlement:null}),()=>1000);
      await rigs.A.repo.command((s:any)=>s.savePayment({id:"active-payment",jobId:"timer-visit",amountCents:1000,
        receivedDate:"2026-11-23",method:"transfer",note:"Synthetic stable identity"},null));
      await api.send("A","B");await api.send("B","C");return issued;
    };
    api.control=async(label:string,action:string,at:number)=>{
      const r=rigs[label].repo,d=await api.data(label),event=d.timer?
        d.jobs.find((j:any)=>j.id===d.timer.jobId).timeHistory?.at(-1)?.id??null:null;
      await r.command((s:any)=>s.controlVisitTimer("timer-visit",action,d.timer,event),()=>at);
    };
    (window as any).__timeClosureRig=api;
  });
}

test.describe("owned time branches in real Chromium IndexedDB, not native business LAN",()=>{
  test.setTimeout(180000);
  test("PAUSE/RESUME/STOP and explicit A-B-C decision preserve finances, issued PDF, SHA and local JPEG",async({page})=>{
    await boot(page);
    const result=await page.evaluate(async()=>{
      const x=(window as any).__timeClosureRig,issued=await x.timeBase(),photo=await x.pixel("A"),
        baseline=await x.data("A"),asset=await x.rigs.A.assets.get(photo.assetId),sha=await x.hash(asset.image);
      await x.control("A","start",1000);
      await x.rigs.B.repo.command((s:any)=>s.correctJobTime("timer-visit",9000,3600),()=>2000);
      const foreign=(await x.rigs.B.repo.readSyncJournal()).log.operations.at(-1);
      await x.send("B","A");await x.control("A","pause",4100);await x.control("A","resume",5100);
      const expected=(await x.data("A")).timer,expectedEvent=(await x.data("A")).jobs.find((j:any)=>j.id==="timer-visit").timeHistory.at(-1).id;
      await x.control("A","stop",7200);
      const closed=await x.state("A"),req=await x.request("A",{time:{kind:"seconds",seconds:8000}},"visits/timer-visit");
      await x.rigs.A.repo.resolveFinancialSyncConflict(req);
      const original=(await x.rigs.A.repo.readSyncJournal()).log.operations.find((o:any)=>o.id===req.id);
      for(let i=0;i<2;i++){await x.send("A","B");await x.send("B","C");}
      const states=await Promise.all(["A","B","C"].map((l:string)=>x.state(l))),audit=await x.audit("C",req.id),
        afterAsset=await x.rigs.A.assets.get(photo.assetId);
      let stale="";try{await x.rigs.A.repo.command((s:any)=>s.controlVisitTimer("timer-visit","stop",expected,expectedEvent),()=>9000);}
      catch(e){stale=(e as Error).message;}
      const bp="/src/photos/backup.ts",{makeFullBackup,readFullBackup}=await import(bp),
        parsed=await readFullBackup(await makeFullBackup(states[0].state.data,x.rigs.A.assets));
      await x.close();return{issued,photo,baseline,sha,afterSHA:await x.hash(afterAsset.image),closed,foreign,states,audit,original,req,stale,zip:parsed.data,zipAssets:parsed.assets.length};
    });
    const target=(d:any)=>d.jobs.find((j:any)=>j.id==="timer-visit");
    expect(target(result.closed.state.data).seconds).toBe(3605);
    expect(target(result.closed.state.data).timeHistory.map((e:any)=>e.kind)).toEqual(["started","paused","resumed","stopped"]);
    expect(result.closed.state.data.timer).toBeNull();
    const branches=result.closed.journal.log.operations.filter((o:any)=>o.changes[0].key.startsWith("localTimeBranches/"));
    expect(branches.map((o:any)=>o.changes[0].after.action)).toEqual(["pause","resume","stop"]);
    expect(branches.every((o:any)=>!o.resolution&&o.context[result.foreign.origin]>=result.foreign.sequence)).toBe(true);
    expect(result.closed.receiver.receipts.find((r:any)=>r.operation.id===result.foreign.id).appliedRevision).toBeNull();
    expect(result.closed.journal.log.operations.find((o:any)=>o.id===result.foreign.id)).toEqual(result.foreign);
    for(const state of result.states) {
      expect(target(state.state.data).seconds).toBe(8000);expect(state.state.data.timer).toBeNull();
      expect(state.state.data.payments).toEqual(result.baseline.payments);
      expect(state.state.data.jobs.find((j:any)=>j.id==="visit")).toEqual(result.baseline.jobs.find((j:any)=>j.id==="visit"));
      expect(state.journal.log.operations.find((o:any)=>o.id===result.req.id)).toEqual(result.original);
      expect(state.state.data.reportSequence).toBe(result.baseline.reportSequence);
    }
    expect(result.audit.sources.map((s:any)=>s.after.job.seconds).sort()).toEqual([3605,9000]);
    expect(result.issued.header).toBe("%PDF-");expect(result.states[0].state.data.jobs.find((j:any)=>j.id==="visit").reports).toEqual([result.issued.record]);
    expect(result.afterSHA).toBe(result.sha);expect(result.sha).toBe(result.photo.sha256);
    expect(result.states[0].state.data.photos).toEqual(result.baseline.photos);
    expect(result.states[1].state.data.photos).toEqual([]);expect(result.states[2].state.data.photos).toEqual([]);
    expect(result.stale).toContain("Stan stopera");expect(result.zip).toEqual(result.states[0].state.data);expect(result.zipAssets).toBe(1);
  });
  test("actual Chromium process restarts before/after STOP preserve a paused timer and idempotent retry",async({baseURL})=>{
    const dir=await mkdtemp(path.join(tmpdir(),"gm-own-stop-"));let context=await chromium.launchPersistentContext(dir,{baseURL});
    try {
      let page=await context.newPage();await boot(page);
      const saved=await page.evaluate(async()=>{
        const x=(window as any).__timeClosureRig;await x.timeBase(false);await x.control("A","start",1000);
        await x.control("A","pause",4100);await x.rigs.B.repo.command((s:any)=>s.correctJobTime("timer-visit",9000,3600));
        await x.send("B","A");const state=await x.state("A");await x.close();return state;
      });
      await context.close();context=await chromium.launchPersistentContext(dir,{baseURL});page=await context.newPage();await boot(page);
      const closed=await page.evaluate(async()=>{
        const x=(window as any).__timeClosureRig,before=await x.state("A");await x.control("A","stop",7200);
        const state=await x.state("A");await x.close();return{before,state};
      });
      expect(closed.before).toEqual(saved);expect(closed.state.state.data.timer).toBeNull();
      expect(closed.state.state.data.jobs[0].seconds).toBe(3603);
      await context.close();context=await chromium.launchPersistentContext(dir,{baseURL});page=await context.newPage();await boot(page);
      const retry=await page.evaluate(async()=>{
        const x=(window as any).__timeClosureRig,before=await x.state("A");
        await x.rigs.A.repo.command((s:any)=>s.stopTimer(),()=>9000);
        const state=await x.state("A");await x.close();return{before,state};
      });
      expect(retry.before).toEqual(closed.state);
      expect(retry.state.state.data).toEqual(closed.state.state.data);
      expect(retry.state.journal.log.operations).toEqual(closed.state.journal.log.operations);
      expect(retry.state.journal.log.operations.filter((o:any)=>o.changes[0].key.startsWith("localTimeBranches/"))).toHaveLength(1);
    } finally {await context.close();await rm(dir,{recursive:true,force:true});}
  });
  for(const kind of ["quota","abort"])test(kind+" rolls back both stopped Data and branch journal proof",async({page})=>{
    await boot(page);
    const result=await page.evaluate(async kind=>{
      const x=(window as any).__timeClosureRig;await x.timeBase(false);await x.control("A","start",1000);
      await x.rigs.B.repo.command((s:any)=>s.correctJobTime("timer-visit",9000,3600));await x.send("B","A");
      const before=await x.state("A"),put=IDBObjectStore.prototype.put;let error="";
      IDBObjectStore.prototype.put=function(...args:any[]) {
        if(this.name==="sync"&&args[1]==="journal-v1")throw new DOMException("Synthetic write failure",kind==="quota"?"QuotaExceededError":"AbortError");
        return put.apply(this,args as any);
      };
      try{await x.control("A","stop",7000);}catch(e){error=(e as Error).message;}finally{IDBObjectStore.prototype.put=put;}
      const aborted=await x.state("A");await x.control("A","stop",7000);
      const committed=await x.state("A");await x.close();return{before,aborted,error,committed};
    },kind);
    expect(result.error).not.toBe("");expect(result.aborted).toEqual(result.before);
    expect(result.committed.state.data.timer).toBeNull();expect(result.committed.state.data.jobs[0].seconds).toBe(3606);
    expect(result.committed.journal.log.operations.filter((o:any)=>o.changes[0].key.startsWith("localTimeBranches/"))).toHaveLength(1);
  });
  test("a foreign open audit needs its own delayed STOP before separate reconciliation",async({page})=>{
    await boot(page);
    const result=await page.evaluate(async()=>{
      const x=(window as any).__timeClosureRig;await x.timeBase(false);
      await x.control("A","start",1000);await x.control("B","start",2000);await x.send("B","A");
      await x.control("A","stop",7000);const closed=await x.state("A");
      const req=await x.request("A",{time:{kind:"seconds",seconds:6000}},"visits/timer-visit");
      let refusal="";try{await x.rigs.A.repo.resolveFinancialSyncConflict(req);}catch(e){refusal=(e as Error).message;}
      const refused=await x.state("A");await x.control("B","stop",9000);const foreign=(await x.rigs.B.repo.readSyncJournal()).log.operations.at(-1);
      await x.send("B","A");
      const decision=await x.request("A",{time:{kind:"seconds",seconds:6000}},"visits/timer-visit");
      await x.rigs.A.repo.resolveFinancialSyncConflict(decision);await x.send("A","B");await x.send("B","C");
      const state=await x.state("C");await x.close();return{closed,refused,refusal,state,foreign};
    });
    expect(result.refusal).toMatch(/OPEN_TIME|SCOPE/);expect(result.refused.state).toEqual(result.closed.state);
    expect(result.state.state.data.jobs[0].seconds).toBe(6000);expect(result.state.state.data.timer).toBeNull();
    expect(result.state.journal.log.operations.find((o:any)=>o.id===result.foreign.id)).toEqual(result.foreign);
  });
  test("parallel decisions and later manual corrections retain all audits and converge through B",async({page})=>{
    await boot(page);
    const result=await page.evaluate(async()=>{
      const x=(window as any).__timeClosureRig;await x.timeBase(false);await x.control("A","start",1000);
      await x.rigs.B.repo.command((s:any)=>s.correctJobTime("timer-visit",9000,3600));await x.send("B","A");
      await x.control("A","stop",7000);await x.send("A","B");
      const a=await x.request("A",{time:{kind:"seconds",seconds:6000}},"visits/timer-visit"),
        b=await x.request("B",{time:{kind:"seconds",seconds:7000}},"visits/timer-visit");
      await x.rigs.A.repo.resolveFinancialSyncConflict(a);await x.rigs.B.repo.resolveFinancialSyncConflict(b);
      await x.send("A","B");await x.send("B","C");
      const parallel=await x.conflict("C","visits/timer-visit"),last=await x.request("C",
        {time:{kind:"seconds",seconds:6500}},"visits/timer-visit");
      await x.rigs.C.repo.resolveFinancialSyncConflict(last);await x.send("C","B");await x.send("B","A");
      const audit=await x.audit("C",last.id),resolved=await x.state("C");
      await x.rigs.A.repo.command((s:any)=>s.correctJobTime("timer-visit",6600,6500),()=>10000);
      await x.rigs.C.repo.command((s:any)=>s.correctJobTime("timer-visit",6700,6500),()=>1);
      await x.send("A","B",false);await x.send("C","B");
      const next=await x.request("B",{time:{kind:"seconds",seconds:6650}},"visits/timer-visit");
      await x.rigs.B.repo.resolveFinancialSyncConflict(next);
      for(let i=0;i<2;i++){await x.send("B","A");await x.send("B","C");await x.send("A","B");await x.send("C","B");}
      const states=await Promise.all(["A","B","C"].map((l:string)=>x.state(l)));
      await x.close();return{parallel,a,b,last,audit,resolved,states,next};
    });
    expect(result.parallel.operations.sort()).toEqual([result.a.id,result.b.id].sort());
    expect(result.parallel.baseAvailable).toBe(true);expect(result.audit.sources.map((s:any)=>s.after.job.seconds).sort()).toEqual([6000,7000]);
    const old=result.resolved.receiver.receipts.filter((r:any)=>[result.a.id,result.b.id].includes(r.operation.id));
    expect(old).toHaveLength(2);expect(old.every((r:any)=>r.stage==="resolved"&&r.appliedRevision===null&&r.resolvedBy===result.last.id)).toBe(true);
    for(const state of result.states) {
      expect(state.state.data.jobs[0].seconds).toBe(6650);expect(state.state.data.payments).toHaveLength(1);
      expect(state.state.data.payments[0].amountCents).toBe(1000);
      expect(state.journal.log.operations.some((o:any)=>o.id===result.a.id)).toBe(true);
      expect(state.journal.log.operations.some((o:any)=>o.id===result.b.id)).toBe(true);
      expect(state.journal.log.operations.some((o:any)=>o.id===result.last.id)).toBe(true);
    }
  });

});

test.describe("whole group decisions in persistent Chromium databases", () => {
  test.setTimeout(180000);

  test("reconciles overlapping groups and two conflicts through A-B-C, with atomic rollback and immutable documents", async ({ page }) => {
    await boot(page);
    const prepared = await page.evaluate(async () => {
      const rig = (window as any).__timeClosureRig;
      const { A, B } = rig.rigs;
      const issued = await rig.timeBase();
      const photo = await rig.pixel("A");
      const sha = await rig.hash((await A.assets.get(photo.assetId)).image);
      const existing = { id: "shared-review-client", name: "Synthetic common root", phone: "", email: "", notes: "" };
      await A.repo.command((store: any) => store.saveClient(existing, null));
      await rig.send("A", "B"); await rig.send("B", "C");
      const baseline = await rig.data("A");
      const client = { id: "group-client", name: "Synthetic group", phone: "", email: "", notes: "" };
      await A.repo.command((store: any) => {
        store.startTimer("timer-visit");
        store.saveClient(client, null);
      }, () => 1000);
      const original = (await A.repo.readSyncJournal()).log.operations.at(-1);
      await A.repo.command((store: any) => {
        store.saveClient({ ...client, notes: "Synthetic overlap" }, client);
        store.saveClient({ ...existing, name: "Synthetic decision A" }, existing);
      });
      const overlap = (await A.repo.readSyncJournal()).log.operations.at(-1);
      await B.repo.command((store: any) => store.saveClient({ ...existing, name: "Synthetic decision B" }, existing));
      const pay = (id: string) => ({ id, jobId: "timer-visit", amountCents: 1000, receivedDate: "2026-11-23",
        method: "cash", note: "Synthetic independent equal payment" });
      await A.repo.command((store: any) => store.savePayment(pay("group-payment-a"), null));
      await B.repo.command((store: any) => store.savePayment(pay("group-payment-b"), null));
      await B.repo.command((store: any) => store.correctJobTime("timer-visit", 9000, 3600));
      await rig.send("B", "A");
      await rig.control("A", "stop", 7000);
      const branch = (await A.repo.readSyncJournal()).log.operations.at(-1);
      const preview = await A.repo.previewSyncGroupConflict("visits/timer-visit");
      const visit = preview.records.find((r: any) => r.key === "visits/timer-visit");
      const payments = new Map<string, string>();
      for (const option of visit.alternatives) {
        for (const payment of option.after.payments) payments.set(payment.id, option.operationId);
      }
      const request = {
        id: crypto.randomUUID(), seed: preview.seed, token: preview.token, stateRevision: preview.stateRevision,
        rationale: "Synthetic review of the complete overlapping groups",
        members: [
          { key: "clients/shared-review-client", kind: "source", operationId: overlap.id },
          { key: "clients/group-client", kind: "retain" },
          { key: "visits/timer-visit", kind: "financial", evidenceId: crypto.randomUUID(),
            intent: { kind: "visit", basisOperationId: branch.id, labor: { kind: "source" },
              time: { kind: "seconds", seconds: 6500 },
              payments: [...payments].map(([id, sourceOperationId]) => ({ id, sourceOperationId, action: "keep" })) } },
        ],
      };
      const snapshot = await rig.state("A");
      let stale = "", incomplete = "";
      try { await A.repo.resolveSyncGroupConflict({ ...request, stateRevision: request.stateRevision - 1 }); }
      catch (error) { stale = (error as Error).message; }
      try { await A.repo.resolveSyncGroupConflict({ ...request, members: request.members.slice(1) }); }
      catch (error) { incomplete = (error as Error).message; }
      const unchanged = JSON.stringify(await rig.state("A")) === JSON.stringify(snapshot);
      const receipt = await A.repo.resolveSyncGroupConflict(request);
      const source = (await A.repo.readSyncJournal()).log.operations.at(-1);
      await rig.close();
      return { request, original, overlap, issued, photo, sha, baseline, source, receipt, incomplete, stale, unchanged,
        conflictKeys: preview.records.filter((record: any) => record.view.status === "conflict").map((record: any) => record.key) };
    });
    expect(prepared.conflictKeys).toEqual(["clients/shared-review-client", "visits/timer-visit"]);
    expect(prepared.incomplete).toContain("GROUP_PROOF");
    expect(prepared.stale).toContain("Plan grupy zmienił się");
    expect(prepared.unchanged).toBe(true);
    await boot(page);
    const saved = await page.evaluate(async input => {
      const rig = (window as any).__timeClosureRig;
      const { A, B } = rig.rigs;
      const retry = await A.repo.resolveSyncGroupConflict(input.request);
      const planned = await rig.send("A", "B", false);
      if (!planned.plan) throw Error("No complete review planned");
      const initial = await rig.state("B");
      const put = IDBObjectStore.prototype.put;
      let error = "", aborted = "";
      for (const failure of ["QuotaExceededError", "AbortError"]) {
        try {
          IDBObjectStore.prototype.put = function (value, key) {
            if (this.name === "sync" && key === "receiver-v1") throw new DOMException("Synthetic " + failure, failure);
            return put.call(this, value, key);
          };
          await B.repo.applySyncPlan(planned.plan.id);
        } catch (e) {
          if (failure === "QuotaExceededError") error = (e as Error).message;
          else aborted = (e as Error).message;
        } finally {
          IDBObjectStore.prototype.put = put;
        }
      }
      const unchanged = JSON.stringify(await rig.state("B")) === JSON.stringify(initial);
      const committed = await B.repo.applySyncPlan(planned.plan.id);
      const replay = await B.repo.applySyncPlan(planned.plan.id);
      await rig.send("B", "C");
      await rig.close();
      return { retry, committed, replay, error, aborted, unchanged };
    }, prepared);
    expect(saved.retry).toEqual(prepared.receipt);
    expect(saved.error).toContain("QuotaExceededError");
    expect(saved.aborted).toContain("AbortError");
    expect(saved.unchanged).toBe(true);
    expect(saved.replay).toEqual(saved.committed);
    await boot(page);
    const received = await page.evaluate(async input => {
      const rig = (window as any).__timeClosureRig;
      await rig.send("A", "B"); await rig.send("B", "C");
      const states = await Promise.all(["A", "B", "C"].map(label => rig.state(label)));
      const sha = await rig.hash((await rig.rigs.A.assets.get(input.photo.assetId)).image);
      await rig.close();
      return { states, sha };
    }, prepared);
    expect(received.sha).toBe(prepared.sha);
    for (const replica of received.states) {
      expect(replica.state.data.timer).toBeNull();
      expect(replica.state.data.jobs.find((j: any) => j.id === "timer-visit").seconds).toBe(6500);
      expect(replica.state.data.clients.find((c: any) => c.id === "group-client").notes).toBe("Synthetic overlap");
      expect(replica.state.data.clients.find((c: any) => c.id === "shared-review-client").name).toBe("Synthetic decision A");
      expect(replica.state.data.payments.filter((p: any) => p.id.startsWith("group-payment-"))
        .map((p: any) => [p.id, p.amountCents]).sort()).toEqual([["group-payment-a", 1000], ["group-payment-b", 1000]]);
      const protectedJob = replica.state.data.jobs.find((j: any) => j.id === "visit");
      expect(protectedJob.settlement).toEqual(prepared.baseline.jobs.find((j: any) => j.id === "visit").settlement);
      expect(protectedJob.reports).toEqual([prepared.issued.record]);
      expect(replica.journal.log.operations.find((o: any) => o.id === prepared.original.id)).toEqual(prepared.original);
      expect(replica.journal.log.operations.find((o: any) => o.id === prepared.overlap.id)).toEqual(prepared.overlap);
      expect(replica.journal.log.operations.find((o: any) => o.id === prepared.source.id)).toEqual(prepared.source);
    }
    const originalReceipt = received.states[2].receiver.receipts.find((r: any) => r.operation.id === prepared.original.id);
    expect(originalReceipt).toMatchObject({ stage: "resolved", appliedRevision: null, resolvedBy: prepared.source.id });
  });
});

for (const mode of ["parallel", "recovery", "equal", "branches", "csv"] as const) {
  test("reconstructs " + mode + " group evidence across Chromium process restarts", async ({ baseURL }) => {
    test.setTimeout(180000);
    const dir = await mkdtemp(path.join(tmpdir(), "gm-group-review-"));
    let context = await chromium.launchPersistentContext(dir, { baseURL });
    try {
      let page = await context.newPage();
      await boot(page);
      const prepared = await page.evaluate(async mode => {
        const rig = (window as any).__timeClosureRig;
        const { A, B, C } = rig.rigs;
        const issued = await rig.timeBase();
        const photo = await rig.pixel("A");
        const jpegSha = await rig.hash((await A.assets.get(photo.assetId)).image);
        let csv: { expense: any; prefix: any; profile: any; imported: any } | null = null;
        if (mode === "csv") {
          const expenses = "/src/expenses/model.ts";
          const { defaultOptions, reviewRows, rulesKey } = await import(expenses);
          const options = defaultOptions();
          options.mapping = { ...options.mapping, date: 0, amount: 1, counterparty: 2, description: 3, transactionId: 4 };
          await A.repo.command((store: any) => {
            store.saveExpenseCategory({
              id: "csv-review-category", name: "Synthetic category", archived: false,
              revision: 1, createdAt: 0, updatedAt: 0,
            }, null);
            store.saveExpenseProfile({
              id: "csv-review-profile", name: "Synthetic profile", headers: ["date", "amount", "party", "description", "id"],
              options, archived: false, revision: 1, createdAt: 0, updatedAt: 0,
            }, null);
          });
          const input = await rig.data("A");
          const profile = input.expenseProfiles[0], statementKey = "a".repeat(64);
          const rows = reviewRows(input, profile.id, statementKey, [{
            line: 2, error: "", row: { line: 2, date: "2026-11-23", signedCents: -12345,
              counterparty: "Synthetic vendor", description: "Synthetic statement",
              transactionId: "csv-review-original", occurrence: 1 },
          }]);
          await A.repo.command((store: any) => store.importExpenses({
            id: "csv-review-import", profile, rulesKey: rulesKey(input), statementKey, fileHash: "b".repeat(64),
            filename: "synthetic.csv", requestKey: "c".repeat(64),
            rows: rows.map((row: any) => ({ ...row, selected: true, status: "approved", categoryId: "expense-category-0" })),
          }), () => 3000);
          const imported = await rig.data("A");
          csv = { expense: null, prefix: imported.expenses[0], profile: imported.expenseProfiles[0],
            imported: imported.expenseImports[0] };
          await rig.send("A", "B"); await rig.send("B", "C");
        }
        const client = { id: "history-review", name: "Synthetic history review", phone: "", email: "", notes: "" };
        const key = "visits/timer-visit";
        await A.repo.command((store: any) => { store.startTimer("timer-visit"); store.saveClient(client, null); }, () => 1000);
        const original = (await A.repo.readSyncJournal()).log.operations.at(-1);
        await B.repo.command((store: any) => store.correctJobTime("timer-visit", 9000, 3600), () => 2000);
        await rig.send("B", "A");
        await rig.control("A", "stop", 7000);
        const branch = (await A.repo.readSyncJournal()).log.operations.at(-1);
        const member = (basisOperationId: string, seconds: number | null) => ({
          key, kind: "financial", evidenceId: crypto.randomUUID(),
          intent: { kind: "visit", basisOperationId, labor: { kind: "source" },
            time: seconds === null ? { kind: "source" } : { kind: "seconds", seconds },
            payments: [{ id: "active-payment", action: "keep", sourceOperationId: basisOperationId }] },
        });
        const request = (plan: any, financial: any) => ({
          id: crypto.randomUUID(), seed: key, token: plan.token, stateRevision: plan.stateRevision,
          rationale: "Synthetic whole group acceptance",
          members: [{ key: "clients/" + client.id, kind: "retain" }, financial],
        });
        let outcome, earlier;
        const equal = mode === "equal";
        const target = mode === "parallel" || equal ? "C" : "B";
        const expectedHistory = equal ? (await rig.data("A")).jobs.find((job: any) => job.id === "timer-visit").timeHistory : null;
        let expectedClient = client;
        if (mode === "parallel" || equal) {
          await rig.send("A", "B", false);
          const left = request(await A.repo.previewSyncGroupConflict(key), member(branch.id, equal ? null : 6000));
          const right = request(await B.repo.previewSyncGroupConflict(key), member(branch.id, equal ? null : 6500));
          await A.repo.resolveSyncGroupConflict(left);
          await B.repo.resolveSyncGroupConflict(right);
          await rig.send("A", "B");
          await rig.send("B", "C");
          earlier = [left.id, right.id];
          const plan = await C.repo.previewSyncGroupConflict(key);
          if (equal && (plan.parallel.length !== 2 || plan.records.some((r: any) => r.view.status !== "value")))
            throw Error("The equal outcomes must have distinct proofs without a value conflict.");
          outcome = request(plan, equal ? { key, kind: "retain" } : member(left.id, 6300));
        } else {
          const causal = "/src/sync/causal.ts", proof = "/src/sync/resolution-model.ts";
          const results = "/src/sync/resolutions.ts", projection = "/src/sync/records.ts";
          const { appendLocal, dotId } = await import(causal);
          const { decisionKey, financialSources } = await import(proof);
          const { applyFinancialDecision, reconstructFinancialResult } = await import(results);
          const { businessRecords } = await import(projection);
          const legacy = await A.repo.syncTransition((ctx: any) => {
            const log = ctx.journal.log, evidence: any = {
              version: 1, id: crypto.randomUUID(), key, ...financialSources(log, key), at: 8000, result: null,
              rationale: "Synthetic historical incomplete decision", intent: member(branch.id, 6000).intent,
            };
            evidence.result = reconstructFinancialResult(ctx.data, evidence, log);
            const written = appendLocal(log, [
              { key, before: businessRecords(ctx.data).get(key), after: evidence.result },
              { key: decisionKey(evidence.id), before: null, after: evidence },
            ], { id: evidence.id, resolution: true });
            ctx.data = applyFinancialDecision(ctx.data, log, written.operation);
            ctx.revision++;
            ctx.journal.log = written.log;
            ctx.journal.lastRevision = ctx.revision;
            ctx.journal.appliedLocal.push(dotId(written.operation));
            return written.operation;
          });
          earlier = [legacy.id];
          if (mode === "branches") {
            await rig.send("A", "B"); await rig.send("B", "C");
            // Synthetic state of an older installation that had applied
            // the financial fragment before receiving the full group.
            await C.repo.syncTransition((ctx: any) => {
              const row = ctx.receiver.receipts.find((r: any) => r.operation.id === legacy.id);
              ctx.data = applyFinancialDecision(ctx.data, ctx.journal.log, legacy);
              ctx.revision++;
              ctx.journal.lastRevision = ctx.revision;
              row.stage = "applied";
              row.reason = "";
              row.appliedRevision = ctx.revision;
              ctx.receiver.plan = null;
            });
            await C.repo.command((store: any) => store.correctJobTime("timer-visit", 6900, 6000), () => 10000);
            expectedClient = { ...client, name: "Synthetic subsequent group edit" };
            await A.repo.command((store: any) => {
              store.correctJobTime("timer-visit", 6200, 6000);
              store.saveClient(expectedClient, client);
            }, () => 9000);
            const left = (await A.repo.readSyncJournal()).log.operations.at(-1);
            await rig.send("A", "B"); await rig.send("C", "B");
            outcome = { ...request(await B.repo.previewSyncGroupRecovery(legacy.id), member(left.id, 6700)), recovery: legacy.id };
          } else {
            const prefix = csv?.prefix;
            await A.repo.command((store: any) => {
              store.correctJobTime("timer-visit", 6200, 6000);
              if (prefix) store.saveExpense({ ...prefix, categoryId: "csv-review-category" }, prefix);
            }, () => 9000);
            await rig.send("A", "B");
            outcome = { ...request(await B.repo.previewSyncGroupRecovery(legacy.id), { key, kind: "retain" }), recovery: legacy.id };
            if (csv) {
              csv.expense = (await rig.data("A")).expenses.find((expense: any) => expense.id === prefix.id);
              outcome.members.push({ key: "expenses/" + encodeURIComponent(prefix.id), kind: "retain" });
            }
          }
        }
        const before = await rig.state(target);
        await rig.close();
        return { issued, photo, jpegSha, expectedClient, expectedHistory, outcome, earlier, target, original, before, key, csv };
      }, mode);
      if (prepared.csv) expect(prepared.before.state.data.expenses).toEqual([prepared.csv.prefix]);
      for (const id of prepared.earlier) {
        expect(prepared.before.receiver.receipts.find((r: any) => r.operation.id === id)?.appliedRevision).toBeNull();
      }
      await context.close();
      context = await chromium.launchPersistentContext(dir, { baseURL });
      page = await context.newPage();
      await boot(page);
      const written = await page.evaluate(async input => {
        const rig = (window as any).__timeClosureRig;
        const repo = rig.rigs[input.target].repo;
        const before = await rig.state(input.target);
        const put = IDBObjectStore.prototype.put;
        let failure = "";
        IDBObjectStore.prototype.put = function (value, key) {
          if (this.name === "sync" && key === "receiver-v1") throw new DOMException("Synthetic quota", "QuotaExceededError");
          return put.call(this, value, key);
        };
        try { await repo.resolveSyncGroupConflict(input.outcome); }
        catch (error) { failure = (error as Error).message; }
        finally { IDBObjectStore.prototype.put = put; }
        const rollback = await rig.state(input.target);
        let aborted = "";
        IDBObjectStore.prototype.put = function (value, key) {
          if (this.name === "sync" && key === "receiver-v1") throw new DOMException("Synthetic abort", "AbortError");
          return put.call(this, value, key);
        };
        try { await repo.resolveSyncGroupConflict(input.outcome); }
        catch (error) { aborted = (error as Error).message; }
        finally { IDBObjectStore.prototype.put = put; }
        const afterAbort = await rig.state(input.target);
        const receipt = await repo.resolveSyncGroupConflict(input.outcome);
        const saved = await rig.state(input.target);
        await rig.close();
        return { before, rollback, failure, aborted, afterAbort, receipt, saved };
      }, prepared);
      expect(written.before).toEqual(prepared.before);
      expect(written.failure).toContain("Synthetic quota");
      expect(written.rollback).toEqual(written.before);
      expect(written.aborted).toContain("Synthetic abort");
      expect(written.afterAbort).toEqual(written.before);
      await context.close();
      context = await chromium.launchPersistentContext(dir, { baseURL });
      page = await context.newPage();
      await boot(page);
      const final = await page.evaluate(async input => {
        const rig = (window as any).__timeClosureRig;
        const before = await rig.state(input.target);
        const receipt = await rig.rigs[input.target].repo.resolveSyncGroupConflict(input.outcome);
        if (input.target === "C") await rig.send("C", "B");
        await rig.send("B", "A"); await rig.send("B", "C");
        const states = await Promise.all(["A", "B", "C"].map(label => rig.state(label)));
        const sha = await rig.hash((await rig.rigs.A.assets.get(input.photo.assetId)).image);
        await rig.close();
        return { before, receipt, sha, states };
      }, prepared);
      expect(final.receipt).toEqual(written.receipt);
      expect(final.before).toEqual(written.saved);
      expect(final.sha).toBe(prepared.jpegSha);
      for (const state of final.states) {
        const { data } = state.state;
        const job = data.jobs.find((job: any) => job.id === "timer-visit");
        expect(job.seconds).toBe({ parallel: 6300, recovery: 6200, equal: 3606, branches: 6700, csv: 6200 }[mode]);
        if (prepared.expectedHistory) expect(job.timeHistory).toEqual(prepared.expectedHistory);
        if (prepared.csv) {
          expect(data.expenses).toEqual([prepared.csv.expense]);
          expect(data.expenseImports).toEqual([prepared.csv.imported]);
          expect(data.expenseProfiles).toEqual([prepared.csv.profile]);
          expect(data.expenses[0].origin).toEqual(prepared.csv.prefix.origin);
          expect(data.expenses[0].amountCents).toBe(12345);
        }
        expect(data.clients.filter((client: any) => client.id === prepared.expectedClient.id)).toEqual([prepared.expectedClient]);
        expect(data.jobs.find((job: any) => job.id === "visit").reports).toEqual([prepared.issued.record]);
        expect(data.payments.filter((payment: any) => payment.id === "active-payment")).toHaveLength(1);
        expect(data.timer).toBeNull();
        expect(state.journal.log.operations.find((op: any) => op.id === prepared.original.id)).toEqual(prepared.original);
        expect(state.journal.log.operations.some((op: any) => op.id === prepared.outcome.id)).toBe(true);
      }
    } finally {
      await context.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
