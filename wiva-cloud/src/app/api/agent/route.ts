import { agentExchange, consumeRateLimit, insightsReady } from "@/lib/db";
import { issueAgentAccess } from "@/lib/agent-access";
import { hashToken } from "@/lib/crypto";
import { HttpError, errorResponse } from "@/lib/security";

export const dynamic="force-dynamic";
export async function GET() {
  const ready=process.env.WIVA_INSIGHTS_ENABLED==="1" && !!process.env.WIVA_SESSION_SECRET && await insightsReady().catch(()=>false);
  return Response.json({ready,protocol:1},{status:ready?200:503,headers:{"Cache-Control":"no-store"}});
}

export async function POST(request:Request) {
  try {
    if (request.headers.get("origin") || request.headers.get("content-type")!=="application/json") throw new HttpError(403,"Agent only");
    const length=Number(request.headers.get("content-length"));
    if (!length || length>4096) throw new HttpError(413,"Invalid size");
    const data=await request.json().catch(()=>null);
    if (!data || typeof data!=="object") throw new HttpError(400,"Invalid request");
    const field=(key:string,n:number)=>typeof data[key]==="string" ? data[key].trim().slice(0,n) : "";
    const mode=field("mode",20),fingerprint=field("fingerprint",80),hardware=field("hardware",256);
    const version=field("version",32),hostname=field("hostname",255);
    const name=field("name",180),email=field("email",254),phone=field("phone",48);
    if (!["refresh","activate","channels"].includes(mode) || !/^[a-f0-9]{64}$/.test(fingerprint) || !hardware ||
      !/^\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(version) || !hostname ||
      (mode==="activate" && (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))) throw new HttpError(400,"Invalid device");
    const ip=request.headers.get("x-real-ip") || request.headers.get("x-forwarded-for")?.split(",")[0] || "unknown";
    if (await consumeRateLimit("agent-"+mode,hashToken(ip),60000)>(mode==="activate"?8:90)) throw new HttpError(429,"Limit");
    const result=await agentExchange({mode,fingerprint,hardware,version,hostname,name,email,phone,channel:data.channel==="beta"?"beta":"stable"});
    const token=result.active && result.instance && process.env.WIVA_INSIGHTS_ENABLED==="1" ? issueAgentAccess(String(result.instance.id)) : undefined;
    return Response.json({...result,token},{headers:{"Cache-Control":"private, no-store"}});
  } catch(error) { return errorResponse(error); }
}
