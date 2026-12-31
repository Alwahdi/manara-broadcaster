-- Apply separately before enabling telemetry. No viewer identifiers or URLs.
create table if not exists wiva_insight_batches (
  tenant_id uuid not null references wiva_cloud_tenants(id) on delete cascade,
  network varchar(48) not null,
  batch_id uuid not null,
  bucket bigint not null,
  version varchar(32) not null,
  counts jsonb not null check(jsonb_typeof(counts)='object'),
  primary key(tenant_id, network, batch_id)
);
create index if not exists insight_time on wiva_insight_batches(tenant_id,bucket);
