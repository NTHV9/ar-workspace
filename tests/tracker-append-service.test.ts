import {afterEach,beforeEach,it,expect,vi} from 'vitest';
import {backendRpc} from '../worker/refresh/backend';
import {buildSentAppendPlan,syncMissingSentRows,type SentAppendCandidate,type SentAppendResult} from '../worker/tracker-sync/append';
import type {ProviderSnapshot,TrackerAdapter,TrackerEnv} from '../worker/tracker-sync/service';
vi.mock('../worker/refresh/backend',()=>({backendRpc:vi.fn()}));
const env:TrackerEnv={TRACKER_SENT_ROW_APPEND_ENABLED:'true',REFRESH_STALE_MINUTES:'5'};
const snapshot:ProviderSnapshot={version:'v1',schemaFingerprint:'s',capabilities:{conditionalWrite:'unsupported'},rows:[{rowKey:'SAN|SYNTHETIC AGENT|I:99|1',hotel:'TSAN',accountNo:'OTA0001',agent:'SYNTHETIC AGENT',property:'SAN',invoiceNo:'99',folio:'199',transactionDate:'2026-10-21',fields:{R:null},locator:{}}]};
const candidate=(n=1):SentAppendCandidate=>({id:`id-${n}`,state:'pending',hotel:'TSAN',accountId:'a',invoiceId:`i${n}`,invoiceNo:String(100+n),folio:String(200+n),sourceHash:'a'.repeat(64),desiredDates:{R:'2026-10-23',U:null,V:null,W:null},sourceRow:{accountNo:'OTA0001',accountName:'SYNTHETIC AGENT',guest:null,transactionDate:'2026-10-22',open:'107.00',aging:['107.00','0.00','0.00','0.00','0.00','0.00'],age:2,agingLabel:'0-30',agingStatus:'🟢 ปกติ',businessDate:'2026-10-24',creditTerm:30,billingRequired:true,sourceAt:'2026-10-25T00:00:00Z'}});
function harness(options:{holdAtBegin?:boolean;result?:{status:'written'|'uncertain'|'exists';mutationStarted:boolean;identityMatched?:boolean;retrySafe?:boolean;rejectedStatus?:number};jobs?:SentAppendCandidate[]}={}){
 const jobs=options.jobs??[candidate()],calls:{name:string;body:Record<string,unknown>}[]=[],saved=new Map<string,SentAppendCandidate>();
 vi.mocked(backendRpc).mockImplementation(async(_env,name,body)=>{calls.push({name,body});if(name==='ar_tracker_append_candidates')return {jobs,total:jobs.length};if(name==='ar_tracker_append_prepare'){const job={...jobs.find(j=>j.id===body.p_id)!,plan:body.p_plan as ReturnType<typeof buildSentAppendPlan>,planHash:'b'.repeat(64)};saved.set(job.id,job);return job;}if(name==='ar_tracker_append_begin')return {...saved.get(String(body.p_id)),state:options.holdAtBegin?'hold':'writing',readbackOnly:false};return {};});
 const adapter:TrackerAdapter={read:vi.fn(async()=>structuredClone(snapshot)),write:vi.fn(async()=>({status:'written' as const})),appendSentRow:vi.fn(async():Promise<SentAppendResult>=>options.result??{status:'written',mutationStarted:true,identityMatched:true})};return {calls,adapter};
}
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-25T00:01:00Z'));});
afterEach(()=>{vi.useRealTimers();vi.clearAllMocks();});
it('persists before provider mutation and rereads the Sheet afterward without any email operation',async()=>{const h=harness();await syncMissingSentRows(env,'actor','owner','khao-lak','lock','file',h.adapter,snapshot);expect(h.calls.map(c=>c.name)).toEqual(['ar_tracker_append_candidates','ar_tracker_append_prepare','ar_tracker_append_begin','ar_tracker_append_finish']);expect(h.adapter.appendSentRow).toHaveBeenCalledOnce();expect(h.adapter.read).toHaveBeenCalledOnce();expect(h.adapter.write).not.toHaveBeenCalled();expect(h.calls.at(-1)?.body.p_state).toBe('written');});
it('never calls the provider when begin detects changed source',async()=>{const h=harness({holdAtBegin:true});await syncMissingSentRows(env,'actor','owner','khao-lak','lock','file',h.adapter,snapshot);expect(h.adapter.appendSentRow).not.toHaveBeenCalled();expect(h.calls.some(c=>c.name==='ar_tracker_append_finish')).toBe(false);});
it('reconciles unknown writes without a new begin or POST admission',async()=>{const job=candidate();job.plan=buildSentAppendPlan(job,snapshot);job.planHash='b'.repeat(64);job.state='uncertain';job.readbackOnly=true;const h=harness({jobs:[job],result:{status:'uncertain',mutationStarted:false}});await syncMissingSentRows(env,'actor','owner','khao-lak','lock','file',h.adapter,snapshot);expect(h.calls.map(c=>c.name)).toEqual(['ar_tracker_append_candidates','ar_tracker_append_finish']);expect(vi.mocked(h.adapter.appendSentRow!).mock.calls[0][4].priorUncertain).toBe(true);expect(h.calls.at(-1)?.body.p_state).toBe('uncertain');});
it('retries a definitive quota rejection without resending mail or losing the frozen command',async()=>{const h=harness({result:{status:'uncertain',mutationStarted:true,retrySafe:true,rejectedStatus:429}});await syncMissingSentRows(env,'actor','owner','khao-lak','lock','file',h.adapter,snapshot);expect(h.calls.at(-1)?.body.p_state).toBe('pending');expect((h.calls.at(-1)?.body.p_receipt as {rejectedStatus:number}).rejectedStatus).toBe(429);});
it('does not admit stale OPERA data and still permits readback of an old already-attempted job',async()=>{const stale=candidate();stale.sourceRow.sourceAt='2026-10-24T00:00:00Z';const h=harness({jobs:[stale]});await syncMissingSentRows(env,'actor','owner','khao-lak','lock','file',h.adapter,snapshot);expect(h.adapter.appendSentRow).not.toHaveBeenCalled();expect(h.calls.some(c=>c.name==='ar_tracker_append_prepare')).toBe(false);});
it('does not let ten terminal holds starve later actionable invoices',async()=>{const blocked=Array.from({length:10},(_,i)=>({...candidate(i+1),state:'hold'}));const h=harness({jobs:[...blocked,candidate(20)]});await syncMissingSentRows(env,'actor','owner','khao-lak','lock','file',h.adapter,snapshot);expect(h.adapter.appendSentRow).toHaveBeenCalledOnce();expect(h.calls.find(c=>c.name==='ar_tracker_append_prepare')?.body.p_id).toBe('id-20');});
it('native possible append mutation refreshes the snapshot while retaining its uncertain command',async()=>{const h=harness({result:{status:'uncertain',mutationStarted:true}});expect(await syncMissingSentRows(env,'actor','owner','khao-lak','lock','file',h.adapter,snapshot)).toEqual({changed:true,deferred:true});expect(h.adapter.read).toHaveBeenCalledOnce();expect(h.adapter.appendSentRow).toHaveBeenCalledOnce();expect(h.calls.at(-1)?.body.p_state).toBe('uncertain');});


