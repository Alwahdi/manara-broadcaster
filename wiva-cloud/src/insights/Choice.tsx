"use client";
import { useEffect, useState } from "react";
import { collect } from "./collect";

const key = "wiva.insights.v1";
export function Choice() {
  const [choice, setChoice] = useState("loading");
  const [open, setOpen] = useState(false);
  useEffect(() => {
    function read() {
      try { setChoice(localStorage.getItem(key) || "ask"); } catch { setChoice("off"); }
    }
    const controller = new AbortController();
    void fetch("/api/insights",{cache:"no-store",referrerPolicy:"no-referrer",signal:controller.signal})
      .then(r => r.ok ? r.json() : null).then(body => {
        if (body?.enabled && !controller.signal.aborted) {
          read();
          window.addEventListener("storage", read);
        }
      }).catch(() => {});
    return () => { controller.abort(); window.removeEventListener("storage", read); };
  }, []);
  useEffect(() => { if (choice === "on") return collect(); }, [choice]);
  if (choice === "loading") return null;
  function save(value: string) {
    try { localStorage.setItem(key, value); } catch { /* tab only */ }
    setChoice(value);
    setOpen(false);
  }
  return <aside data-no-insights="" className="insight-choice" dir="rtl" style={{position:"fixed",bottom:"max(8px, env(safe-area-inset-bottom))",insetInlineEnd:8,zIndex:1000,maxWidth:"calc(100vw - 16px)",color:"white",background:"#152437",borderRadius:14,fontSize:14}}>
    <style>{`body:has(video) .insight-choice:not(:focus-within){display:none} .insight-choice{bottom:calc(80px + env(safe-area-inset-bottom))!important}`}</style>
    {choice === "ask" || open ? <div style={{padding:16,width:"min(340px, 90vw)",boxSizing:"border-box",maxHeight:"70dvh",overflow:"auto"}}>
      <strong>تحسين تجربة المشاهدة</strong>
      <p>هل تسمح بمشاركة إحصاءات التشغيل والأخطاء وحجم الشاشة والنقر المتكرر مع إدارة الشبكة وخدمة WIVA السحابية لتحسين الخدمة؟ لا نسجّل الشاشة أو النصوص. يمكنك تغيير اختيارك من زر الخصوصية.</p>
      {choice === "on" && <div><p>ما المشكلة التي واجهتها؟</p>
        {["تقطيع","الصورة أو الصوت","صعوبة الاستخدام"].map((label,i) =>
          <button type="button" key={label} style={{minHeight:44,padding:8,margin:3,color:"white",background:"#314760"}}
            onClick={() => { window.dispatchEvent(new CustomEvent("wiva-feedback",{detail:i})); setOpen(false); }}>{label}</button>)}
      </div>}
      {["on","off"].map((v,i) => <button key={v} type="button" style={{minHeight:44,width:"48%",margin:"1%",background:"#265369",color:"white",borderRadius:10}} onClick={() => save(v)}>{i ? "رفض" : "سماح"}</button>)}
    </div> : <button type="button" style={{minHeight:44,minWidth:44,color:"white",background:"transparent"}} onClick={() => setOpen(true)} aria-label="الخصوصية" title="الخصوصية">الخصوصية</button>}
  </aside>;
}
