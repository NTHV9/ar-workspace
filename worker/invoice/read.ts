import {galaPackageTitle} from './seasonal-gala';
import {readDirectZeroTaxEvidence} from './direct-zero-tax';
import {readEmbeddedGenerateEvidence} from './embedded-generate-read';
import {currentArTaxSource,refreshCurrentArRules} from './current-ar-tax';
import {canonical} from './ar-tax';
import {nativeTaxReport} from './tax-report-profile';
import {readArTaxEvidence,readNativeInvoiceTaxControls,financialPostingFingerprint,type ArTaxReader} from './ar-tax-read';
import {accountWithAddressee} from '../documents/addressee';
import {OperaError,type OperaReader} from '../opera/client';
import {historicalFolioSelector,nativeFolioSelector,type DocumentInvoice} from '../documents/native-invoice';
import {amountCents} from '../opera/normalize';
import {readScopedInvoiceHistory} from '../opera/printed-invoices';
import {collectPages} from '../opera/pagination';
import {invoiceModel,invoiceTaxEntries,record,type InvoicePacket} from './model';
type Reader=Pick<OperaReader,'account'|'invoiceHistory'|'reservationFolios'|'financialTransactionDetail'|'invoicePostings'|'invoicePostingBreakdown'|'invoiceTransactionDetails'|'invoiceReservation'>&Partial<Pick<OperaReader,'accountsByNumber'|'profile'|'folioReport'|'folioTypeName'|'invoiceTransactionCodeRules'|'invoiceChargeSimulation'>>;
const fail=():never=>{throw Error('document_source_changed');};
const list=(value:unknown)=>{if(!Array.isArray(value))return fail();return value.map(record);};
export async function readInvoicePacket(reader:Reader,manifest:DocumentInvoice,qualifyArTax=false,onRenderStart:()=>void=()=>{}):Promise<InvoicePacket>{
 if(!manifest.invoice_no)throw Error('document_invoice_selector_missing');
 const account=record(record(await reader.account(manifest.account_id)).accountDetails);if(account.hotelId!==manifest.hotel||record(account.accountId).id!==manifest.account_id)fail();
 let selected=list(account.invoices).filter(i=>String(i.transactionNo)===manifest.id);
 if(!selected.length){const history=await readScopedInvoiceHistory(reader,manifest.hotel,manifest.account_id,[manifest.invoice_no]);selected=history.filter(i=>String(i.transactionNo)===manifest.id&&i.printed===true);}
 if(selected.length!==1)fail();const current=selected[0];
 if(String(current.invoiceNo)!==manifest.invoice_no||amountCents(current.balance,'THB')!==Math.round(manifest.open*100))fail();
 if(!manifest.reservation_id||!manifest.folio_date||!manifest.folio_no)throw Error(current.invoiceType==='Credit'&&!current.folioNo&&!record(current.reservationId??{}).id?'document_credit_without_folio':'document_invoice_selector_missing');
 const valid=(i:Record<string,unknown>)=>String(i.transactionNo)===manifest.id&&String(i.invoiceNo)===manifest.invoice_no&&String(i.folioNo)===manifest.folio_no&&amountCents(i.balance,'THB')===Math.round(manifest.open*100)&&i.folioDate===manifest.folio_date&&i.parentInvoiceNo==null;
 if(!valid(current)||record(current.reservationId).id!==manifest.reservation_id)fail();
 const scope={hotel:manifest.hotel as Parameters<OperaReader['financialTransactionDetail']>[0]['hotel'],accountId:manifest.account_id,transactionId:manifest.id};
 // These selectors depend only on the already-validated AR identity. Drain all
 // three reads on failure; balance/posting/tax checks and the final fence stay.
 const reads=await Promise.allSettled([reader.reservationFolios(manifest.reservation_id,manifest.folio_date,true),reader.financialTransactionDetail(scope),reader.invoiceReservation(manifest.reservation_id)]);
 const [historical,rawDetail,rawHeader]=reads.map(result=>{if(result.status==='rejected')throw result.reason;return result.value;});
 const window=historicalFolioSelector(historical,manifest),folioInfo=record(record(historical).reservationFolioInformation),reservation=folioInfo.reservationInfo;
 const detail=record(rawDetail),accounts=list(detail.details);if(accounts.length!==1||accounts[0].hotelId!==manifest.hotel||record(accounts[0].accountId).id!==manifest.account_id)fail();
 const invoices=list(accounts[0].invoices).filter(i=>String(i.transactionNo)===manifest.id);if(invoices.length!==1||!valid(invoices[0]))fail();const invoice=invoices[0];
 if(typeof invoice.internalFolioWindowID!=='string')fail();
 const header=record(record(rawHeader).reservations),reservations=list(header.reservation);
 if(reservations.length!==1||header.hasMore===true||reservations[0].hotelId!==manifest.hotel||!list(reservations[0].reservationIdList).some(r=>r.type==='Reservation'&&String(r.id)===manifest.reservation_id))fail();
 const customReference=reservations[0].customReference;if(customReference!=null&&typeof customReference!=='string')throw Error('document_invoice_header_invalid');
 const postings=record(await reader.invoicePostings({...scope,invoiceNo:manifest.invoice_no,folioNo:manifest.folio_no,internalFolioWindowId:invoice.internalFolioWindowID as string})),postingRows=list(postings.invoicePostingsDetails);if(!postingRows.length||postingRows.length>=4000)throw Error('document_invoice_postings_incomplete');
 const dates=postingRows.map(p=>String(p.transactionDate)).sort(),endDate=dates.at(-1)!>manifest.folio_date?dates.at(-1)!:manifest.folio_date;
 const taxRows:Record<string,unknown>[]=[],taxIds=new Set<string>();
 const day=(s:string)=>/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
 if(!dates.every(day)||!day(endDate))throw Error('document_invoice_date_invalid');
 const addDays=(s:string,n:number)=>new Date(Date.parse(s+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
 const readTaxWindow=async(start:string,end:string):Promise<Record<string,unknown>[]>=>{
  const page=async(offset:number,limit:number)=>{const raw=record(await reader.invoicePostingBreakdown(manifest.reservation_id!,window,start,end,offset,limit));const entries=list(raw.financialPostings);if(raw.offset!==offset||raw.limit!==limit||!Number.isSafeInteger(raw.totalResults)||typeof raw.hasMore!=='boolean')throw Error('document_invoice_pagination_changed');return {rows:entries,offset,hasMore:raw.hasMore,totalResults:raw.totalResults as number,count:raw.count as number|undefined,nextOffset:offset+limit};};
  const first=await page(0,50),selectedDates=[...new Set(dates.filter(d=>d>=start&&d<=end))];
  if(first.hasMore&&selectedDates.length>1){
   const middle=selectedDates[Math.floor(selectedDates.length/2)-1];
   const left=await readTaxWindow(start,middle),right=await readTaxWindow(addDays(middle,1),end);
   if(left.length+right.length!==first.totalResults)throw Error('document_invoice_pagination_changed');
   return [...left,...right];
  }
  return collectPages((offset,limit)=>offset===0?Promise.resolve(first):page(offset,limit),e=>String(record(e.posting).transactionNo),50);
 };
 // OPERA limits this endpoint to 30 days. Each inclusive window is fully
 // paginated, then identities are checked across the non-overlapping windows.
 for(let start=dates[0];start<=endDate;){
  const end=addDays(start,29)<endDate?addDays(start,29):endDate;
  const batch=await readTaxWindow(start,end);
  for(const row of batch){const key=String(record(row.posting).transactionNo);if(taxIds.has(key))throw new OperaError('duplicate_member');taxIds.add(key);taxRows.push(row);}
  if(end===endDate)break;start=addDays(end,1);
 }
 const selectedIds=new Set(postingRows.map(p=>String(p.transactionNo))),taxByCode=new Map<string,string>();
 const packageIds=new Set(taxRows.map(e=>record(e.posting)).filter(p=>selectedIds.has(String(p.transactionNo))&&p.transactionType==='Wrapper').map(p=>String(p.referencePackageTransactionNo)));
 for(const e of taxRows){const p=record(e.posting);if(!selectedIds.has(String(p.transactionNo))&&!(p.transactionType!=='Wrapper'&&packageIds.has(String(p.referencePackageTransactionNo))))continue;if(!e.postingBreakdown)continue;
  // Resolve the member's own description in the existing batched lookup. A
  // wrapper's name alone cannot establish what is included in its room rate.
  if(p.transactionType==='Revenue'&&!selectedIds.has(String(p.transactionNo))&&galaPackageTitle(manifest.hotel,p.transactionCode))
   taxByCode.set(String(p.transactionCode),String(p.transactionNo));
  for(const t of invoiceTaxEntries(record(e.postingBreakdown)))taxByCode.set(String(t.transactionCode),String(t.transactionNo));
 }
 const taxCodes:unknown[]=[];const ids=[...taxByCode.values()];for(let offset=0;offset<ids.length;offset+=40){const details=record(await reader.invoiceTransactionDetails(ids.slice(offset,offset+40)));taxCodes.push(...list(details.trxCodesInfo));}
 const uniqueCodes=[...new Map(taxCodes.map(record).map(c=>[String(c.hotelId)+':'+String(c.transactionCode),c])).values()];
 const missingIds=[...selectedIds].filter(id=>!taxIds.has(id)),arDetails:NonNullable<InvoicePacket['arDetails']>=[];
 // Direct AR adjustments need not appear in the reservation's net/VAT ledger.
 // Read their exact transaction identities, including all generated postings;
 // the model independently checks account/invoice/folio, amounts and tax facts.
 for(let offset=0;offset<missingIds.length;offset+=40){const ids=missingIds.slice(offset,offset+40);arDetails.push({ids,response:await reader.invoiceTransactionDetails(ids)});}
 let arTax:Pick<InvoicePacket,'arTransfer'|'arSimulations'|'arPostedGenerates'|'nativeTaxControls'>={};
 if(qualifyArTax&&arDetails.length&&nativeTaxReport(manifest.hotel)&&reader.folioReport&&reader.folioTypeName&&reader.invoiceTransactionCodeRules&&reader.invoiceChargeSimulation){
  let ambiguousNative=false;
  try{nativeFolioSelector(historical,manifest);}catch(error){if(error instanceof OperaError&&error.stage==='folio_window_ambiguous')ambiguousNative=true;else throw error;}
  if(ambiguousNative){
   // Only an ambiguous native selector invokes this alternative. Network/auth,
   // source changes and invalid native PDFs never trigger a weaker fallback.
   const before=structuredClone(currentArTaxSource({manifest,account,invoice,postings,taxRows,taxCodes:uniqueCodes,arDetails}));
   const evidence=await readArTaxEvidence(reader as Reader&ArTaxReader,manifest,account,invoice,postings,arDetails,onRenderStart,true);
   const reads=await Promise.allSettled([readInvoicePacket(reader,manifest,false),refreshCurrentArRules(evidence.arSimulations,code=>reader.invoiceTransactionCodeRules!(code))] as const);
   if(reads[0].status==='rejected')throw reads[0].reason;if(reads[1].status==='rejected')throw reads[1].reason;
   const fresh=reads[0].value,after=structuredClone(currentArTaxSource(fresh));if(canonical(before)!==canonical(after))throw Error('document_source_changed');
   const qualified:InvoicePacket={...fresh,arSimulations:reads[1].value,currentArTaxProof:{version:1,sourceBefore:before,sourceAfter:after}};
   invoiceModel(qualified);return qualified;
  }
  arTax=await readArTaxEvidence(reader as Reader&ArTaxReader,manifest,account,invoice,postings,arDetails,onRenderStart);
  const finalPostings=await reader.invoicePostings({...scope,invoiceNo:manifest.invoice_no,folioNo:manifest.folio_no,internalFolioWindowId:invoice.internalFolioWindowID as string});
  if(financialPostingFingerprint(finalPostings)!==financialPostingFingerprint(postings))throw Error('document_source_changed');
 }
 // Recheck the AR balance after the slower postings/tax reads to fence a payment
 // or adjustment arriving during preparation; accounting records remain read-only.
 // Reuse the exact linked-profile response already checked for the AR
 // stationery. Consume its tax identity only after those scope checks pass;
 // this adds no second lookup and never uses another folio payee's profile.
 let stationeryProfile:unknown;const readProfile=reader.profile?.bind(reader);
 const addressedAccount=await accountWithAddressee(readProfile?{profile:async profileId=>{const response=await readProfile(profileId);stationeryProfile=response;return response;}}:{},manifest.hotel,manifest.account_id,account);
 const linkedTaxInfo=stationeryProfile===undefined?undefined:record(record(stationeryProfile).profileDetails).taxInfo;
 const linkedTaxNumber=linkedTaxInfo==null?undefined:record(linkedTaxInfo).tax1No;
 if(linkedTaxNumber!=null&&typeof linkedTaxNumber!=='string')throw Error('document_invoice_header_invalid');
 const ending=list(record(await reader.financialTransactionDetail(scope)).details);if(ending.length!==1||ending[0].hotelId!==manifest.hotel||record(ending[0].accountId).id!==manifest.account_id)fail();const last=list(ending[0].invoices).filter(i=>String(i.transactionNo)===manifest.id);if(last.length!==1||!valid(last[0])||amountCents(last[0].amount,'THB')!==amountCents(invoice.amount,'THB'))fail();
 const profileId=account.profileId&&record(account.profileId).id;
 const payeeWindow=Array.isArray(folioInfo.folioWindows)?list(folioInfo.folioWindows).find(w=>w.folioWindowNo===window&&w.internalFolioWindowID===invoice.internalFolioWindowID):undefined;
 const payee=payeeWindow?.payeeInfo?record(payeeWindow.payeeInfo):undefined;
 const folioPayeeTaxNumber=profileId&&payee?.payeeId&&record(payee.payeeId).id===profileId&&typeof payee.payeeTaxNumber==='string'?payee.payeeTaxNumber:undefined;
 const payeeTaxNumber=folioPayeeTaxNumber?.trim()||(typeof linkedTaxNumber==='string'?linkedTaxNumber.trim():undefined);
 return {...arTax,manifest,account:addressedAccount,invoice,reservation,postings,taxRows,taxCodes:uniqueCodes,arDetails,payeeTaxNumber,customReference:customReference as string|undefined};
}
export async function readInvoiceModel(reader:Reader,manifest:DocumentInvoice,now?:Date,onRenderStart:()=>void=()=>{}){
 let packet:InvoicePacket|undefined,printStarted=false;
 for(let attempt=0;attempt<3;attempt++){
  try{packet=await readInvoicePacket(reader,manifest,true,()=>{printStarted=true;onRenderStart();});break;}
  catch(error){
   // A paginated OPERA read can overlap or change while it is being read. Start
   // from the account again; never deduplicate, merge attempts, or retry rendering.
   const unstable=error instanceof OperaError&&['duplicate_member','pagination_changed','pagination_incomplete'].includes(error.code)||error instanceof Error&&error.message==='document_invoice_pagination_changed';
   if(!unstable||printStarted)throw error;
   if(attempt===2)throw Error('document_invoice_source_unstable',{cause:error});
  }
 }
 if(!packet)throw Error('document_invoice_source_unstable');
 packet=await readDirectZeroTaxEvidence(packet,reader.invoiceTransactionCodeRules?.bind(reader),()=>readInvoicePacket(reader,manifest),reader.invoiceChargeSimulation?.bind(reader),reader.folioReport&&reader.folioTypeName?()=>readNativeInvoiceTaxControls(reader as Reader&Pick<ArTaxReader,'folioReport'|'folioTypeName'>,manifest,onRenderStart):undefined);
 try{return invoiceModel(packet,now);}catch(error){
  // Only tax-base/service classification can request this independent proof. Identity,
  // coverage, duplicate and monetary mismatches retain their original failures.
  if(error instanceof Error&&error.message==='document_invoice_tax_code_unsupported'&&!packet.nativeTaxControls&&reader.invoiceTransactionCodeRules){
   const qualified=await readEmbeddedGenerateEvidence(packet,code=>reader.invoiceTransactionCodeRules!(code),()=>readInvoicePacket(reader,manifest),reader.invoiceChargeSimulation?(code,amount)=>reader.invoiceChargeSimulation!(code,amount):undefined);
   if(qualified)return invoiceModel({...qualified,directZeroTaxProof:packet.directZeroTaxProof},now);
  }
  if(!(error instanceof Error)||!['document_invoice_tax_rate_unsupported','document_invoice_tax_code_unsupported'].includes(error.message)||packet.nativeTaxControls||!reader.folioReport||!reader.folioTypeName)throw error;
  const nativeTaxControls=await readNativeInvoiceTaxControls(reader as Reader&Pick<ArTaxReader,'folioReport'|'folioTypeName'>,manifest,onRenderStart);
  const invoice=record(packet.invoice),scope={hotel:manifest.hotel as Parameters<OperaReader['financialTransactionDetail']>[0]['hotel'],accountId:manifest.account_id,transactionId:manifest.id};
  const postings=await reader.invoicePostings({...scope,invoiceNo:manifest.invoice_no!,folioNo:manifest.folio_no!,internalFolioWindowId:String(invoice.internalFolioWindowID)});
  if(financialPostingFingerprint(postings)!==financialPostingFingerprint(packet.postings))fail();
  const ending=list(record(await reader.financialTransactionDetail(scope)).details);if(ending.length!==1||ending[0].hotelId!==manifest.hotel||record(ending[0].accountId).id!==manifest.account_id)fail();
  const current=list(ending[0].invoices).filter(i=>String(i.transactionNo)===manifest.id);
  if(current.length!==1||String(current[0].invoiceNo)!==manifest.invoice_no||String(current[0].folioNo)!==manifest.folio_no||current[0].folioDate!==manifest.folio_date||current[0].parentInvoiceNo!=null||current[0].reservationId!=null&&String(record(current[0].reservationId).id)!==manifest.reservation_id||current[0].internalFolioWindowID!==invoice.internalFolioWindowID||amountCents(current[0].amount,'THB')!==amountCents(invoice.amount,'THB')||amountCents(current[0].balance,'THB')!==Math.round(manifest.open*100))fail();
  return invoiceModel({...packet,nativeTaxControls},now);
 }
}
