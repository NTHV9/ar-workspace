import {patchTrackerTransfers} from './workbook';
import {writeNativeTrackerTransfers} from './native';
import {validateTransferBatch,type TransferWrite,type TransferOutcome} from './transfer-model';
import {driveToken} from '../drive/oauth';
import {google,identity} from '../drive/provider';
import {boundedBytes,readJson} from '../drive/shared';
import type {RegionId} from '../../src/domain/hotels';
import type {TrackerAdapter,TrackerEnv,ProviderSnapshot,ProviderWrite} from './service';
import {prepareTrackerWorkbook,readTrackerSentRowContext,appendTrackerSentRows,validTrackerCredit,type TrackerCellChange,type TrackerSentSourceCell} from './workbook';
import {readNativeTracker,readNativeTrackerChangeHint,writeNativeTrackerBatch} from './native';
import {appendNativeTracker,readNativeAppendSheetId} from './append-native';
import type {SentAppendInput,SentAppendResult} from './append';
import type {TrackerWriteDiagnostic,TrackerWriteOutcome} from './write-diagnostics';

const XLSX='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',NATIVE='application/vnd.google-apps.spreadsheet';
const targets={phuket:{name:'Master_KAT_AR_Tracker_Phuket.xlsx',mime:XLSX},'khao-lak':{name:'Master_SAN_AR_Tracker',mime:NATIVE}} as const;
interface TrackerMetadata {id:string;name:string;mimeType:string;trashed:boolean;version:string;modifiedTime:string;md5Checksum?:string;sha256Checksum?:string;size?:string;capabilities?:{canDownload?:boolean;canEdit?:boolean;canModifyContent?:boolean}}
type CasEnv=TrackerEnv&{TRACKER_BLOB_CAS_ENABLED?:string};
function target(env:TrackerEnv,region:RegionId,fileId:string){
 const expected=targets[region],configured=region==='phuket'?env.REPORT_SHEET_PHUKET_ID:env.REPORT_SHEET_KHAOLAK_ID;
 if(!expected||typeof configured!=='string'||!/^[A-Za-z0-9_-]{20,200}$/.test(configured)||fileId!==configured)throw Error('tracker_target_conflict');return expected;
}
async function check(response:Response):Promise<Response>{
 if(response.status===401||response.status===403||response.status===404){await response.body?.cancel();throw Error('tracker_authorization_required');}
 if(!response.ok){await response.body?.cancel();throw Error('tracker_provider_unavailable');}return response;
}
async function access(env:TrackerEnv,owner:string){try{const token=await driveToken(env,owner);await identity(token);return token;}catch{throw Error('tracker_authorization_required');}}
async function metadata(token:string,region:RegionId,fileId:string,signal?:AbortSignal):Promise<TrackerMetadata>{
 const expected=targets[region];const q=new URLSearchParams({supportsAllDrives:'true',fields:'id,name,mimeType,trashed,version,modifiedTime,md5Checksum,sha256Checksum,size,capabilities(canDownload,canEdit,canModifyContent)'});
 const value=await readJson(await check(await google('https://www.googleapis.com/drive/v3/files/'+fileId+'?'+q,token,{signal})));
 if(value.id!==fileId||value.name!==expected.name||value.mimeType!==expected.mime||value.trashed!==false||typeof value.version!=='string'||!/^\d+$/.test(value.version)||typeof value.modifiedTime!=='string')throw Error('tracker_target_conflict');
 if((value.capabilities as {canDownload?:boolean}|undefined)?.canDownload!==true)throw Error('tracker_authorization_required');return value as unknown as TrackerMetadata;
}
async function digest(bytes:Uint8Array){const sum=await crypto.subtle.digest('SHA-256',bytes as BufferSource);return [...new Uint8Array(sum)].map(b=>b.toString(16).padStart(2,'0')).join('');}
function strongEtag(value:unknown):value is string{return typeof value==='string'&&/^"[\x21\x23-\x7e]{1,500}"$/.test(value);}
async function v2(token:string,fileId:string,method:'GET'|'PUT',init:RequestInit={}):Promise<Response>{
 const path=method==='GET'?'https://www.googleapis.com/drive/v2/files/':'https://www.googleapis.com/upload/drive/v2/files/';
 const query=method==='GET'?new URLSearchParams({fields:'id,title,mimeType,etag',supportsAllDrives:'true'}):new URLSearchParams({uploadType:'media',supportsAllDrives:'true'});
 return fetch(path+fileId+'?'+query,{...init,method,headers:{...Object.fromEntries(new Headers(init.headers)),Authorization:'Bearer '+token},redirect:'manual',signal:init.signal?AbortSignal.any([init.signal,AbortSignal.timeout(90000)]):AbortSignal.timeout(90000)});
}
async function etag(token:string,region:RegionId,fileId:string,signal?:AbortSignal):Promise<string|null>{
 const response=await check(await v2(token,fileId,'GET',{signal}));const value=await readJson(response),expected=targets[region];
 if(value.id!==fileId||value.title!==expected.name||value.mimeType!==expected.mime)throw Error('tracker_target_conflict');return strongEtag(value.etag)?value.etag:null;
}
async function readStable(token:string,region:RegionId,fileId:string,signal?:AbortSignal){
 for(let attempt=0;attempt<2;attempt++){
  const before=await metadata(token,region,fileId,signal),head=await etag(token,region,fileId,signal),expected=targets[region];
  const url='https://www.googleapis.com/drive/v3/files/'+fileId+(expected.mime===XLSX?'?alt=media&supportsAllDrives=true':'/export?'+new URLSearchParams({mimeType:XLSX}));
  const bytes=await boundedBytes(await check(await google(url,token,{signal})),8*1024*1024),confirmedHead=await etag(token,region,fileId,signal),after=await metadata(token,region,fileId,signal);
  if(before.version!==after.version||before.modifiedTime!==after.modifiedTime||before.md5Checksum!==after.md5Checksum||head!==confirmedHead)continue;
  if(expected.mime===XLSX&&before.size!==String(bytes.length))throw Error('tracker_provider_unavailable');
  if(expected.mime===XLSX&&before.sha256Checksum&&before.sha256Checksum!==await digest(bytes))throw Error('tracker_provider_unavailable');
  const prepared=prepareTrackerWorkbook(bytes,region);
  return {bytes,prepared,parsed:prepared.snapshot,metadata:after,etag:head,version:head?'v2:'+head:'v3:'+after.version+':'+await digest(bytes)};
 }
 throw Error('tracker_snapshot_changed');
}
export async function readTrackerWorkbook(env:TrackerEnv,owner:string,region:RegionId,fileId:string):Promise<ProviderSnapshot>{
 target(env,region,fileId);const token=await access(env,owner);
 if(region==='khao-lak'&&env.TRACKER_NATIVE_BEST_EFFORT_ENABLED==='true'){const meta=await metadata(token,region,fileId),snapshot=await readNativeTracker(token,fileId,env.TRACKER_TRANSFER_IDENTITY_ENABLED==='true');if(meta.capabilities?.canEdit!==true||meta.capabilities?.canModifyContent!==true)snapshot.capabilities.writeAssurance='held';return snapshot;}
 const snapshot=await readStable(token,region,fileId);
 return {version:snapshot.version,rows:snapshot.parsed.rows,schemaFingerprint:snapshot.parsed.schemaFingerprint,...(env.TRACKER_TRANSFER_IDENTITY_ENABLED==='true'?{transferGroupsCorrect:snapshot.prepared.groupsCorrect()}:{}),
  capabilities:{conditionalWrite:region==='phuket'&&(env as CasEnv).TRACKER_BLOB_CAS_ENABLED==='true'&&snapshot.etag&&snapshot.metadata.capabilities?.canEdit===true&&snapshot.metadata.capabilities?.canModifyContent===true?'proven':'unverified',writeAssurance:region==='phuket'&&(env as CasEnv).TRACKER_BLOB_CAS_ENABLED==='true'&&snapshot.etag&&snapshot.metadata.capabilities?.canEdit===true&&snapshot.metadata.capabilities?.canModifyContent===true?'cas':'held'}};
}
/** A change hint only. The normal adapter still rereads and validates all
 * content/identity before committing any business facts or provider writes. */
