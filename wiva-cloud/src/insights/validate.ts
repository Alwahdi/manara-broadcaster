const keys = 'views tiny phone medium wide portrait landscape overflow android ios other rapid jsErrors attempts starts startMs stalls waitMs watchMs dropped errors abandoned feedbackStall feedbackAV feedbackUX adminViews adminRapid adminOverflow setupViews setupRapid setupOverflow watchViews watchRapid watchOverflow viewerViews viewerRapid viewerOverflow liveStalls mediaStalls frames recoveries waitFailed startFailed unknownError aborted networkError decodeError unsupported fullHD hd sd blocked jumps'.split(' ');
const hostKeys = 'samples cpuPct cpuHigh memoryPct memoryHigh rssMB totalMB cores activeStreams sourceErrors sourceRequests ttfbSum ttfbN cacheHits cacheMisses upstreamKB downstreamKB diskLow'.split(' ');
const grid = /^grid_(admin|setup|watch|viewer)_[sl]_([0-9]|1[0-9]|2[0-3])$/;
export function metrics(data: unknown, limit: number, trusted = false): data is Record<string,number> {
  return !!data && typeof data === "object" && !Array.isArray(data) &&
    Object.keys(data).length > 0 && Object.entries(data).every(([k,n]) =>
      (keys.includes(k) || grid.test(k) || (trusted && hostKeys.includes(k))) && Number.isSafeInteger(n) && n >= 0 && n <= limit);
}

export function batch(data: unknown, now: number) {
  if (!data || typeof data !== "object" || Object.keys(data).length !== 4) return null;
  const {id,hour,version,counts} = data as Record<string,unknown>;
  if (typeof id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
    || typeof hour !== "number" || !Number.isSafeInteger(hour) || hour < now-167 || hour > now
    || typeof version !== "string" || !/^\d+\.\d+\.\d+([-+][a-zA-Z0-9.-]+)?$/.test(version)
    || version.length > 32 || !metrics(counts,1e12,true)) return null;
  return {id,hour,version,counts};
}
