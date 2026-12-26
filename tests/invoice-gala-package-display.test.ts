import {describe,it,expect} from 'vitest';
import {PDFDocument,PDFRawStream,decodePDFRawStream} from 'pdf-lib';
import {arOnlyInvoiceModel,readArOnlyInvoiceModel} from '../worker/invoice/ar-only-read';
import {arOnlyTaxSource} from '../worker/invoice/current-ar-tax';
import {wrapperNetReaderFixture} from './fixtures/invoice-ar-only-wrapper-net-vat-reader';
import {money,packet} from './fixtures/invoice-packet';
import {syntheticInvoice} from './browser/fixtures/invoice-pdf';
import type {InvoiceModel} from '../worker/invoice/types';
import type {InvoicePacket} from '../worker/invoice/model';

async function printed(model:InvoiceModel){
 const pdf=await PDFDocument.load(await syntheticInvoice(1,'TEST','GALA',false,model));
 return pdf.getPages().flatMap(page=>page.node.normalizedEntries().Contents!.asArray().flatMap(ref=>{
  const stream=pdf.context.lookup(ref);
  if(!(stream instanceof PDFRawStream))return [];
  const ops=new TextDecoder().decode(decodePDFRawStream(stream).decode());
  return [...ops.matchAll(/<([\dA-F]+)> Tj/g)].map(m=>Buffer.from(m[1],'hex').toString());
 }));
}

function packaged(hotel='KAT',code='7013',description='K Chrismas Eve Gala Dinner Package'){
 const p=packet(1);
 const wrapper=['KAT','TSK'].includes(hotel)?'7500':'7000';
 const date=code.endsWith('14')?'2026-12-31':'2026-12-24';
 Object.assign(p.manifest,{hotel,folio_date:date});p.invoice.folioDate=date;
 for(const v of [p.invoice,p.reservation,p.account,...p.taxCodes])v.hotelId=hotel;
 Object.assign(p.postings.invoicePostingsDetails[0],{transactionCode:wrapper,transactionDate:date});
 Object.assign(p.postings.trxCodesInfo[0],{hotelId:hotel,transactionCode:wrapper,description:'Accommodation Charge',transactionGroup:'PKG'});
 for(const [index,entry] of p.taxRows.entries()){
  const amount=money([3315,2715,600][index]);
  Object.assign(entry.posting,{hotelId:hotel,transactionDate:date,folioWindowNo:1,transactionCode:[wrapper,code.startsWith('27')?'21000':'1000',code][index],postedAmount:amount,debitAmount:amount});
  if('postingBreakdown' in entry)for(const t of entry.postingBreakdown.taxes)Object.assign(t,{transactionDate:date});
 }
 p.taxCodes.push({hotelId:hotel,transactionCode:code,transactionGroup:'F&B',description});
 return p;
}
function verified(p:InvoicePacket){
 return arOnlyInvoiceModel({...p,currentArTaxProof:{version:1,kind:'posted-vat7',sourceBefore:structuredClone(arOnlyTaxSource(p)),sourceAfter:structuredClone(arOnlyTaxSource(p))}});
}