export async function readTrackerFileVersion(env:TrackerEnv,owner:string,region:RegionId,fileId:string):Promise<string>{
 target(env,region,fileId);const token=await access(env,owner);
 const observed=await metadata(token,region,fileId);
 // Drive versions for native documents can lag committed cell edits. Read a
 // bounded primitive-value projection for a hint; the full adapter remains the
 // sole source of validated facts. No change token is assumed monotonic.
 if(region==='khao-lak')try{return await readNativeTrackerChangeHint(token,fileId);}catch(error){if(!(error instanceof Error)||error.message!=='tracker_native_hint_too_large')throw error;}
 return observed.version;
}
/** Version comparisons are observations, never atomic authorization. v3 If-Match
 * was ignored by the live synthetic probe; native conditional writes remain
 * unproven. Preserve a visible conflict hold rather than overwrite a collaborator. */
export async function writeTrackerCells(env:TrackerEnv,owner:string,region:RegionId,fileId:string,input:ProviderWrite):Promise<TrackerWriteOutcome>{
 return writeTrackerBatch(env,owner,region,fileId,[input]);
}
export async function writeTrackerBatch(env:TrackerEnv,owner:string,region:RegionId,fileId:string,inputs:readonly ProviderWrite[]):Promise<TrackerWriteOutcome>{
 target(env,region,fileId);
 if(region==='khao-lak'&&env.TRACKER_NATIVE_BEST_EFFORT_ENABLED==='true'){const token=await access(env,owner),meta=await metadata(token,region,fileId);if(meta.capabilities?.canEdit!==true||meta.capabilities?.canModifyContent!==true)return {status:'conflict'};return writeNativeTrackerBatch(token,fileId,inputs);}
 if(region!=='phuket')return {status:'conflict'};
 const outcome=(status:'conflict'|'uncertain',code:TrackerWriteDiagnostic['code'],mutationStarted:boolean,upstreamStatus?:number,version?:string):TrackerWriteOutcome=>({status,...version!==undefined?{version}:{},diagnostic:{code,mutationStarted,...upstreamStatus!==undefined?{upstreamStatus}:{}}});
 if((env as CasEnv).TRACKER_BLOB_CAS_ENABLED!=='true')return outcome('conflict','cas_disabled',false);
 if(!inputs.length||inputs.length>100||inputs.reduce((sum,input)=>sum+input.changes.length,0)>300)throw Error('tracker_batch_limit');
 if(inputs.some(input=>!input.changes.length||input.changes.some(c=>c.field==='S'?c.expected!==null||!validTrackerCredit(c.value):!['R','U','V','W'].includes(c.field)||typeof c.value!=='string')))throw Error('tracker_patch_forbidden');
 const token=await access(env,owner),current=await readStable(token,region,fileId);
 if(!current.etag)return outcome('conflict','missing_etag',false);
 if(current.metadata.capabilities?.canEdit!==true||current.metadata.capabilities?.canModifyContent!==true)return outcome('conflict','not_editable',false);
 if(inputs.some(input=>input.version!==current.version))return outcome('conflict','snapshot_changed',false);
 let bytes:Uint8Array;
 try{bytes=current.prepared.patchBatch(inputs.map(input=>({rowKey:input.rowKey,expectedIdentity:{...input.expectedIdentity,folioNo:input.expectedIdentity.folio},changes:input.changes as TrackerCellChange[]})));}catch(error){
  const reasons=new Map<string,TrackerWriteDiagnostic['code']>([['tracker_identity_conflict','row_identity_changed'],['tracker_cell_conflict','cell_preimage_changed'],['tracker_formula_or_missing_cell','formula_or_missing_cell'],['tracker_cell_metadata_unsupported','cell_metadata_unsupported'],['tracker_signed_workbook_unsupported','signed_workbook']]);
  return outcome('conflict',reasons.get(error instanceof Error?error.message:'')??'patch_rejected',false);
 }
 let response:Response;
 try{response=await v2(token,fileId,'PUT',{headers:{'If-Match':current.etag,'Content-Type':XLSX},body:bytes as BodyInit});}catch{return outcome('uncertain','upload_transport_unknown',true);}
 if(response.status===412){await response.body?.cancel();return outcome('conflict','cas_412',true,412);}
 if(!response.ok){await response.body?.cancel();return outcome('uncertain','upload_http_unknown',true,response.status);}await response.body?.cancel();
 // Drive may briefly serve stale metadata or fail a read after accepting the
 // conditional upload. Only retry GETs, within a separate confirmation budget.
 const confirmationSignal=AbortSignal.timeout(12000),expectedDigest=await digest(bytes);
 for(const delay of [0,250,750]){
  if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
  if(confirmationSignal.aborted)break;
  try{
   const confirmed=await readStable(token,region,fileId,confirmationSignal);
   if(await digest(confirmed.bytes)===expectedDigest)return {status:'written',version:confirmed.version};
   // A stable new version containing other bytes may belong to a collaborator.
   if(confirmed.version!==current.version)return outcome('conflict','readback_changed',true,undefined,confirmed.version);
  }catch(error){
   const retryable=error instanceof TypeError||error instanceof Error&&['tracker_snapshot_changed','tracker_provider_unavailable'].includes(error.message);
   if(!retryable)break;
  }
 }
 return outcome('uncertain','readback_unavailable',true);
}
/** Appending is separate from date writeback: an existing identity is never
 * modified, including a deliberately blank date or a changed staff formula. */
