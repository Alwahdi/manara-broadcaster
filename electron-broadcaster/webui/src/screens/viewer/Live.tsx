import { useDeferredValue, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AppLink } from "@/components/AppLink";
import { api } from "@/lib/api";
import { QueryBoundary, EmptyState, ViewerSkeleton } from "@/components/States";
import { CategoryChips, ChannelTile, ContentSection } from "@/components/common";
import { filterChannels, getViewerChannels } from "./viewer-utils";

const FILTERS = [
  { value: "all", label: "الكل" },
  { value: "sports", label: "رياضة" },
  { value: "news", label: "أخبار" },
  { value: "movies", label: "أفلام" },
  { value: "kids", label: "أطفال" },
];
const PAGE_SIZE = 48;

export function Live() {
  const state = useQuery({ queryKey: ["viewer-state"], queryFn: api.viewerState, staleTime: 30_000, refetchOnWindowFocus: false });
  const [filter, setFilter] = useState("all");
  const [term, setTerm] = useState("");
  const [page, setPage] = useState(1);
  const delayedTerm = useDeferredValue(term);

  const channels = useMemo(() => {
    return getViewerChannels(state.data);
  }, [state.data]);

  const filtered = useMemo(() => {
    return filterChannels(channels, filter, delayedTerm);
  }, [channels, filter, delayedTerm]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages);
  const pageChannels = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  const featured = filtered.find((channel) => channel.enabled !== false && channel.enabled !== 0) || filtered[0] || channels[0];

  return (
    <div className="live-page">
      <section className="live-feature-card">
        <div className="live-pulse-field" aria-hidden />
        <div>
          <span className="badge badge-dot badge-live">مباشر</span>
          <h1>{featured?.name || "البث المباشر"}</h1>
          <p>{featured?.description || "كل القنوات المباشرة المتاحة في تجربة مصممة للمشاهدة السريعة والسلسة على كل الأجهزة."}</p>
          <div className="row">
            {featured ? (
              <AppLink href="/watch/channel/$id" params={{ id: String(featured.id) }} className="btn btn-primary">
                تشغيل القناة
              </AppLink>
            ) : null}
            <AppLink href="/live/guide" className="btn btn-ghost">دليل القنوات</AppLink>
          </div>
        </div>
        <div className="live-feature-art" aria-hidden>
          {featured?.logo ? <img src={featured.logo} alt="" /> : <span>بث</span>}
        </div>
      </section>

      <div className="viewer-filter-bar">
        <label className="search-shell">
          <span>بحث</span>
          <input
            value={term}
            onChange={(event) => { setTerm(event.target.value); setPage(1); }}
            placeholder="ابحث باسم القناة أو التصنيف"
          />
        </label>
        <CategoryChips items={FILTERS} value={filter} onChange={(value) => { setFilter(value); setPage(1); }} />
      </div>

      <QueryBoundary
        query={state}
        isEmpty={(d) => {
          const list = ((d.channels as unknown[]) || []).length
            ? (d.channels as unknown[])
            : [...((d.broadcast as unknown[]) || []), ...((d.iptv as unknown[]) || [])];
          return list.length === 0;
        }}
        empty={
          <EmptyState
            icon="W"
            title="لا توجد قنوات مباشرة"
            text="لا توجد قنوات متاحة حاليًا. ستظهر هنا عند توفر بث مباشر على الشبكة."
          />
        }
      >
        {() => filtered.length === 0 ? (
          <EmptyState
            icon="W"
            title="لا توجد نتائج مطابقة"
            text="جرّب إزالة الفلتر أو البحث باسم قناة مختلف."
          />
        ) : (
          <>
            <ContentSection title="يبث الآن" subtitle={`${filtered.length} قناة جاهزة للمشاهدة`}>
              <div className="live-channel-grid">
                {pageChannels.map((ch) => (
                  <ChannelTile key={String(ch.id)} channel={ch} href="/watch/channel/$id" />
                ))}
              </div>
              {pages > 1 ? <nav aria-label="صفحات قنوات البث" className="row" style={{ marginTop: 12, flexWrap: "wrap" }}>
                <button className="btn btn-sm btn-ghost" disabled={currentPage <= 1} onClick={() => setPage(currentPage - 1)}>السابق</button>
                <span>صفحة {currentPage} من {pages}</span>
                <button className="btn btn-sm btn-ghost" disabled={currentPage >= pages} onClick={() => setPage(currentPage + 1)}>التالي</button>
              </nav> : null}
            </ContentSection>
            <ContentSection title="جدول سريع" subtitle="نظرة عملية مناسبة للجوال والكمبيوتر">
              <div className="tv-guide-list">
                {filtered.slice(0, 12).map((channel) => (
                  <AppLink key={String(channel.id)} href="/watch/channel/$id" params={{ id: String(channel.id) }} className="tv-guide-row">
                    <span className="guide-time">الآن</span>
                    <span className="guide-logo">{channel.logo ? <img src={channel.logo} alt="" /> : "W"}</span>
                    <span className="guide-info">
                      <strong>{channel.name}</strong>
                      <small>{channel.group || channel.category || "بث مباشر"}</small>
                    </span>
                    <span className="badge badge-dot badge-live">مباشر</span>
                  </AppLink>
                ))}
              </div>
            </ContentSection>
          </>
        )}
      </QueryBoundary>
      {state.isLoading ? <ViewerSkeleton count={6} /> : null}
    </div>
  );
}