describe('Accommodation and Gala Dinner on the printed AR invoice',()=>{
 it.each([
  ['KAT','7013','K Chrismas Eve Gala Dinner Package'],['KAT','27013','V Christmas Eve Gala Dinner Package'],
  ['KAT','7014','K New Year Gala Dinner Package'],['KAT','27014','V New Year Gala Dinner Package'],
  ['TSK','7013','S Chrismas Eve Gala Dinner Package'],['TSK','7014','S New Year Gala Dinner Package'],
  ...['TLKL','WAKL','TLFO','TSAN','TSUN'].map(h=>[h,'7014','Package New Year Gala Dinner'])
 ])('prints two rows for %s %s without changing financial sources or totals',async(hotel,code,title)=>{
  const p=packaged(hotel,code,title),copy=structuredClone(p),model=verified(p);
  const before=structuredClone(model),text=await printed(model),date=model.lines[0].date;
  expect(text.slice(text.indexOf(date),text.indexOf(date)+7)).toEqual([date,'Accommodation Charge','PRINTED-1','2,715.00',date,'Gala Dinner','600.00']);
  expect(text.filter(t=>t==='3,315.00')).toHaveLength(3);
  expect(model.lines).toHaveLength(1);expect(model.lines[0].debit).toBe(331500);
  expect(model).toMatchObject({debit:331500,gross:331500,vat:21687,taxableNet:309813,outstanding:331500});
  expect(model).toEqual(before);expect(p).toEqual(copy);
 });
 it.each([['KAT','7000','K Package Breakfast'],['KAT','7001','K Package Lunch'],['WAKL','7102','Package Dinner'],
  ['KAT','3325','Gala Dinner Disc'],['TSK','27014','V New Year Gala Dinner Package'],['KAT','7013','K Chrismas Eve Gala Dinner Package Loss*'],
  ['WAKL','7013','Package Dinner']])('leaves %s %s %s alone',async(hotel,code,title)=>{
   const model=verified(packaged(hotel,code,title)),pdf=await printed(model);
   expect(pdf).not.toContain('Gala Dinner');expect(pdf).not.toContain('2,715.00');
   expect(pdf).toContain('3,315.00');
 });
 it('combines only attached Gala components and leaves breakfast in the original amount',async()=>{
  const p=packaged(),original=p.taxRows[2];
  if(!('postingBreakdown' in original))throw Error('fixture');
  for(const [i,code] of ['7000','7013'].entries()){
   const row=structuredClone(original);
   Object.assign(row.posting,{transactionCode:code,transactionNo:40001+i});
   for(const t of row.postingBreakdown.taxes){t.referenceTransactionNo=row.posting.transactionNo;t.transactionNo+=100000+i*10;}
   p.taxRows.push(row);
  }
  const amount=money(4515);
  p.invoice.amount=p.invoice.balance=p.postings.invoicePostingsDetails[0].debitAmount=amount;
  p.manifest.open=4515;Object.assign(p.taxRows[0].posting,{debitAmount:amount,postedAmount:amount});
  const pdf=await printed(verified(p));
  expect(pdf.filter(t=>t==='Gala Dinner')).toHaveLength(1);
  expect(pdf).toEqual(expect.arrayContaining(['3,315.00','1,200.00','4,515.00']));
 });
 it.each(['transactionDate','folioWindowNo','debitAmount','referenceTransactionNo'] as const)('rejects conflicting Gala component %s',key=>{
  const p=packaged();
  Object.assign(p.taxRows[2].posting,{[key]:({transactionDate:'2026-12-25',folioWindowNo:3,debitAmount:money(500),referenceTransactionNo:8000})[key]});
  expect(()=>verified(p)).toThrow();
 });
 it('keeps a separate Gala row on its own and never reuses it in the room package',async()=>{
  const p=packaged('KAT','7000','K Package Breakfast');
  const extra=structuredClone(p.taxRows[2]);
  if(!('postingBreakdown'in extra))throw Error('fixture');
  Reflect.deleteProperty(extra.posting,'referencePackageTransactionNo');
  Object.assign(extra.posting,{transactionCode:'7013',transactionNo:60001});
  for(const t of extra.postingBreakdown.taxes){t.referenceTransactionNo=60001;t.transactionNo+=300000;}
  p.taxRows.push(extra);
  p.postings.trxCodesInfo.push({hotelId:'KAT',transactionCode:'7013',description:'K Chrismas Eve Gala Dinner Package'});
  p.postings.invoicePostingsDetails.push({...p.postings.invoicePostingsDetails[0],transactionNo:60001,transactionCode:'7013',debitAmount:money(600)});
  p.manifest.open=3915;p.invoice.balance=p.invoice.amount=money(3915);
  const model=verified(p),pdf=await printed(model);
  expect(model.galaDinnerSplits).toBeUndefined();
  expect(pdf.filter(t=>t.includes('Gala Dinner'))).toEqual(['K Chrismas Eve Gala Dinner Package']);
  expect(pdf).toContain('3,315.00');
 });
 it('ignores unselected and separately linked Gala charges on the same day',async()=>{
  const p=packaged('KAT','7000','K Package Breakfast');
  const stray=structuredClone(p.taxRows[2]);
  Object.assign(stray.posting,{transactionCode:'7013',transactionNo:60001,referencePackageTransactionNo:99001});
  p.taxRows.push(stray);
  p.taxCodes.push({hotelId:'KAT',transactionCode:'7013',description:'K Chrismas Eve Gala Dinner Package',transactionGroup:'F&B'});
  expect(await printed(verified(p))).not.toContain('Gala Dinner');
 });
 it.each(['2026-12-24','2027-12-24'])('checks the wrapped 1.17 posting date and reads its code in the same request on %s',async(date)=>{
  const {p,current,reader,definitions}=wrapperNetReaderFixture();
  p.manifest.folio_date=current.folioDate=p.invoice.folioDate=date;
  Object.assign(p.postings.invoicePostingsDetails[0],{transactionCode:'7500',transactionDate:date});
  Object.assign(p.postings.trxCodesInfo[0],{transactionCode:'7500',description:'Accommodation Charge',transactionGroup:'PKG'});
  for(const [i,row]of p.taxRows.entries()){
   Object.assign(row.posting,{transactionDate:date,transactionCode:['7500','7013','1000'][i]});
   if('postingBreakdown'in row)for(const tax of row.postingBreakdown.taxes)Object.assign(tax,{transactionDate:date});
  }
  definitions[0].transactionCode.code='7013';definitions[1].transactionCode.code='1000';
  for(const [i,code] of ['3336','3337'].entries()){
   const old=i===0?'SVC':'VAT';
   for(const def of p.taxCodes)if(def.transactionCode===old)def.transactionCode=code;
   for(const row of p.taxRows)if('postingBreakdown' in row)row.postingBreakdown.taxes[i].transactionCode=code;
   for(const def of definitions){
    const trx=def.transactionCode;
    if(trx.code===old)trx.code=code;
    if('generates' in trx.generatesSetup)trx.generatesSetup.generates[i].code=code;
   }
  }
  p.taxCodes.push({hotelId:'KAT',transactionCode:'7013',transactionGroup:'F&B',description:'K Chrismas Eve Gala Dinner Package'});
  if(date==='2027-12-24'){
   await expect(readArOnlyInvoiceModel(reader,p.manifest)).rejects.toThrow();
   return;
  }
  const model=await readArOnlyInvoiceModel(reader,p.manifest);
  expect(reader.invoiceTransactionDetails).toHaveBeenCalledTimes(2);
  expect(reader.invoiceTransactionDetails).toHaveBeenCalledWith(expect.arrayContaining(['30001']));
  expect(await printed(model)).toEqual(expect.arrayContaining(['Gala Dinner','117.00','117.70','234.70','14.70']));
  expect(reader.folioReport).not.toHaveBeenCalled();expect(reader.invoiceChargeSimulation).not.toHaveBeenCalled();
 });
});
