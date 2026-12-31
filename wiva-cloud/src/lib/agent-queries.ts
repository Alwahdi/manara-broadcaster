import { tenantId } from "@/lib/env";
type QueryTag = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<Record<string, unknown>[]>;
export function agentQueries(sql:()=>QueryTag) {
async function consumeRateLimit(scope: string, keyHash: string, windowMs: number) {
  const query = sql();
  const expiresAt = new Date(Date.now() + windowMs).toISOString();
  const rows = await query`
    insert into wiva_cloud_rate_limits (tenant_id, scope, key_hash, count, expires_at)
    values (${tenantId()}, ${scope}, ${keyHash}, 1, ${expiresAt})
    on conflict (tenant_id, scope, key_hash) do update set
      count=case when wiva_cloud_rate_limits.expires_at <= now() then 1 else wiva_cloud_rate_limits.count + 1 end,
      expires_at=case when wiva_cloud_rate_limits.expires_at <= now() then excluded.expires_at else wiva_cloud_rate_limits.expires_at end
    returning count
  `;
  return Number(rows[0]?.count || 1);
}

async function saveInsight(network: string, id: string, hour: number, version: string, counts: Record<string,number>) {
  const query = sql();
  await query`
    with prune as (
      delete from wiva_insight_batches
      where tenant_id=${tenantId()} and bucket < floor(extract(epoch from now())/3600)-719
    )
    insert into wiva_insight_batches(tenant_id,network,batch_id,bucket,version,counts)
    values (${tenantId()},${network},${id},${hour},${version},${JSON.stringify(counts)}::text::jsonb)
    on conflict (tenant_id,network,batch_id) do nothing
  `;
}

async function agentExchange(info:{
  mode:string; fingerprint:string; hardware:string; version:string; hostname:string;
  channel:string; name:string; email:string; phone:string;
}) {
  const q=sql();
  const {fingerprint,hardware,version,hostname,channel}=info;
  if (info.mode==="activate") {
    await q`insert into platform_app_instances
      (machine_fingerprint,hardware_id,tenant_name,contact_email,contact_phone,hostname,app_version,install_channel,status,features,last_seen_at)
      values (${fingerprint},${hardware},${info.name},${info.email},${info.phone},${hostname},${version},${channel},'pending','{}'::jsonb,now())
      on conflict (machine_fingerprint) do update set tenant_name=excluded.tenant_name,
      contact_email=excluded.contact_email,contact_phone=excluded.contact_phone
      where platform_app_instances.status='pending' and platform_app_instances.hardware_id=excluded.hardware_id`;
  }
  const [instance]=await q`update platform_app_instances set last_seen_at=now(),app_version=${version},hostname=${hostname}
    where machine_fingerprint=${fingerprint} and hardware_id=${hardware}
    returning id,status,features,plan,subscription_expires_at,max_devices,activated_at,last_seen_at,tenant_name,contact_email,contact_phone`;
  const active=instance?.status==="active" && (!instance.subscription_expires_at || Date.parse(String(instance.subscription_expires_at))>Date.now());
  if (info.mode==="channels") {
    const features=instance?.features as Record<string,unknown> | undefined;
    if (!active || features?.iptv !== true) return {channels:[]};
    const channels=await q`select id,name,url,logo_url,category,headers,transfer_limit_bytes
      from cloud_iptv_channels where is_active=true order by sort_order,name`;
    return {channels};
  }
  const [policy]=await q`select channel,latest_version,minimum_version,mandatory,notes,rollout_percent
    from platform_update_policies where channel=${channel} and is_active=true order by created_at desc limit 1`;
  return {instance:instance || null,policy:policy || null,active};
}

async function insightsReady() {
  const q=sql();
  const [r]=await q`select exists(select 1 from wiva_cloud_tenants where id=${tenantId()}) and
    to_regclass('public.platform_app_instances') is not null and
    to_regclass('public.wiva_insight_batches') is not null and
    to_regclass('public.cloud_iptv_channels') is not null as ready`;
  return r?.ready===true;
}
  return {consumeRateLimit,saveInsight,agentExchange,insightsReady};
}
