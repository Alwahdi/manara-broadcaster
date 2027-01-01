import { Summary } from "@/insights/Summary";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { QueryBoundary } from "@/components/States";
import { PageHeader } from "@/components/common";
import { useLiveStatus } from "@/hooks/useLiveStatus";
import { formatBytes, formatDuration, formatNumber } from "@/lib/format";

// Map raw OS identifiers to names operators recognise. The Agent runs mainly on
// Windows, so "win32" must read as "Windows" rather than an internal code.
const PLATFORM_NAMES: Record<string, string> = {
  win32: "Windows",
  darwin: "macOS",
  linux: "Linux",
};

// Arabic labels for the raw system fields returned by /api/admin/diagnostics.
const SYSTEM_LABELS: Record<string, string> = {
  platform: "نظام التشغيل",
  arch: "المعمارية",
  uptimeSec: "مدة التشغيل",
  memory: "استهلاك الذاكرة",
  liveClients: "المتصلون مباشرة",
  node: "إصدار Node",
};

// Format a single system value based on its key so bytes, durations, and counts
// are human-readable instead of raw numbers.
function formatSystemValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return "—";
  switch (key) {
    case "platform":
      return PLATFORM_NAMES[String(value)] || String(value);
    case "uptimeSec":
      return formatDuration(Number(value));
    case "memory":
      return formatBytes(Number(value));
    case "liveClients":
      return formatNumber(Number(value));
    default:
      return String(value);
  }
}

const deliveryLabels: Record<string,string> = {
  waiting: "بانتظار المزامنة", authorization: "بانتظار تفعيل الجهاز أو تجديد صلاحية الإرسال",
  ready: "جاهز للإرسال", rejected: "تعذّر قبول دفعة", configuration: "راجع إعدادات الوجهة",
  offline: "تعذّر الاتصال، ستتم إعادة المحاولة تلقائيًا"
};

export function AdminDiagnostics() {
  const insights = useQuery({
    queryKey: ["admin-insights"], refetchInterval: 60000, retry: false,
    queryFn: async (): Promise<{enabled:boolean;delivery?:{state:string;pending:number};counts?:Record<string,number>;history?:Array<{hour:number;counts:Record<string,number>}>}> => {
      const response = await fetch("/api/admin/insights",{cache:"no-store"});
      if (!response.ok) throw Error("insights");
      return response.json();
    }
  });
  const diag = useQuery({ queryKey: ["admin-diagnostics"], queryFn: api.diagnostics, refetchInterval: 10_000 });
  const { status } = useLiveStatus();

  return (
    <div>
      <PageHeader
        title="التشخيص"
        subtitle="حالة الخدمات والاتصال المباشر"
        actions={<span className={`badge badge-dot ${status === "online" ? "badge-on" : status === "offline" ? "badge-off" : "badge-warn"}`}>البث المباشر: {status === "online" ? "متصل" : status === "offline" ? "منقطع" : "يتصل"}</span>}
      />
      {insights.isError && <p>تعذر قراءة إحصاءات المشاهدة.</p>}
      {insights.data?.enabled && <details><summary style={{cursor:"pointer",padding:14}}>جودة المشاهدة · الساعة الحالية والساعات الـ٢٣ السابقة</summary>
        {insights.data.delivery && <p>مزامنة التقارير · {deliveryLabels[insights.data.delivery.state]} · الدفعات المتبقية {insights.data.delivery.pending}</p>}
        <Summary history={insights.data.history} counts={insights.data.counts || {}}/></details>}
      <QueryBoundary query={diag}>
        {(d) => {
          const services = d.services || [];
          const system = (d.system || d.health || {}) as Record<string, unknown>;
          const systemEntries = Object.entries(system).filter(
            ([, v]) => v !== null && typeof v !== "object",
          );
          return (
            <>
              <div className="grid grid-2">
                {services.map((s) => (
                  <div key={s.name} className="card card-pad row-between">
                    <div>
                      <strong>{s.name}</strong>
                      {s.detail ? <div className="tile-sub">{s.detail}</div> : null}
                    </div>
                    <span className={`badge badge-dot ${s.ok ? "badge-on" : "badge-off"}`}>
                      {s.ok ? "يعمل" : "متوقف"}
                    </span>
                  </div>
                ))}
              </div>
              <div className="card card-pad" style={{ marginTop: 20 }}>
                <h3>معلومات النظام</h3>
                {systemEntries.length ? (
                  <table className="table">
                    <tbody>
                      {systemEntries.map(([key, value]) => (
                        <tr key={key}>
                          <td data-label="المعلومة">{SYSTEM_LABELS[key] || key}</td>
                          <td data-label="القيمة" className="dim mono">{formatSystemValue(key, value)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="muted">لا تتوفر معلومات النظام حاليًا.</p>
                )}
              </div>
            </>
          );
        }}
      </QueryBoundary>
    </div>
  );
}

