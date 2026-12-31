import postgres from "postgres";
import {agentQueries} from "../src/lib/agent-queries.ts";
let pool;
function db() {
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = "/wiva";
  return pool ??= postgres(url.toString(), {max:3,prepare:false,connect_timeout:8,idle_timeout:15});
}
export const {consumeRateLimit,saveInsight,agentExchange,insightsReady}=agentQueries(db);
