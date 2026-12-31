import { Pulse } from "./Pulse";
import type { Bucket } from "./analysis";

export function Summary({counts: c,history=[]}: {counts: Record<string,number>;history?:Bucket[]}) {
  const n = (key: string) => Number(c[key] || 0);
  const seconds = (ms: number) => (ms/1000).toFixed(1) + " ث";
  const total = n("watchMs") + n("waitMs");
  const stats = [
    ["استعادة التشغيل",n("recoveries")],["فشل البدء",n("startFailed")],["خطأ أثناء الانتظار",n("waitFailed")],
    ["فك الترميز",n("decodeError")],["صيغة غير مدعومة",n("unsupported")],["أخطاء الشبكة",n("networkError")],
    ["توقف الواجهة ≥ ٢٠٠ مللي ثانية",n("blocked")],["تحرّك مفاجئ للعناصر",n("jumps")],
    ["تشغيل 1080p فأعلى",n("fullHD")],["تشغيل 720p إلى 1079p",n("hd")],["تشغيل أقل من 720p",n("sd")],
    ["نسبة الإطارات المفقودة",n("frames")?(100*n("dropped")/n("frames")).toFixed(2)+"%":"—"],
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
    <Pulse counts={c} history={history}/>
    {n("samples")>0 && <section>
      <h3>جهاز البث · متوسط {n("samples")} عيّنة</h3>
      <p>المعالج {(n("cpuPct")/n("samples")).toFixed(1)}٪ · الأنوية المنطقية {Math.round(n("cores")/n("samples"))} · الذاكرة {(n("memoryPct")/n("samples")).toFixed(1)}٪ من {(n("totalMB")/1024/n("samples")).toFixed(1)} GB</p>
      <p>ذاكرة التطبيق {Math.round(n("rssMB")/n("samples"))} MB · اتصالات البث {(n("activeStreams")/n("samples")).toFixed(1)}</p>
      <p>طلبات المصدر {n("sourceRequests")} · أخطاء المصدر {n("sourceErrors")} · متوسط عينات أول بايت {n("ttfbN")?Math.round(n("ttfbSum")/n("ttfbN"))+" ms":"—"}</p>
      <p>وارد {(n("upstreamKB")/1024).toFixed(1)} MB · صادر {(n("downstreamKB")/1024).toFixed(1)} MB · نجاح التخزين المؤقت {n("cacheHits")} · إخفاق {n("cacheMisses")}</p>
    </section>}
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
    <small>تعكس الأرقام العيّنات المستلمة فقط. تصف فئات الأجهزة زيارات الصفحات. النقر المتكرر إشارة للمراجعة وقد يكون مقصودًا.</small>
  </section>;
}
