import { useDeferredValue, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useAppNavigate } from "@/components/AppLink";
import { ApiError, api, type Channel } from "@/lib/api";
import { PageHeader } from "@/components/common";
import { MutationError } from "@/components/States";
import { channelSearchText, matchesChannelSearch } from "@/lib/channel-search";

const PAGE_SIZE = 60;
const NO_CHANNELS: Channel[] = [];
const PREVIEW_ERRORS = new Set(["catalog_too_large", "invalid_playlist", "fetch_failed", "hls_source_required", "invalid_iptv_url"]);

/** Two-phase IPTV import: preview then commit selected channels. */
export function AdminIptvImport() {
  const navigate = useAppNavigate();
  const qc = useQueryClient();
  const [mode, setMode] = useState<"url" | "text">("url");
  const [url, setUrl] = useState("");
  const [text, setText] = useState("");
  const [liveOnly, setLiveOnly] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const [page, setPage] = useState(1);
  const delayedQuery = useDeferredValue(query);

  const preview = useMutation({
    mutationFn: () => api.iptvImportPreview(mode === "url" ? { url, liveOnly } : { content: text, liveOnly }),
    onSuccess: (data) => {
      setSelected(data.channels.length === 1 ? new Set([String(data.channels[0].id)]) : new Set());
      setQuery(""); setGroup(""); setPage(1);
    },
  });

  const commit = useMutation({
    mutationFn: () => {
      const channels = (preview.data?.channels || []).filter((c) =>
        selected.has(String(c.id ?? c.name)),
      );
      return api.iptvImportCommit({ channels });
    },
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["admin-state"] }),
        qc.invalidateQueries({ queryKey: ["viewer-state"] }),
      ]);
      setSelected(new Set());
    },
  });

  const channels = preview.data?.channels || NO_CHANNELS;
  const indexed = useMemo(() => channels.map(channel => ({ channel,
    search: channelSearchText(`${channel.name} ${channel.group || ""}`),
  })), [channels]);
  const groups = useMemo(() => [...new Set(channels.map(channel => channel.group || "").filter(Boolean))].sort((a, b) => a.localeCompare(b, "ar")), [channels]);
  const filtered = useMemo(() => {
    const terms = channelSearchText(delayedQuery).split(" ").filter(Boolean);
    return indexed.filter(({ channel, search }) => (!group || channel.group === group) && matchesChannelSearch(search, terms));
  }, [delayedQuery, group, indexed]);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages);
  const visibleRows = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
  const busy = preview.isPending || commit.isPending;
  const previewErrorCode = preview.error instanceof ApiError && preview.error.body && typeof preview.error.body === "object" && "error" in preview.error.body
    ? String(preview.error.body.error) : "";
  const previewMessage = preview.error instanceof ApiError && (PREVIEW_ERRORS.has(previewErrorCode) || preview.error.status === 0) ? preview.error.message : "";

  function resetPreview() {
    preview.reset();
    commit.reset();
    setSelected(new Set());
  }

  function selectFiltered() {
    const keys = filtered.map(({ channel }) => String(channel.id));
    setSelected(prev => new Set([...prev, ...keys]));
  }

  function toggle(key: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  return (
    <div style={{ maxWidth: 900 }}>
      <PageHeader title="استيراد IPTV" subtitle="عاين القنوات قبل إضافتها، واختر ما تريد فقط" />

      <div className="card card-pad">
        <div className="row" style={{ marginBottom: 14 }}>
          <button className={`btn btn-sm ${mode === "url" ? "btn-primary" : "btn-ghost"}`} disabled={busy} onClick={() => { if (mode !== "url") resetPreview(); setMode("url"); }}>رابط M3U</button>
          <button className={`btn btn-sm ${mode === "text" ? "btn-primary" : "btn-ghost"}`} disabled={busy} onClick={() => { if (mode !== "text") resetPreview(); setMode("text"); }}>لصق المحتوى</button>
        </div>
        {mode === "url" ? (
          <div className="field">
            <label htmlFor="iptv-import-url">رابط قائمة M3U أو بث M3U8</label>
            <input id="iptv-import-url" className="input mono" dir="ltr" type="password" autoComplete="off" disabled={busy} value={url} onChange={(e) => { setUrl(e.target.value); resetPreview(); }} placeholder="http://…/playlist.m3u" />
          </div>
        ) : (
          <div className="field">
            <label htmlFor="iptv-import-text">محتوى M3U</label>
            <textarea id="iptv-import-text" className="textarea mono" dir="ltr" disabled={busy} value={text} onChange={(e) => { setText(e.target.value); resetPreview(); }} placeholder="#EXTM3U…" />
          </div>
        )}
        <label className="row" style={{ marginBlock: 12 }}><input type="checkbox" checked={liveOnly} disabled={busy} onChange={(e) => { setLiveOnly(e.target.checked); resetPreview(); }} /> القنوات المباشرة فقط</label>
        <button className="btn btn-primary" onClick={() => { commit.reset(); preview.mutate(); }} disabled={busy || !(mode === "url" ? url.trim() : text.trim())}>
          {preview.isPending ? "جارٍ التحليل…" : "معاينة القنوات"}
        </button>
        {previewMessage ? <p role="alert" style={{ color: "var(--danger)" }}>{previewMessage}</p> : <MutationError mutation={preview} action="معاينة القنوات" />}
      </div>
      <MutationError mutation={commit} action="إضافة القنوات المحددة" />
      {commit.isSuccess ? <div className="card card-pad" style={{ marginTop: 20 }} role="status">
        أضيفت {commit.data.added} قناة{commit.data.skipped ? `، وتُخطّيت ${commit.data.skipped} قناة مكررة` : ""}.
        <button className="btn btn-sm btn-ghost" onClick={() => navigate("/live")}>فتح البث المباشر</button>
      </div> : null}

      {preview.data?.sourceType === "stream" ? (
        <p className="state-text" role="status">هذا رابط بث لقناة واحدة؛ سيُحفظ الرابط الأصلي دون استيراد مقاطع الفيديو المؤقتة.</p>
      ) : null}
      {preview.isSuccess ? (
        channels.length === 0 ? (
          <div className="state" style={{ marginTop: 20 }}>
            <div className="state-icon">📭</div>
            <div className="state-title">لم يتم العثور على قنوات</div>
            <p className="state-text">تأكد من صحة الرابط أو المحتوى.</p>
          </div>
        ) : (
          <div className="card card-pad" style={{ marginTop: 20 }}>
            {preview.data?.sourceType !== "stream" ? <>
              <div className="field">
                <label htmlFor="iptv-import-search">ابحث في القنوات</label>
                <input id="iptv-import-search" className="input" type="search" value={query} disabled={busy} placeholder="مثل beIN SPORTS MAX 1" onChange={(e) => { setQuery(e.target.value); setPage(1); }} />
              </div>
              {groups.length ? <div className="field">
                <label htmlFor="iptv-import-group">التصنيف</label>
                <select id="iptv-import-group" className="input" value={group} disabled={busy} onChange={(e) => { setGroup(e.target.value); setPage(1); }}>
                  <option value="">كل التصنيفات</option>
                  {groups.map(value => <option value={value} key={value}>{value}</option>)}
                </select>
              </div> : null}
              {preview.data?.skippedOnDemand ? <p className="state-text">تم استبعاد {preview.data.skippedOnDemand.toLocaleString("ar")} مدخل من الأفلام والمسلسلات.</p> : null}
            </> : null}
            <div className="row" style={{ marginBlock: 12, flexWrap: "wrap" }}>
              <strong role="status">{filtered.length.toLocaleString("ar")} من {channels.length.toLocaleString("ar")} قناة · محدد {selected.size.toLocaleString("ar")}</strong>
              {filtered.length > 1 ? <button className="btn btn-sm btn-ghost" onClick={selectFiltered} disabled={busy || query !== delayedQuery}>تحديد النتائج</button> : null}
              {selected.size ? <button className="btn btn-sm btn-ghost" onClick={() => setSelected(new Set())} disabled={busy}>إلغاء التحديد</button> : null}
              <button className="btn btn-primary" onClick={() => commit.mutate()} disabled={commit.isPending || selected.size === 0}>
                {commit.isPending ? "جارٍ الإضافة…" : `إضافة ${selected.size}`}
              </button>
            </div>
            {!filtered.length ? <p className="state-text" role="status">لا توجد قنوات تطابق البحث أو التصنيف.</p> : null}
            <div style={{ maxHeight: 520, overflowY: "auto" }}>
              {visibleRows.map(({ channel: ch }) => {
                const key = String(ch.id ?? ch.name);
                return (
                  <label key={key} className="explorer-item" style={{ cursor: "pointer" }}>
                    <input type="checkbox" disabled={commit.isPending} checked={selected.has(key)} onChange={() => toggle(key)} />
                    <span className="grow" style={{ minWidth: 0, overflowWrap: "anywhere" }}><bdi>{ch.name}</bdi>{ch.group ? <small className="state-text" style={{ display: "block" }}><bdi>{ch.group}</bdi></small> : null}</span>
                  </label>
                );
              })}
            </div>
            {pages > 1 ? <nav aria-label="صفحات نتائج الاستيراد" className="row" style={{ marginTop: 14, flexWrap: "wrap" }}>
              <button className="btn btn-sm btn-ghost" disabled={currentPage <= 1 || busy} onClick={() => setPage(currentPage - 1)}>السابق</button>
              <span>صفحة {currentPage} من {pages}</span>
              <button className="btn btn-sm btn-ghost" disabled={currentPage >= pages || busy} onClick={() => setPage(currentPage + 1)}>التالي</button>
            </nav> : null}
          </div>
        )
      ) : null}
    </div>
  );
}
