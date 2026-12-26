import {describe,expect,it} from 'vitest';
import {arOnlyInvoiceModel} from '../worker/invoice/ar-only-read';
import {arOnlyTaxSource} from '../worker/invoice/current-ar-tax';
import {money,packet} from './fixtures/invoice-packet';

type GalaOptions = {
 hotel?:string;
 code?:string;
 date?:string;
 title?:string;
 serviceCode?:string;
 vatCode?:string;
 base?:number;
 service?:number;
 vat?:number;
};

function gala(options:GalaOptions={}) {
 const {hotel='KAT',code='7013',date='2026-12-24',title='K Chrismas Eve Gala Dinner Package',
  serviceCode='3336',vatCode='3337',base=1000,service=100,vat=70}=options;
 const gross=base+service+vat;
 const example=packet(1);
 const selected={transactionNo:10001,transactionCode:code,transactionDate:date,debitAmount:money(gross)};
 const posting={...selected,hotelId:hotel,folioNo:88,folioWindowNo:1,guestInfo:{reservationId:{id:'777'}},
  transactionType:'Revenue',postedAmount:money(gross),paidOut:false};
 const taxes=[{transactionNo:20001,referenceTransactionNo:10001,transactionCode:serviceCode,transactionDate:date,amount:money(service)},
  {transactionNo:20002,referenceTransactionNo:10001,transactionCode:vatCode,transactionDate:date,amount:money(vat)}];
 return {
  manifest:{...example.manifest,hotel,open:gross,folio_date:date},
  account:{...example.account,hotelId:hotel},reservation:{...example.reservation,hotelId:hotel},
  invoice:{...example.invoice,hotelId:hotel,amount:money(gross),balance:money(gross),folioDate:date},
  postings:{invoicePostingsDetails:[selected],trxCodesInfo:[{hotelId:hotel,transactionCode:code,description:title,transactionGroup:'F&B'}]},
  taxRows:[{posting,postingBreakdown:{netAmount:money(base),grossAmount:money(gross),taxes}}],
  taxCodes:[{hotelId:hotel,transactionCode:serviceCode,transactionGroup:'SVC',description:'Gala Dinner SVC *'},
   {hotelId:hotel,transactionCode:vatCode,transactionGroup:'TAX',description:'Gala Dinner VAT *'}],arDetails:[]
 };
}
function paired(p:ReturnType<typeof gala>){
 return {...p,currentArTaxProof:{version:1 as const,kind:'posted-vat7' as const,
  sourceBefore:structuredClone(arOnlyTaxSource(p)),sourceAfter:structuredClone(arOnlyTaxSource(p))}};
}

