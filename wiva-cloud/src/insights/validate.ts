const keys = 'views tiny phone medium wide portrait landscape overflow android ios other rapid jsErrors attempts starts startMs stalls waitMs watchMs dropped errors abandoned feedbackStall feedbackAV feedbackUX adminViews adminRapid adminOverflow setupViews setupRapid setupOverflow watchViews watchRapid watchOverflow viewerViews viewerRapid viewerOverflow liveStalls mediaStalls'.split(' ');
export function metrics(data: unknown, limit: number): data is Record<string,number> {
  return !!data && typeof data === "object" && !Array.isArray(data) &&
    Object.keys(data).length > 0 && Object.entries(data).every(([k,n]) =>
      keys.includes(k) && Number.isSafeInteger(n) && n >= 0 && n <= limit);
}

export function batch(data: unknown, now: number) {
  if (!data || typeof data !== "object" || Object.keys(data).length !== 4) return null;
  const {id,hour,version,counts} = data as Record<string,unknown>;
  if (typeof id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
    || typeof hour !== "number" || !Number.isSafeInteger(hour) || hour < now-167 || hour > now
    || typeof version !== "string" || !/^\d+\.\d+\.\d+([-+][a-zA-Z0-9.-]+)?$/.test(version)
    || version.length > 32 || !metrics(counts,1e12)) return null;
  return {id,hour,version,counts};
}
