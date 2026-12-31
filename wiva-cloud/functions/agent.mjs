// Bundle from wiva-cloud using esbuild --bundle --platform=node --format=esm
// --alias:@/lib/db=./functions/database.mjs --outfile=index.mjs
import {GET,POST} from "../src/app/api/agent/route.ts";
import {resolveAgent} from "../src/lib/agent-access.ts";
import {hashToken} from "../src/lib/crypto.ts";
import {batch} from "../src/insights/validate.ts";
import {saveInsight,consumeRateLimit} from "./database.mjs";
export default {
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api/agent" && req.method === "GET") return GET();
    if (req.method !== "POST" || req.headers.has("origin") ||
        req.headers.get("content-type") !== "application/json") return new Response(null,{status:403});
    try {
      if(path==="/api/agent") return POST(req);
      if(path!=="/api/insights") return new Response(null,{status:404});
      const network=resolveAgent(req.headers.get("authorization") || "");
      if(!network) return new Response(null,{status:401});
      const size=Number(req.headers.get("content-length"));
      if(!size || size>16384) return new Response(null,{status:413});
      if(await consumeRateLimit("insights",hashToken(network),60000)>60) return new Response(null,{status:429});
      const row=batch(await req.json().catch(()=>null),Math.floor(Date.now()/3600000));
      if(!row) return new Response(null,{status:400});
      await saveInsight(network,row.id,row.hour,row.version,row.counts);
      return Response.json({id:row.id},{headers:{"cache-control":"no-store"}});
    } catch { return new Response(null,{status:503}); }
  }
};
