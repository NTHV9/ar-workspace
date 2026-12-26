import {abs,CENT,precise,rounded,postedVatTolerance} from './money-precision';
import {galaPackageTitle,isSeasonalGalaCharge} from './seasonal-gala';
import type {InvoiceLine,InvoiceModel} from './types';

type Row = Record<string, unknown>;
const fail = ():never => {throw Error('document_invoice_display_invalid');};
const record = (v:unknown):Row => v && typeof v==='object' && !Array.isArray(v) ? v as Row : fail();

export interface GalaDinnerSplit {
  sourceId:string;
  componentId:string;
  date:string;
  sourceDebit:number;
  galaDebit:number;
}

// Called only after the normal invoice proofs. An attached package must be a
// separate Revenue posting owned by this exact Accommodation wrapper. Neither
// a matching night nor a difference between room rates is evidence of a Gala.
export function galaDinnerSplits(
  model:InvoiceModel, roots:ReadonlyMap<string,Row>, packages:ReadonlyMap<string,Row[]>,
  selected:ReadonlySet<string>, definitions:Row[]
):GalaDinnerSplit[] {
  const splits:GalaDinnerSplit[]=[];
  const wrapperCode=['KAT','TSK'].includes(model.hotel)?'7500':'7000';
  for(const line of model.lines){
    const entry=roots.get(line.id);
    if(!entry)continue;
    const root=record(entry.posting);
    if(root.transactionType!=='Wrapper'||root.transactionCode!==wrapperCode||line.credit||line.debit<=0)continue;
    const children=packages.get(String(root.referencePackageTransactionNo))??[];
    const charges=new Map<Row,Row>();
    for(const child of children){
      const p=record(child.posting),title=galaPackageTitle(model.hotel,p.transactionCode);
      if(!title||p.transactionType!=='Revenue')continue;
      const matches=definitions.filter(c=>c.hotelId===model.hotel&&c.transactionCode===p.transactionCode);
      if(matches.length===1&&matches[0].transactionGroup==='F&B'&&typeof matches[0].description==='string'&&
        title.test(matches[0].description.trim().replace(/\s+/g,' ')))charges.set(child,matches[0]);
    }
    if(!charges.size)continue;
    if(!Number.isSafeInteger(root.folioWindowNo)||Number(root.folioWindowNo)<1||
       children.filter(c=>record(c.posting).transactionType==='Wrapper').length!==1)return fail();
    let total=0n,gala=0n,room=false,componentId='';
    for(const child of children){
      if(child===entry)continue;
      const p=record(child.posting);
      if(p.transactionType!=='Revenue'||selected.has(String(p.transactionNo))||
         p.transactionDate!==root.transactionDate||p.folioWindowNo!==root.folioWindowNo||
         p.hotelId!==model.hotel||String(p.folioNo)!==model.folio||
         String(record(record(p.guestInfo).reservationId).id)!==String(record(record(root.guestInfo).reservationId).id))return fail();
      const breakdown=record(child.postingBreakdown),gross=precise(breakdown.grossAmount);
      total+=gross;
      if((p.transactionCode==='1000'||model.hotel==='KAT'&&p.transactionCode==='21000')&&gross>0n)room=true;
      const definition=charges.get(child);
      if(!definition)continue;
      componentId ||= String(p.transactionNo);
      if(p.referenceTransactionNo!==undefined||p.paidOut===true||p.deferredTax===true||
         p.creditAmount!==undefined||gross<=0n||precise(p.postedAmount)!==gross||precise(p.debitAmount)!==gross)return fail();
      // A wrapper can carry its own tax proof. Do not let that older path
      // admit a new Gala exception after the approved event.
      const taxes=Array.isArray(breakdown.taxes)?breakdown.taxes.map(record):[];
      const vat=taxes.reduce((n,t)=>definitions.some(d=>d.hotelId===model.hotel&&d.transactionCode===t.transactionCode&&
        d.transactionGroup==='TAX'&&/\bvat\b/i.test(String(d.description)))?n+precise(t.amount):n,0n);
      if(abs(vat*107n-gross*7n)>postedVatTolerance(vat)&&!isSeasonalGalaCharge({
        hotel:model.hotel,posting:p,definition,packageReference:String(root.referencePackageTransactionNo),
        taxes,taxCodes:definitions,gross,net:precise(breakdown.netAmount),vat,selectedIds:selected,sourceRows:roots
      }))throw Error('document_invoice_current_ar_tax_unverified');
      gala+=gross;
    }
    if(!room)continue;
    if(total!==BigInt(line.debit)*CENT||gala%CENT!==0n||gala>=total)return fail();
    splits.push({sourceId:line.id,componentId,
      date:line.date,sourceDebit:line.debit,galaDebit:rounded(gala)});
  }
  return splits;
}

// Keep the financial lines and the validated POS/payment grouping intact.
// The extra row exists only on the printed copy. The reference stays on the room.
export function galaDinnerPrintLines(model:InvoiceModel,lines:InvoiceLine[]):InvoiceLine[]{
  if(!model.galaDinnerSplits?.length)return lines;
  const pending=new Map(model.galaDinnerSplits.map(s=>[s.sourceId,s]));
  if(pending.size!==model.galaDinnerSplits.length||lines.length+pending.size>=4000)return fail();
  const result:InvoiceLine[]=[];
  for(const line of lines){
    const split=pending.get(line.id);
    if(!split){result.push(line);continue;}
    if(line.sourceIds&&(line.sourceIds.length!==1||line.sourceIds[0]!==line.id)||
       split.date!==line.date||split.sourceDebit!==line.debit||line.credit||
       !Number.isSafeInteger(split.galaDebit)||split.galaDebit<=0||split.galaDebit>=line.debit)return fail();
    result.push({...line,debit:line.debit-split.galaDebit},
      {id:split.componentId,date:line.date,description:'Gala Dinner',reference:'',debit:split.galaDebit,credit:0});
    pending.delete(line.id);
  }
  if(pending.size)return fail();
  return result;
}