export async function appendSentTrackerRow(env:TrackerEnv,owner:string,region:RegionId,fileId:string,input:SentAppendInput):Promise<SentAppendResult>{
 target(env,region,fileId);if(env.TRACKER_SENT_ROW_APPEND_ENABLED!=='true')return {status:'conflict',mutationStarted:false};
 let started=false;
 try{
  const token=await access(env,owner);
  if(region==='khao-lak'){
   if(env.TRACKER_NATIVE_BEST_EFFORT_ENABLED!=='true')return {status:'conflict',mutationStarted:false};
   const meta=await metadata(token,region,fileId);if(meta.capabilities?.canEdit!==true||meta.capabilities?.canModifyContent!==true)return {status:'conflict',mutationStarted:false};
   const gid=await readNativeAppendSheetId(token,fileId);
   return appendNativeTracker(token,fileId,{sheetId:gid,sheetTitle:'ลูกหนี้ เขาหลัก',metadataId:input.plan.metadataId,rowKey:input.plan.rowKey,identity:input.identity,values:input.plan.values,priorUncertain:input.priorUncertain});
  }
  if(env.TRACKER_BLOB_CAS_ENABLED!=='true')return {status:'conflict',mutationStarted:false};
  const current=await readStable(token,region,fileId);if(!current.etag||current.metadata.capabilities?.canEdit!==true||current.metadata.capabilities?.canModifyContent!==true)return {status:'conflict',mutationStarted:false};
  const identityKey=(i:{hotel:string;accountNo:string;invoiceNo:string;folioNo?:string|null;transactionDate?:string|null})=>JSON.stringify([i.hotel,i.accountNo,i.invoiceNo,i.folioNo??null,i.transactionDate??null]);
  const context=readTrackerSentRowContext(current.bytes,region),matches=context.rows.filter(r=>identityKey(r.identity)===identityKey(input.identity));
  if(matches.length>1||context.rows.some(r=>r.rowKey===input.plan.rowKey&&identityKey(r.identity)!==identityKey(input.identity)))return {status:'conflict',mutationStarted:false};
  const written=(bytes:Uint8Array):boolean=>{
   const rows=prepareTrackerWorkbook(bytes,region).snapshot.rows.filter(r=>identityKey({...r,folioNo:r.folioNo??r.folio})===identityKey(input.identity));
   return rows.length===1&&rows[0].rowKey===input.plan.rowKey&&(['R','U','V','W'] as const).every((field,index)=>rows[0].fields[field]===input.plan.values[[17,20,21,22][index]]);
  };
  if(matches.length===1)return {status:input.priorUncertain&&written(current.bytes)?'written':'exists',identityMatched:true,mutationStarted:false,version:current.version};
  if(input.priorUncertain)return {status:'uncertain',mutationStarted:false,version:current.version};
  const dates=new Set([6,17,19,20,21,22,23,29,30]);
  const cells=input.plan.values.map((value,index):string|number|null|TrackerSentSourceCell=>{
   if(value!==null&&typeof value==='object')return {value:value.formula,formula:true};
   if(typeof value==='boolean')throw Error('tracker_append_invalid');
   return dates.has(index)&&typeof value==='string'&&value!==''?{value,date:true}:value;
  });
  const bytes=appendTrackerSentRows(current.bytes,region,[{rowKey:input.plan.rowKey,identity:input.identity,values33:cells}]);
  let response:Response|undefined;started=true;
  try{response=await v2(token,fileId,'PUT',{headers:{'If-Match':current.etag,'Content-Type':XLSX},body:bytes as BodyInit});}catch{/* Readback can acknowledge a lost response without another upload. */}
  if(response&&[412,429].includes(response.status)){await response.body?.cancel();return {status:'uncertain',mutationStarted:true,retrySafe:true,rejectedStatus:response.status,version:current.version};}
  await response?.body?.cancel();
  try{const after=await readStable(token,region,fileId);if(written(after.bytes))return {status:'written',identityMatched:true,mutationStarted:true,version:after.version};
   const observed=readTrackerSentRowContext(after.bytes,region).rows.filter(r=>identityKey(r.identity)===identityKey(input.identity));
   if(observed.length===1)return {status:'exists',identityMatched:true,mutationStarted:true,version:after.version};
  }catch{/* The durable append command remains uncertain; never retry blindly. */}
  return {status:'uncertain',mutationStarted:true};
 }catch{return {status:'uncertain',mutationStarted:started,...(!started?{retrySafe:true}:{})};}
}
export const trackerAdapter:TrackerAdapter={writeTransfers:writeTrackerTransfers,read:readTrackerWorkbook,write:writeTrackerCells,writeBatch:writeTrackerBatch,appendSentRow:appendSentTrackerRow};