describe('Gala Dinner manual VAT editing eligibility',()=>{
 it.each([
  {},
  {date:'2026-12-25',serviceCode:'3316',vatCode:'3317'},
  {code:'27013',title:'V Chrismas Eve Gala Dinner Package'},
  {code:'7014',title:'K New Year Gala Dinner Package',date:'2026-12-31'},
  {code:'27014',title:'V New Year Gala Dinner Package',date:'2027-01-01'},
  {hotel:'TSK',title:'S Chrismas Eve Gala Dinner Package',serviceCode:'2496',vatCode:'2497'},
  {hotel:'TSK',code:'7014',date:'2026-12-31',title:'S New Year Gala Dinner Package',serviceCode:'2496',vatCode:'2497'}
 ] satisfies GalaOptions[])('preserves posted VAT, before-VAT amount and gross for %j',options=>{
  const p=paired(gala(options)),before=structuredClone(p);
  expect(arOnlyInvoiceModel(p)).toMatchObject({vat:7000,taxableNet:110000,nonTaxable:0,gross:117000,outstanding:117000});
  expect(p).toEqual(before);
 });
 it.each([
  {date:'2027-12-24'},{date:'2026-12-26'},{date:'2026-12-31'},
  {hotel:'TSAN'},{hotel:'TSK',code:'27013',title:'V Chrismas Eve Gala Dinner Package'},
  {code:'3332'},{code:'7116'},{code:'27117',service:70},{code:'62711'},
  {title:'Other dinner'},{title:'K Chrismas Eve Gala Dinner Package Loss*'},
  {code:'7014',date:'2026-12-24',title:'K New Year Gala Dinner Package'},
  {serviceCode:'2496'},{vatCode:'3317'},{service:99.99},{vat:69.99},
 ] satisfies GalaOptions[])('refuses outside the authorized posting and amount scope %j',options=>{
  expect(()=>arOnlyInvoiceModel(paired(gala(options)))).toThrow();
 });
 it('cannot use the Gala rule to pass a different charge on the same invoice',()=>{
  const p=gala(),other=gala({code:'ROOM',title:'Accommodation Charge'});
  other.postings.invoicePostingsDetails[0].transactionNo=10002;
  other.taxRows[0].posting.transactionNo=10002;
  for(const tax of other.taxRows[0].postingBreakdown.taxes){tax.referenceTransactionNo=10002;tax.transactionNo+=10;}
  p.postings.invoicePostingsDetails.push(...other.postings.invoicePostingsDetails);
  p.postings.trxCodesInfo.push(...other.postings.trxCodesInfo);p.taxRows.push(...other.taxRows);
  p.manifest.open=2340;p.invoice.amount=p.invoice.balance=money(2340);
  expect(()=>arOnlyInvoiceModel(paired(p))).toThrow();
 });
 it('requires the same scoped generated rows and unchanged tax source',()=>{
  const wrongDate=gala();wrongDate.taxRows[0].postingBreakdown.taxes[0].transactionDate='2026-12-23';
  expect(()=>arOnlyInvoiceModel(paired(wrongDate))).toThrow();
  const duplicate=gala();duplicate.taxRows[0].postingBreakdown.taxes[1].transactionNo=20001;
  expect(()=>arOnlyInvoiceModel(paired(duplicate))).toThrow();
  const stale=paired(gala());stale.taxRows[0].postingBreakdown.taxes[1].amount=money(77);
  expect(()=>arOnlyInvoiceModel(stale)).toThrow();
 });
 it('preserves the actual posted tax for fractional components and rounds once per invoice',()=>{
  const gross=2800;
  const base=gross/1.17;
  const p=gala({base,service:base/10,vat:base*7/100});
  p.manifest.open=gross;
  p.invoice.amount=p.invoice.balance=money(gross);
  p.taxRows[0].posting.postedAmount=p.taxRows[0].posting.debitAmount=money(gross);
  p.taxRows[0].postingBreakdown.grossAmount=p.postings.invoicePostingsDetails[0].debitAmount=money(gross);
  expect(arOnlyInvoiceModel(paired(p))).toMatchObject({vat:16752,taxableNet:263248,gross:280000,outstanding:280000});
 });
 it('refuses a generated charge that also appears as a standalone posting',()=>{
  const p=gala();
  p.taxRows[0].postingBreakdown.taxes[0].transactionNo=p.taxRows[0].posting.transactionNo;
  expect(()=>arOnlyInvoiceModel(paired(p))).toThrow();
 });
 it('retains all ordinary amounts when an invoice includes both VAT bases',()=>{
  const p=gala(),other=gala({code:'ROOM',title:'Accommodation Charge',vat:77});
  other.postings.invoicePostingsDetails[0].transactionNo=10002;
  other.taxRows[0].posting.transactionNo=10002;
  for(const tax of other.taxRows[0].postingBreakdown.taxes){tax.referenceTransactionNo=10002;tax.transactionNo+=10;}
  p.postings.invoicePostingsDetails.push(...other.postings.invoicePostingsDetails);
  p.postings.trxCodesInfo.push(...other.postings.trxCodesInfo);p.taxRows.push(...other.taxRows);
  p.manifest.open=2347;p.invoice.amount=p.invoice.balance=money(2347);
  expect(arOnlyInvoiceModel(paired(p))).toMatchObject({gross:234700,vat:14700,taxableNet:220000});
 });
 it('still accepts a full-base regular VAT posting after the event',()=>{
  const p=paired(gala({date:'2027-12-24',vat:77}));
  expect(arOnlyInvoiceModel(p)).toMatchObject({gross:117700,vat:7700});
 });
});
