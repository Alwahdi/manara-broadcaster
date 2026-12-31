import { Refresh } from "./Refresh";
import { requireAdminPage } from "@/lib/auth";
import { insightSummary } from "@/lib/db";
import { Summary } from "@/insights/Summary";

export const dynamic = "force-dynamic";
export default async function Insights() {
  await requireAdminPage();
  if (process.env.WIVA_INSIGHTS_ENABLED !== "1") return <p>قياس التجربة متوقف.</p>;
  const rows = await insightSummary().catch(() => null);
  return <><Refresh/>
    <header className="admin-page-heading"><div><h1>جودة المشاهدة</h1><p>الساعة الحالية والساعات الـ٢٣ السابقة حسب الشبكة والإصدار</p></div></header>
    {!rows ? <p>تعذر تحميل الإحصاءات.</p> : !rows.length ? <p>لا توجد قياسات مستلمة.</p> : rows.map(r =>
      <section className="architecture-card" key={String(r.network)+":"+String(r.version)}>
        <h2 dir="auto">{String(r.network)} · {String(r.version)}</h2>
        <Summary history={(r.history || []) as Array<{hour:number;counts:Record<string,number>}>} counts={r.counts as Record<string,number>}/>
      </section>)}
  </>;
}
