// null explicitly means missing evidence, never an invented zero.
const definitions={
 summary:`revenue|إجمالي الإيرادات المكتسبة المعروفة
assets|إجمالي الموجودات
liabilities|إجمالي الالتزامات
expenses|إجمالي المصاريف والتكاليف المستحقة
collected|إجمالي المبالغ المحصلة
uncollected|إجمالي المبالغ غير المحصلة
profit|صافي الربح المحاسبي
cash_profit|صافي الربح المحصل نقديًا
cash_flow|صافي التدفق النقدي
carry|الرصيد المرحّل من الشهر السابق
net_assets|صافي الموجودات بعد الالتزامات`,
 activity:`orders|إجمالي عدد الطلبات|count
financial_orders|إجمالي عدد الطلبات المحتسبة ماليًا|count
production|إجمالي قيمة الإنتاج
consumption|إجمالي قيمة الاستهلاك
order_commission|إجمالي عمولات الطلبات
extra_commission|إجمالي العمولات الإضافية
commission_refunded|إجمالي العمولات الملغاة والمسترجعة
producer_accrued|إجمالي مستحقات المنتجين خلال الفترة
consumer_due|إجمالي مستحقات الاستهلاك
bonus|إجمالي البونص والمكافآت
 deductions|إجمالي الخصومات
net_commission|صافي إيرادات العمولات الفعلية`,
 floors:`floor_imposed|إجمالي الأرضيات المفروضة
floor_collected|إجمالي الأرضيات المحصلة
floor_uncollected|إجمالي الأرضيات غير المحصلة
floor_refunded|إجمالي الأرضيات المسترجعة
floor_exempt_value|إجمالي الإعفاءات من الأرضيات
floor_captains|عدد الكباتن الذين نزلت عليهم الأرضية|count
floor_exempt_count|عدد الكباتن المعفيين|count
floor_net|صافي إيرادات الأرضيات`,
 balances:`producer_only_count|عدد المنتجين فقط|count
producer_only_positive|الأرصدة الموجبة — المنتجين فقط
producer_only_negative|السوالب — المنتجين فقط
producer_only_net|صافي الأرصدة — المنتجين فقط
consumer_only_count|عدد المستهلكين فقط|count
consumer_only_positive|الأرصدة الموجبة — المستهلكين فقط
consumer_only_negative|السوالب — المستهلكين فقط
consumer_only_net|صافي الأرصدة — المستهلكين فقط
both_count|عدد المنتجين والمستهلكين|count
both_positive|الأرصدة الموجبة — المنتجين والمستهلكين
both_negative|السوالب — المنتجين والمستهلكين
both_net|صافي الأرصدة — المنتجين والمستهلكين
inactive_count|عدد من لم ينتج أو يستهلك هذا الشهر|count
inactive_positive|الأرصدة الموجبة — من لم ينتج أو يستهلك هذا الشهر
inactive_negative|السوالب — من لم ينتج أو يستهلك هذا الشهر
inactive_net|صافي الأرصدة — من لم ينتج أو يستهلك هذا الشهر
positive|إجمالي الأرصدة الموجبة لجميع الكباتن
negative|إجمالي الأرصدة السالبة لجميع الكباتن (قيمة مطلقة)
net|صافي أرصدة الكباتن
producer_balances|إجمالي أرصدة المنتجين
consumer_balances|إجمالي أرصدة المستهلكين
weekly_carry|إجمالي الأرصدة المرحّلة من الأسابيع السابقة
old_unpaid|إجمالي الأرصدة القديمة غير المسددة
new_balances|إجمالي الأرصدة الجديدة
removed_balances|إجمالي أرصدة الكباتن الذين تمت إزالتهم من القروب
frozen_balances|إجمالي الأرصدة المجمدة
captain_payable|إجمالي المستحق للكباتن على الإدارة
captain_receivable|إجمالي المستحق للإدارة على الكباتن
positive_count|عدد أصحاب الأرصدة الموجبة|count
negative_count|عدد أصحاب الأرصدة السالبة|count
zero_count|عدد أصحاب الأرصدة الصفرية|count
captains|إجمالي عدد الكباتن|count
opening|صافي أرصدة بداية الشهر
closing|صافي أرصدة نهاية الشهر
balance_change|الفرق بين بداية الشهر ونهايته`,
 codes:`issued_count|عدد الأكواد الصادرة خلال الشهر|count
issued_value|قيمة الأكواد الصادرة
used_count|عدد الأكواد المستخدمة خلال الشهر|count
used_value|قيمة الأكواد المستخدمة خلال الشهر
unused_count|عدد الأكواد غير المستخدمة بنهاية الفترة|count
unused_value|قيمة الأكواد غير المستخدمة بنهاية الفترة
cancelled_count|عدد الأكواد الملغاة خلال الشهر|count
cancelled_value|قيمة الأكواد الملغاة خلال الشهر
codes_refunded|إجمالي الأكواد المسترجعة
codes_carry|قيمة الأكواد الصالحة المرحلة من الأشهر السابقة
old_used_count|عدد الأكواد القديمة المستخدمة خلال الشهر|count
old_used_value|قيمة الأكواد القديمة المستخدمة خلال الشهر
prepaid_value|إجمالي قيمة الشحن المسبق المستخدم
code_cash|المبالغ المحصلة فعليًا من بيع الأكواد
accountant_uncollected|غير المحصل من المحاسبين
valid_codes|قيمة الأكواد الصالحة المتبقية`,
 transfers:`incoming|إجمالي الحوالات الواردة المقدمة
outgoing|إجمالي الحوالات الصادرة المدفوعة
confirmed|إجمالي الحوالات المؤكدة بتاريخ تأكيدها
pending|إجمالي الحوالات المعلقة من طلبات الشهر
rejected|إجمالي الحوالات المرفوضة بتاريخ مراجعتها
direct_recharge|إجمالي الشحن المباشر
cliq|إجمالي التحويلات عبر كليك
bank_transfers|إجمالي التحويلات البنكية
cash_payments|إجمالي المدفوعات النقدية
internal|إجمالي التحويلات الداخلية بين الكباتن
settlements|إجمالي التسويات المالية
refunds|إجمالي المبالغ المسترجعة
transfer_fees|إجمالي رسوم التحويلات`,
 payouts:`producer_due|إجمالي مستحقات المنتجين خلال الشهر
producer_paid|إجمالي المبالغ المدفوعة للمنتجين
producer_unpaid|إجمالي المستحقات غير المدفوعة
withdrawals|إجمالي طلبات السحب
approved|إجمالي السحوبات الموافق عليها
paid|إجمالي السحوبات المدفوعة بتاريخ الدفع
withdrawal_pending|إجمالي السحوبات المعلقة
withdrawal_rejected|إجمالي السحوبات المرفوضة
payout_carry|إجمالي الأرصدة المرحلة للأسبوع أو الشهر القادم
old_producer_due|إجمالي المستحقات القديمة المتبقية`,
 assets:`cash|رصيد الصندوق النقدي
bank|رصيد الحسابات البنكية
wallet|رصيد المحافظ الإلكترونية
asset_captains|المبالغ المستحقة على الكباتن
accountant_receivable|المبالغ المستحقة على المحاسبين
other_receivable|المبالغ المستحقة على جهات أخرى
pending_collection|التحصيلات المعلقة
equipment|الأجهزة والمعدات
other_asset|الموجودات الأخرى
current_assets|إجمالي الموجودات المتداولة
fixed_assets|إجمالي الموجودات الثابتة
total_assets|إجمالي الموجودات`,
 liabilities:`producer_payable|مستحقات المنتجين غير المدفوعة
prepaid|أرصدة الشحن المسبق التي تمثل التزامًا
accountant_payable|مستحقات المحاسبين
withdrawal_unpaid|طلبات السحب غير المسددة (ضمن مستحقات المنتجين)
other_payable|المبالغ المستحقة للغير
accrued_expense|المصاريف المستحقة غير المدفوعة
debt|الديون والالتزامات الأخرى
total_liabilities|إجمالي الالتزامات`,
 reconciliation:`recon_opening|الرصيد الافتتاحي للكباتن
movements_in|إجمالي الحركات الداخلة
movements_out|إجمالي الحركات الخارجة
expected|الرصيد الختامي المتوقع
actual|الرصيد الختامي الفعلي
difference|الفرق المحاسبي
unmatched|المبالغ غير المطابقة
unclassified_count|الحركات غير المصنفة|count
unclassified_value|قيمة الحركات غير المصنفة (قيمة مطلقة)
corrections|التسويات والتصحيحات المالية الموثقة
cash_expected|رصيد النقد المتوقع من القيود
cash_actual|رصيد النقد الفعلي المتحقق
cash_difference|فرق مطابقة النقد`
};
export const SECTION_NAMES={summary:'الملخص المالي',activity:'الإنتاج والاستهلاك',floors:'الأرضيات',balances:'إجمالي أرصدة الكباتن',codes:'أكواد الشحن',transfers:'الحوالات المالية',payouts:'مستحقات المنتجين والسحوبات',assets:'الموجودات',liabilities:'الالتزامات',reconciliation:'التسوية والمطابقة المالية'};
export function emptyMetrics(){return Object.fromEntries(Object.entries(definitions).map(([section,rows])=>[section,rows.trim().split('\n').map(row=>{const [key,label,type='money']=row.split('|');return {key:key.trim(),label,type,value:null,reason:'لا يوجد سجل تاريخي موثوق يحدد هذا البند؛ لا تُعامل البيانات المفقودة كصفر'};})]));}
export function assignMetrics(sections,section,values){for(const item of sections[section])if(Object.hasOwn(values,item.key)){item.value=values[item.key];item.reason=item.value===null?item.reason:null;}}
