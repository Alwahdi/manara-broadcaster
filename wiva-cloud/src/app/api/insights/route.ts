import { resolveAgent } from "@/lib/agent-access";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { currentViewer, currentAdmin } from "@/lib/auth";
import { consumeRateLimit, saveInsight } from "@/lib/db";
import { hashToken } from "@/lib/crypto";
import { assertSameOrigin, HttpError, errorResponse } from "@/lib/security";
import { batch, metrics } from "@/insights/validate";

function agent(header: string) {
  const token = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  if (token.length < 32) return null;
  const entries = Object.entries(JSON.parse(process.env.WIVA_INSIGHTS_AGENTS || "{}"));
  const matches = entries.filter(([,v]) => typeof v === "string" && Buffer.byteLength(v) === token.length &&
    timingSafeEqual(Buffer.from(v),token));
  const name = matches[0]?.[0];
  return matches.length === 1 && name && name !== "cloud" && /^[a-zA-Z0-9_-]{1,48}$/.test(name) ? name : null;
}

export async function GET() {
  return Response.json({enabled: process.env.WIVA_INSIGHTS_ENABLED === "1" && !!(await currentViewer() || await currentAdmin())},
    {headers:{"Cache-Control":"private, no-store"}});
}

export async function POST(req: Request) {
  if (process.env.WIVA_INSIGHTS_ENABLED !== "1") return new Response(null,{status:404});
  try {
    if (req.headers.get("content-type") !== "application/json") throw new HttpError(415,"json");
    const auth = req.headers.get("authorization");
    let network = "cloud", rateKey: string;
    if (auth !== null) {
      const name = resolveAgent(auth) || agent(auth);
      if (!name) throw new HttpError(401,"unauthorized");
      network = name;
      rateKey = "agent:"+name;
    } else {
      if (!req.headers.get("origin")) throw new HttpError(403,"origin");
      assertSameOrigin(req);
      const viewer = await currentViewer();
      if (!viewer && !(await currentAdmin())) throw new HttpError(401,"unauthorized");
      rateKey = "web:"+(viewer?.id || "admin");
    }
    if (await consumeRateLimit("insights",hashToken(rateKey),60000) > 60) throw new HttpError(429,"limit");
    const reader = req.body?.getReader();
    if (!reader) throw new HttpError(400,"empty");
    const decoder = new TextDecoder();
    let raw = "", bytes = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > 16384) { await reader.cancel(); throw new HttpError(413,"size"); }
      raw += decoder.decode(part.value,{stream:true});
    }
    let data: unknown;
    try { data = JSON.parse(raw+decoder.decode()); } catch { throw new HttpError(400,"json"); }
    const now = Math.floor(Date.now()/3600000);
    const row = auth !== null ? batch(data,now) : metrics(data,86400000)
      ? {id:randomUUID(),hour:now,version:"web",counts:data} : null;
    if (!row) throw new HttpError(400,"metrics");
    await saveInsight(network,row.id,row.hour,row.version,row.counts);
    return Response.json({id:row.id});
  } catch (error) { return errorResponse(error); }
}