it('uses a fresh revalidated source across one ordinary Khao Lak sync interval',async()=>{
 const job=candidate();job.sourceRow.sourceAt='2026-10-24T23:55:30Z';
 const h=harness({jobs:[job]});
 await syncMissingSentRows(env,'actor','owner','khao-lak','lock','file',h.adapter,snapshot);
 expect(h.calls.some(c=>c.name==='ar_tracker_append_begin')).toBe(true);
 expect(h.adapter.appendSentRow).toHaveBeenCalledOnce();
 expect(h.calls.at(-1)?.body.p_state).toBe('written');
});

it('defers when the revalidated source exceeds the Khao Lak limit at write admission',async()=>{
 const job=candidate();job.sourceRow.sourceAt='2026-10-24T23:51:30Z';
 const h=harness({jobs:[job]});
 const delegate=vi.mocked(backendRpc).getMockImplementation()!;
 vi.mocked(backendRpc).mockImplementation(async(e,name,body)=>{
  const result=await delegate(e,name,body);
  if(name==='ar_tracker_append_begin')vi.setSystemTime(new Date('2026-10-25T00:02:00Z'));
  return result;
 });
 await syncMissingSentRows(env,'actor','owner','khao-lak','lock','file',h.adapter,snapshot);
 expect(h.calls.some(c=>c.name==='ar_tracker_append_begin')).toBe(true);
 expect(h.adapter.appendSentRow).not.toHaveBeenCalled();
 expect(h.calls.at(-1)?.body).toMatchObject({p_state:'pending',p_receipt:{mutationStarted:false}});
});
