import { hmac, safeEqual } from "@/lib/crypto";
import { tenantId } from "@/lib/env";

function signature(body:string) {
  const secret=process.env.WIVA_SESSION_SECRET?.trim();
  if (!secret || secret.length<32) throw Error("Session signing unavailable");
  return hmac("agent-insights/v1/"+tenantId()+"/"+body,secret);
}
export function issueAgentAccess(id:string) {
  const body="w1."+id+"."+(Math.floor(Date.now()/1000)+7200);
  return body+"."+signature(body);
}
export function resolveAgent(header:string) {
  const match=/^Bearer (w1\.([a-f0-9-]{36})\.(\d{10}))\.([\w-]{43})$/.exec(header);
  if (!match || Number(match[3])<=Date.now()/1000 || !safeEqual(signature(match[1]),match[4])) return null;
  return "agent-"+match[2];
}