export async function writeTrackerTransfers(env:TrackerEnv,owner:string,region:RegionId,fileId:string,inputs:readonly TransferWrite[]):Promise<TransferOutcome>{
 target(env,region,fileId);
 if(env.TRACKER_TRANSFER_IDENTITY_ENABLED!=='true')return {status:'conflict',mutationStarted:false};
 const token=await access(env,owner);
 if(region==='khao-lak'){
  if(env.TRACKER_NATIVE_BEST_EFFORT_ENABLED!=='true')return {status:'conflict',mutationStarted:false};
  const meta=await metadata(token,region,fileId);
  if(meta.capabilities?.canEdit!==true||meta.capabilities?.canModifyContent!==true)return {status:'conflict',mutationStarted:false};
  return writeNativeTrackerTransfers(token,fileId,inputs);
 }
 if(env.TRACKER_BLOB_CAS_ENABLED!=='true')return {status:'conflict',mutationStarted:false};
 const current=await readStable(token,region,fileId);
 if(!current.etag||current.metadata.capabilities?.canEdit!==true||current.metadata.capabilities?.canModifyContent!==true||inputs.some(i=>i.version!==current.version))return {status:'conflict',mutationStarted:false};
 let bytes:Uint8Array;
 try{validateTransferBatch({...current.parsed,version:current.version,capabilities:{conditionalWrite:'proven'}},inputs);bytes=patchTrackerTransfers(current.bytes,region,inputs);}catch{return {status:'conflict',mutationStarted:false};}
 let response:Response;
 try{response=await v2(token,fileId,'PUT',{headers:{'If-Match':current.etag,'Content-Type':XLSX},body:bytes as BodyInit});}catch{return {status:'uncertain',mutationStarted:true};}
 if(!response.ok){const rejected=[400,401,403,404,412,429].includes(response.status);await response.body?.cancel();return {status:rejected?'conflict':'uncertain',mutationStarted:!rejected};}
 await response.body?.cancel();
 try{const after=await readStable(token,region,fileId);return {status:await digest(after.bytes)===await digest(bytes)?'written':'uncertain',mutationStarted:true,version:after.version};}
 catch{return {status:'uncertain',mutationStarted:true};}
}
