export const INVOICE_TEMPLATE_VERSION='invoice-rtf-20260921-v2';
export const supportedInvoiceTemplate=(version:unknown)=>version===INVOICE_TEMPLATE_VERSION||version==='invoice-rtf-20260921-v1';
export interface InvoiceLine {id:string;date:string;description:string;reference:string;debit:number;credit:number;sourceIds?:string[]}
export interface InvoiceDisplayLine extends InvoiceLine {sourceIds:string[];sourceDate:string;kind:'source'|'pos-group'|'payment-offset'}
export interface InvoiceModel {
 galaDinnerSplits?:readonly import('./gala-display').GalaDinnerSplit[];
 hotel:string;accountId:string;invoiceId:string;folio:string;voucher:string;address:string[];
 company:string;guest:string;taxId:string;room:string;arrival:string;departure:string;adults:string;children:string;confirmation:string;cashierNo:string;cashierName:string;printDate:string;printTime:string;
 lines:InvoiceLine[];displayLines?:InvoiceDisplayLine[];paymentOffsetDisplaySource?:import('./payment-offset-display-proof').PaymentOffsetDisplayCatalog;posDisplaySuppressionSource?:import('./zero-pos-display-proof').PosDisplaySuppressionCatalog;debit:number;credit:number;gross:number;taxableNet:number;nonTaxable:number;vat:number;
 /** Printed invoice balance; excludes later AR allocations absent from its lines. */
 outstanding:number;
}
export interface InvoiceImage {width:number;height:number;png:string;sha256:string}
export interface InvoicePosition {x0:number;x1:number;top:number;bottom:number;size:number;fontname:string}
export interface InvoiceAssets {hotel:string;version:string;header:InvoiceImage;closing:InvoiceImage;signature:InvoiceImage;footer:InvoiceImage;bankText?:{x:number;top:number;text:string}[];fixedText:{x:number;top:number;text:string;size:number}[];headerText?:{x:number;top:number;text:string;size:number;bold:boolean}[];closingText:{x:number;top:number;text:string;size:number;bold:boolean}[];layout:{positions:Record<string,InvoicePosition[]>;rowTop:number;closingTop:number;signatureTop:number;pageTop:number}}
