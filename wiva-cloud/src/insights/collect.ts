type Add = (key: string, value?: number) => void;

// One visible playback attempt. Seeking, intentional pauses and background time
// must never be counted as rebuffering.
export function playback(add: Add) {
  let phase = "idle", since = 0, started = false;
  function close(now: number) {
    const ms = Math.max(0, Math.round(now - since));
    if (phase === "playing") add("watchMs", ms);
    if (phase === "wait") add("waitMs", ms);
    since = now;
  }
  return (event: string, now: number) => {
    if (event === "playing" && phase === "wait") add("recoveries");
    if (event === "tick") { if (phase !== "start") close(now); return; }
    if (event === "play" && phase === "idle") {
      if (!started) add("attempts");
      phase = started ? "resume" : "start";
      since = now;
    } else if (event === "playing" && phase !== "playing") {
      if (phase === "start") { add("starts"); add("startMs", Math.round(now - since)); }
      close(now);
      phase = "playing";
      started = true;
    } else if (event === "waiting" && phase === "playing") {
      close(now);
      phase = "wait";
      add("stalls");
    } else if (["pause","seeking","hidden","error","ended","emptied","leave"].includes(event)) {
      close(now);
      if (event === "error") {
        add("errors");
        if (phase === "wait") add("waitFailed");
        if (phase === "start") add("startFailed");
      }
      if (phase === "start" && event === "leave") add("abandoned");
      if (["ended","error","emptied","leave"].includes(event)) started = false;
      phase = "idle";
    }
  };
}

