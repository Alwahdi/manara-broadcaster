export function Summary({counts: c}: {counts: Record<string,number>}) {
  const n = (key: string) => Number(c[key] || 0);
  const seconds = (ms: number) => (ms/1000).toFixed(1) + " ث";
  const total = n("watchMs") + n("waitMs");
  const stats = [
    ["بلاغات التقطيع",n("feedbackStall")],["بلاغات الصورة والصوت",n("feedbackAV")],["بلاغات صعوبة الاستخدام",n("feedbackUX")],
    ["محاولات التشغيل", n("attempts")], ["بدء التشغيل المقاس", n("starts")],
    ["متوسط انتظار التشغيل", n("starts") ? seconds(n("startMs")/n("starts")) : "—"],
    ["مدة المشاهدة", seconds(n("watchMs"))], ["مرات التقطيع", n("stalls")],
    ["تقطيع قنوات محلية",n("liveStalls")],["تقطيع مكتبة محلية",n("mediaStalls")],
    ["مدة التقطيع", seconds(n("waitMs"))], ["نسبة الانتظار", total ? (100*n("waitMs")/total).toFixed(2)+"%" : "—"],
    ["أخطاء الفيديو", n("errors")], ["إطارات مفقودة", n("dropped")], ["خروج أثناء البدء", n("abandoned")],
    ["مشاهدات صفحات", n("views")], ["تجاوز عرض الشاشة", n("overflow")],
    ["نقر متكرر", n("rapid")], ["أخطاء الواجهة", n("jsErrors")],
    ["أقل من ٣٦٠ بكسل",n("tiny")],["٣٦٠ إلى ٤٧٩",n("phone")],["٤٨٠ إلى ٩٥٩",n("medium")],["٩٦٠ فأكثر",n("wide")],
    ["طولي",n("portrait")],["عرضي",n("landscape")],["Android",n("android")],["iOS",n("ios")],["أجهزة أخرى",n("other")]
  ];
  if (!Object.keys(c).length) return <p>لا توجد قياسات مستلمة في هذه الفترة.</p>;
  return <section dir="rtl">
    <h3>أين تظهر الصعوبة؟</h3>
    <div style={{display:"grid",gap:8,gridTemplateColumns:"repeat(auto-fit,minmax(min(210px,100%),1fr))"}}>
      {[["admin","الإدارة"],["setup","الإعداد"],["watch","المشغّل"],["viewer","بقية الصفحات"]].map(([id,name]) =>
        <div key={id} style={{border:"1px solid #8396ab55",borderRadius:12,padding:12}}>
          <strong>{name}</strong> · {n(id+"Views")} زيارة
          <p>نقر متكرر {n(id+"Rapid")} · تجاوز العرض {n(id+"Overflow")}</p>
        </div>)}
    </div>
    <h3>التشغيل والأجهزة</h3>
    <dl style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(min(142px,100%),1fr))",gap:10}}>
      {stats.map(([label,value]) => <div key={label} style={{padding:12,borderRadius:12,background:"rgba(120,145,175,.12)"}}>
        <dt style={{fontSize:13}}>{label}</dt>
        <dd style={{margin:0,fontSize:21,fontWeight:700,overflowWrap:"anywhere"}}>{value}</dd>
      </div>)}
    </dl>
    <small>تخص الأرقام المشاركين فقط. تصف فئات الأجهزة زيارات الصفحات. النقر المتكرر إشارة للمراجعة وقد يكون مقصودًا.</small>
  </section>;
}
