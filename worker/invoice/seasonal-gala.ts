import {abs, CENT, precise} from './money-precision';

type Row = Record<string, unknown>;

interface GalaCharge {
  hotel: string;
  posting: Row;
  packageReference?: string;
  definition: Row;
  taxes: Row[];
  taxCodes: Row[];
  gross: bigint;
  net: bigint;
  vat: bigint;
  selectedIds: ReadonlySet<string>;
  sourceRows: ReadonlyMap<string, Row>;
}

// These dates are OPERA posting dates. Reopening an invoice later must not
// change its eligibility, and the exception must not recur every December.
const christmas = ['2026-12-24', '2026-12-25'];
const newYear = ['2026-12-31', '2027-01-01'];
const packages = [
  {hotel:'KAT', code:'7013', dates:christmas, title:/^K Christ?mas Eve Gala Dinner Package$/i},
  {hotel:'KAT', code:'27013', dates:christmas, title:/^V Christ?mas Eve Gala Dinner Package$/i},
  {hotel:'KAT', code:'7014', dates:newYear, title:/^K New Year Gala Dinner Package$/i},
  {hotel:'KAT', code:'27014', dates:newYear, title:/^V New Year Gala Dinner Package$/i},
  {hotel:'TSK', code:'7013', dates:christmas, title:/^S Christ?mas Eve Gala Dinner Package$/i},
  {hotel:'TSK', code:'7014', dates:newYear, title:/^S New Year Gala Dinner Package$/i},
];

// Receipt layout also covers ordinary full-VAT New Year packages in Khao Lak.
// These properties never qualify for the seasonal VAT exception below.
export function galaPackageTitle(hotel:string,code:unknown):RegExp|undefined {
  if(code==='7014'&&['TLKL','WAKL','TLFO','TSAN','TSUN'].includes(hotel))return /^Package New Year Gala Dinner$/i;
  return packages.find(p=>p.hotel===hotel&&p.code===code)?.title;
}

function matchesPostedRate(amount:bigint, net:bigint, rate:bigint):boolean {
  // OPERA may send a final satang amount or a high precision allocation.
  const tolerance = amount % CENT === 0n ? CENT * 50n : 100000000n;
  return amount > 0n && abs(amount * 100n - net * rate) <= tolerance;
}

/** A selected Revenue row or verified package member with posted SVC and VAT.
 * The caller checks the source interval, parent references, folio, reservation,
 * hotel, currency and duplicate IDs. Never substitute a recalculated amount. */
export function isSeasonalGalaCharge(charge:GalaCharge):boolean {
  const {hotel,posting,definition,taxes,taxCodes,gross,net,vat,selectedIds,sourceRows} = charge;
  const rule = packages.find(p=>p.hotel===hotel && p.code===posting.transactionCode);
  if (!rule || typeof posting.transactionDate!=='string' || !rule.dates.includes(posting.transactionDate)) return false;
  if (definition.transactionGroup!=='F&B' || typeof definition.description!=='string' ||
      !rule.title.test(definition.description.trim().replace(/\s+/g,' '))) return false;
  if (posting.transactionType!=='Revenue' || (posting.referencePackageTransactionNo===undefined ? undefined : String(posting.referencePackageTransactionNo))!==charge.packageReference ||
      posting.referenceTransactionNo!==undefined || posting.paidOut===true || posting.deferredTax===true ||
      posting.creditAmount!==undefined || !posting.debitAmount || precise(posting.debitAmount)!==gross ||
      precise(posting.postedAmount)!==gross || gross<=0n || net<=0n || taxes.length!==2) return false;

  const service = taxes.find(t=>taxCodes.some(c=>c.hotelId===hotel && c.transactionCode===t.transactionCode && c.transactionGroup==='SVC'));
  const tax = taxes.find(t=>taxCodes.some(c=>c.hotelId===hotel && c.transactionCode===t.transactionCode && c.transactionGroup==='TAX'));
  if (!service || !tax || service===tax || precise(tax.amount)!==vat) return false;
  const pair = [service.transactionCode,tax.transactionCode].join('/');
  const approved = hotel==='TSK' ? pair==='2496/2497' :
    pair==='3336/3337' || (rule.code==='7013' && pair==='3316/3317');
  if (!approved) return false;
  for (const child of taxes) {
    const id = String(child.transactionNo);
    if (child.transactionDate!==posting.transactionDate || selectedIds.has(id) || sourceRows.has(id) ||
        child.referencePackageTransactionNo!==undefined || child.deferredTax===true || child.paidOut===true ||
        (child.folioWindowNo!==undefined && child.folioWindowNo!==posting.folioWindowNo)) return false;
  }
  const fee = precise(service.amount);
  return matchesPostedRate(fee,net,10n) && matchesPostedRate(vat,net,7n) &&
    abs(gross-net-fee-vat)<=10000000n;
}
