export type Counts = Record<string, number>;
export type Bucket = { hour:number; counts:Counts };

export function wait(c: Counts) {
  const duration = (c.waitMs || 0) + (c.watchMs || 0);
  return duration > 0 ? 100*(c.waitMs || 0)/duration : 0;
}

// Compare a qualified hour to its own installation and version. No cross-tenant model.
export function analyze(rows: Bucket[]) {
  const alerts: string[] = [];
  if (!rows.length) return alerts;
  const current = rows[rows.length-1];
  const c = current.counts;
  const duration = (c.waitMs || 0) + (c.watchMs || 0);
  const history = rows.slice(0,-1).filter(b => (b.counts.watchMs||0)+(b.counts.waitMs||0)>=60000);
  if (duration>=60000 && history.length>=12) {
    const ordered = history.map(b=>wait(b.counts)).sort((a,b)=>a-b);
    const median = ordered[Math.floor(ordered.length/2)];
    const deviations = ordered.map(x=>Math.abs(x-median)).sort((a,b)=>a-b);
    const threshold = median + Math.max(2, 4.45*deviations[Math.floor(deviations.length/2)]);
    if (wait(c)>threshold) alerts.push("ارتفعت نسبة الانتظار إلى "+wait(c).toFixed(1)+"٪ مقارنة بوسيط "+median.toFixed(1)+"٪ في "+history.length+" ساعة سابقة.");
  }
  if ((c.stalls || c.waitMs || c.errors) && (c.sourceErrors || c.ttfbSum/Math.max(1,c.ttfbN)>1500))
    alerts.push("تزامنت مشكلة تشغيل مع أخطاء المصدر أو بطء استجابته. افحص المزوّد واتصال السيرفر.");
  if (c.cpuHigh || c.memoryHigh) alerts.push("بلغ استهلاك المعالج أو الذاكرة ٩٠٪ في عينة على الأقل. راجع التحويل وعدد البثوث.");
  if (c.diskLow) alerts.push("المساحة المتاحة على قرص التطبيق أقل من ٥٪ في عينة على الأقل.");
  if (c.decodeError || c.unsupported) alerts.push("سُجّل خطأ فك ترميز أو صيغة غير مدعومة. اختبر توافق المشغّل.");
  if (c.networkError) alerts.push("أبلغ المشغّل عن خطأ شبكة أثناء جلب الفيديو.");
  if (duration>=60000 && wait(c)>=5) alerts.push("تجاوز الانتظار ٥٪ من زمن التشغيل والانتظار معًا.");
  if (c.startFailed || c.waitFailed) alerts.push("فشلت محاولة بدء أو استعادة البث. راجع أخطاء الفيديو.");
  if (c.frames >= 300 && c.dropped/c.frames>0.05) alerts.push("فُقد أكثر من ٥٪ من الإطارات المقاسة. جرّب دقة أقل.");
  if (c.jsErrors || c.jumps || c.overflow || c.rapid >= 3) alerts.push("ظهرت مؤشرات صعوبة في الواجهة. راجع الأقسام وخريطة الضغطات.");
  return alerts;
}
