"use client";
import { useEffect } from "react";
import { collect } from "./collect";

// Headless. Deployment policy controls availability. Preserve previous refusals.
export function InsightsRuntime() {
  useEffect(() => {
    const controller = new AbortController();
    let stop: (() => void) | undefined;
    function permitted() {
      if (navigator.doNotTrack === "1" || (navigator as Navigator & {globalPrivacyControl?:boolean}).globalPrivacyControl) return false;
      try { return localStorage.getItem("wiva.insights.v1") !== "off"; }
      catch { return false; }
    }
    let checking = false;
    async function refresh() {
      if (!permitted()) { stop?.(); stop = undefined; return; }
      if (checking || document.hidden) return;
      checking = true;
      try {
        const r = await fetch("/api/insights", { cache:"no-store",referrerPolicy:"no-referrer",signal:controller.signal });
        const active = r.ok && (await r.json())?.enabled === true;
        if (!controller.signal.aborted && active && permitted()) stop ??= collect();
        else { stop?.(); stop = undefined; }
      } catch { stop?.(); stop = undefined; }
      finally { checking = false; }
    }
    const timer = window.setInterval(refresh, 300000);
    window.addEventListener("storage", refresh);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refresh);
    void refresh();
    return () => {
      controller.abort(); stop?.(); window.clearInterval(timer);
      window.removeEventListener("storage",refresh);
      window.removeEventListener("pageshow",refresh);
      document.removeEventListener("visibilitychange",refresh);
    };
  }, []);
  return null;
}
