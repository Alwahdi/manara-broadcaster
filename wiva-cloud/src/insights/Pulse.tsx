"use client";
import {useState} from "react";
import {analyze,wait,type Counts,type Bucket} from "./analysis";

const surfaces = [["viewer","التصفّح"],["watch","المشغّل"],["setup","الإعداد"],["admin","الإدارة"]];
export function Pulse({counts,history}:{counts:Counts;history:Bucket[]}) {
  const [group,setGroup]=useState("viewer");
  const [size,setSize]=useState("s");
  const cells = Array.from({length:24},(_,i)=>counts["grid_"+group+"_"+size+"_"+i]||0);
  const peak=Math.max(1,...cells);
  const recent=history.filter(b=>b.hour>=Math.floor(Date.now()/3600000)-23);
  const messages=recent.map((b,i)=>({hour:b.hour,alerts:analyze(history.slice(0,history.length-recent.length+i+1))})).filter(b=>b.alerts.length).reverse();
  const time=(hour:number)=>new Date(hour*3600000).toLocaleString("ar",{timeZone:"Asia/Aden",day:"numeric",month:"short",hour:"numeric"});
  return <div style={{display:"grid",gap:16,minWidth:0,marginBlock:16}}>
    <section aria-live="polite" style={{border:"1px solid #8496aa55",padding:16,borderRadius:16}}>
      <strong>تنبيهات تلقائية · توقيت اليمن</strong>
      <p>التزامن يساعد في التشخيص ولا يحسم السبب. تبدأ مقارنة المعتاد بعد ١٢ ساعة فيها دقيقة مشاهدة أو انتظار على الأقل لكل ساعة.</p>
      {!messages.length && <p>{history.length ? "لم تتجاوز العينات حدود التنبيه." : "بانتظار أول عيّنة."}</p>}
      {messages.map((b,i)=><details key={b.hour} open={i===0}>
        <summary style={{paddingBlock:10,cursor:"pointer"}}>{time(b.hour)} · {b.alerts.length} تنبيه</summary>
        <ul>{b.alerts.map(m=><li key={m}>{m}</li>)}</ul>
      </details>)}
    </section>
    <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(min(260px,100%),1fr))",gap:16}}>
      <section style={{minWidth:0}}>
        <h3>نسبة الانتظار حسب الساعة</h3>
        <div style={{maxHeight:310,overflow:"auto"}}>
          {[...recent].reverse().map(({hour,counts:c})=><div key={hour} style={{display:"grid",gridTemplateColumns:"1fr 1fr 48px",gap:8,alignItems:"center",fontSize:13,paddingBlock:5}}>
            <span>{time(hour)}</span>
            <span style={{height:9,background:"#8799aa25",borderRadius:8}}><span style={{display:"block",height:"100%",width:Math.min(100,wait(c)*5)+"%",background:wait(c)>=5?"#f39a50":"#22b4aa",borderRadius:8}}/></span>
            <b>{c.watchMs||c.waitMs ? wait(c).toFixed(1)+"٪" : "—"}</b>
          </div>)}
        </div>
        <small>الساعات المرصودة فقط. يمتلئ الشريط عند ٢٠٪.</small>
      </section>
      <section style={{minWidth:0}}>
        <h3>خريطة الضغط على الأزرار</h3>
        <div style={{display:"flex",gap:8,flexWrap:"wrap",marginBlock:10}}>
          <select style={{minHeight:44}} aria-label="القسم" value={group} onChange={e=>setGroup(e.target.value)}>
            {surfaces.map(([value,label])=><option key={value} value={value}>{label}</option>)}
          </select>
          <select style={{minHeight:44}} aria-label="العرض" value={size} onChange={e=>setSize(e.target.value)}>
            <option value="s">أقل من ٦٠٠ بكسل</option><option value="l">٦٠٠ بكسل فأكثر</option>
          </select>
        </div>
        <div dir="ltr" style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:4,maxWidth:size==="s"?214:400,margin:"auto"}}>
          {cells.map((n,i)=><span key={i} style={{textAlign:"center",paddingBlock:size==="s"?9:4,borderRadius:6,fontSize:14,background:n?"rgba(19,151,142,"+(0.22+0.78*n/peak)+")":"#8496aa1c"}}>{n||"·"}</span>)}
        </div>
        <small>العدد في كل منطقة من نافذة العرض. تُستثنى حقول الإدخال والنماذج.</small>
      </section>
    </div>
  </div>;
}