export function collect() {
  const abort = new AbortController();
  const opts = { capture: true, signal: abort.signal };
  let counts: Record<string, number> = {};
  function surface() {
    const p = location.pathname;
    if (/^\/admin(\/|$)/.test(p)) return "admin";
    if (/^\/(setup|agent)(\/|$)/.test(p)) return "setup";
    if (/^\/watch(\/|$)/.test(p)) return "watch";
    return "viewer";
  }
  const add: Add = (key, n = 1) => {
    if (["views","rapid","overflow"].includes(key)) {
      const segment = surface()+key[0].toUpperCase()+key.slice(1);
      counts[segment] = (counts[segment] || 0) + n;
    }
    if (key === "stalls") {
      if (location.pathname.startsWith("/watch/channel/")) counts.liveStalls = (counts.liveStalls || 0)+1;
      if (location.pathname.startsWith("/watch/media/")) counts.mediaStalls = (counts.mediaStalls || 0)+1;
    }
    if (n > 0) counts[key] = Math.min(86400000, (counts[key] || 0) + n);
  };
  const players = new Map<HTMLVideoElement, ReturnType<typeof playback>>();
  const frames = new WeakMap<HTMLVideoElement, number>();
  const rendered = new WeakMap<HTMLVideoElement,number>();
  function sample(v: HTMLVideoElement) {
    const total = v.getVideoPlaybackQuality?.().totalVideoFrames || 0;
    add("frames", total - (rendered.get(v) ?? total));
    rendered.set(v,total);
    const dropped = v.getVideoPlaybackQuality?.().droppedVideoFrames || 0;
    add("dropped", dropped - (frames.get(v) ?? dropped));
    frames.set(v, dropped);
  }
  function media(e: Event) {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement) || document.hidden || v.closest("[data-no-insights]")) return;
    if (e.type === "waiting" && (v.paused || v.seeking)) return;
    if (e.type === "error") {
      const reason = ["unknownError","aborted","networkError","decodeError","unsupported"][v.error?.code || 0];
      add(reason || "unknownError");
    }
    if (e.type === "playing" && v.videoHeight) add(v.videoHeight >= 1080 ? "fullHD" : v.videoHeight >= 720 ? "hd" : "sd");
    if (!players.has(v)) players.set(v, playback(add));
    players.get(v)!(e.type, performance.now());
    sample(v);
    if (e.type === "ended" || e.type === "emptied") players.delete(v);
  }
  for (const name of ["play","playing","waiting","seeking","pause","ended","error","emptied"])
    document.addEventListener(name, media, opts);

  function flush(leaving = false) {
    for (const [v, update] of players) {
      update(!v.isConnected || leaving ? "leave" : document.hidden ? "hidden" : "tick", performance.now());
      if (document.hidden) { frames.delete(v); rendered.delete(v); } else sample(v);
      if (!v.isConnected || leaving) players.delete(v);
    }
    if (document.hidden || leaving) previous = null;
    if (!Object.keys(counts).length) return;
    const data = counts;
    counts = {};
    void fetch("/api/insights", { method: "POST", headers: {"Content-Type":"application/json"},
      body: JSON.stringify(data), keepalive: true, referrerPolicy: "no-referrer", signal: abort.signal
    }).catch(() => { /* Only the Agent persists accepted aggregates. */ });
  }
  function view() {
    add("views");
    add(innerWidth < 360 ? "tiny" : innerWidth < 480 ? "phone" : innerWidth < 960 ? "medium" : "wide");
    add(innerHeight >= innerWidth ? "portrait" : "landscape");
    if (document.documentElement.scrollWidth > innerWidth + 2) add("overflow");
    if (/Android/i.test(navigator.userAgent)) add("android");
    else if (/iPhone|iPad/i.test(navigator.userAgent)) add("ios");
    else add("other");
  }
  const observers: PerformanceObserver[] = [];
  if (typeof PerformanceObserver !== "undefined") {
    for (const type of ["longtask","layout-shift"]) {
      if (!PerformanceObserver.supportedEntryTypes?.includes(type)) continue;
      const observer = new PerformanceObserver(list => {
        if (document.hidden) return;
        for (const item of list.getEntries()) {
          if (type === "longtask" && item.duration >= 200) add("blocked");
          const shift = item as PerformanceEntry & {hadRecentInput?:boolean;value?:number};
          if (type === "layout-shift" && !shift.hadRecentInput && (shift.value || 0) >= 0.1) add("jumps");
        }
      });
      try { observer.observe({type}); observers.push(observer); } catch { observer.disconnect(); }
    }
  }
  const detach = new MutationObserver(() => {
    for (const [v, update] of players) if (!v.isConnected) {
      update("leave",performance.now());
      players.delete(v);
    }
  });
  detach.observe(document.body,{childList:true,subtree:true});
  for (const v of document.querySelectorAll("video")) {
    if (!document.hidden && !v.paused && !v.seeking && v.readyState >= 3 && !v.closest("[data-no-insights]")) {
      const update = playback(add);
      update("playing",performance.now());
      players.set(v,update);
      sample(v);
    }
  }
  let previous: Element | null = null, first = 0, clicks = 0;
  document.addEventListener("click", e => {
    if (!(e.target instanceof Element) || !e.isTrusted || e.target.closest("form,input,textarea,[contenteditable],[data-no-insights]")) return;
    const button = e.target.closest("button,a,[role=button]");
    if (!button || document.hidden || button.closest("[data-private], [role=textbox]")) return;
    if (e.detail > 0 && innerWidth && innerHeight) {
      const x = Math.min(3,Math.max(0,Math.floor(e.clientX*4/innerWidth)));
      const y = Math.min(5,Math.max(0,Math.floor(e.clientY*6/innerHeight)));
      add("grid_"+surface()+"_"+(innerWidth < 600 ? "s" : "l")+"_"+(4*y+x));
    }
    const now = performance.now();
    if (previous !== button || now - first > 1200) { first = now; clicks = 0; }
    previous = button;
    if (++clicks === 3) add("rapid");
  }, opts);
  window.addEventListener("error", () => add("jsErrors"), { signal: abort.signal });
  window.addEventListener("unhandledrejection", () => add("jsErrors"), opts);
  window.addEventListener("pagehide", () => flush(true), opts);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flush();
    else for (const v of document.querySelectorAll("video")) {
      if (!v.paused && !v.seeking && v.readyState >= 3 && !v.closest("[data-no-insights]")) {
        const update = players.get(v) || playback(add);
        players.set(v, update);
        update("playing", performance.now());
        frames.delete(v);
      }
    }
  }, opts);
  const timer = setInterval(() => flush(), 30000);
  let path = location.pathname;
  if (!document.hidden) view();
  const layout = setInterval(() => {
    if (!document.hidden && path !== location.pathname) { path = location.pathname; view(); }
  }, 1000);
  return () => { detach.disconnect(); observers.forEach(o=>o.disconnect()); abort.abort(); clearInterval(timer); clearInterval(layout); players.clear(); };
}
