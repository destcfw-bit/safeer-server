// Money travels as decimal strings or integer fils; never aggregate using Number.
export function fils(value){
 const s=String(value);if(!/^-?\d{1,13}(?:\.\d{1,3})?$/.test(s))throw Object.assign(Error('مبلغ غير صالح؛ استخدم 3 منازل عشرية كحد أقصى'),{statusCode:400});
 const neg=s.startsWith('-'),[a,b='']=s.replace('-','').split('.');
 return (neg?-1n:1n)*(BigInt(a)*1000n+BigInt(b.padEnd(3,'0')));
}
export function money(n){n=BigInt(n);return (n<0n?'-':'')+(n<0n?-n:n)/1000n+'.'+String((n<0n?-n:n)%1000n).padStart(3,'0');}
export const sum=(...xs)=>xs.some(x=>x==null)?null:money(xs.reduce((a,x)=>a+fils(x),0n));
export const difference=(a,b)=>a==null||b==null?null:money(fils(a)-fils(b));
export function monthKey(value){
 const s=String(value||'');if(!/^(20\d{2})-(0[1-9]|1[0-2])$/.test(s))throw Object.assign(Error('اختر شهرًا صالحًا بين 2000 و2099'),{statusCode:400});return s;
}
export function adjacentMonth(month,delta){monthKey(month);const [y,m]=month.split('-').map(Number);return new Date(Date.UTC(y,m-1+delta,1)).toISOString().slice(0,7);}
export function ammanMonth(at=new Date()){return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Amman',year:'numeric',month:'2-digit'}).format(at).replace(/^(\d{2})\/(\d{4})$/,'$2-$1');}
export const ACCOUNTS=Object.freeze({
 cash:['رصيد الصندوق النقدي','asset'],bank:['رصيد الحسابات البنكية','asset'],wallet:['رصيد المحافظ الإلكترونية','asset'],
 accountant_receivable:['المبالغ المستحقة على المحاسبين','asset'],other_receivable:['المبالغ المستحقة على جهات أخرى','asset'],pending_collection:['التحصيلات المعلقة','asset'],equipment:['الأجهزة والمعدات','fixed'],other_asset:['الموجودات الأخرى','asset'],
 producer_payable:['مستحقات المنتجين غير المدفوعة','liability'],prepaid:['الشحن المسبق المستحق','liability'],accountant_payable:['مستحقات المحاسبين','liability'],other_payable:['المبالغ المستحقة للغير','liability'],accrued_expense:['المصاريف المستحقة غير المدفوعة','liability'],debt:['الديون والالتزامات الأخرى','liability'],
 expense:['مصاريف تشغيلية مستحقة','expense'],external_revenue:['إيرادات إضافية مكتسبة','revenue'],capital:['حقوق الملكية / الرصيد الافتتاحي','equity']
});
export const CATEGORIES=Object.freeze({server:'اشتراكات السيرفرات',software:'اشتراكات البرامج والأنظمة',whatsapp:'اشتراكات واتساب',salary:'رواتب الموظفين والمحاسبين',marketing:'التسويق والإعلانات',telecom:'الإنترنت والاتصالات',bank_fees:'رسوم البنوك والتحويلات',licenses:'التراخيص والرسوم الحكومية',rent:'الإيجارات',maintenance:'الصيانة',bonus:'البونص والمكافآت',other:'أخرى',opening:'رصيد افتتاحي',collection:'تحصيل',payment:'دفع',adjustment:'تسوية موثقة'});
export function validateJournal(body){
 const b=body||{},date=String(b.date||'');if(!/^20\d{2}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date+'T00:00:00Z'))||new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date)throw Object.assign(Error('تاريخ غير صالح'),{statusCode:400});
 if(!ACCOUNTS[b.debit]||!ACCOUNTS[b.credit]||b.debit===b.credit||!CATEGORIES[b.category])throw Object.assign(Error('اختر حسابين مختلفين وتصنيفًا صحيحًا'),{statusCode:400});
 const n=fils(b.amount);if(n<=0n||n>9999999999999999n)throw Object.assign(Error('المبلغ يجب أن يكون موجبًا'),{statusCode:400});
 if(!String(b.note||'').trim()||String(b.note).length>2000)throw Object.assign(Error('الملاحظات مطلوبة (حتى 2000 حرف)'),{statusCode:400});
 if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(b.requestId||''))throw Object.assign(Error('معرف العملية غير صالح'),{statusCode:400});
 if(b.correctionOf&&!/^[1-9][0-9]*$/.test(String(b.correctionOf)))throw Object.assign(Error('مرجع القيد السابق غير صالح'),{statusCode:400});
 if(b.sourceKey&&!/^[a-z_]+:\d+$/.test(b.sourceKey))throw Object.assign(Error('مرجع المصدر غير صالح'),{statusCode:400});
 return {date,debit:b.debit,credit:b.credit,category:b.category,amount:money(n),note:String(b.note).trim(),requestId:b.requestId,sourceKey:b.sourceKey||null,correctionOf:b.correctionOf||null};
}
