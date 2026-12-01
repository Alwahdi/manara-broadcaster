import { ChangeEvent, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Film, FolderOpen, Search } from "lucide-react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { AppLink } from "@/components/AppLink";
import { api, type LibraryBrowseEntry } from "@/lib/api";
import { QueryBoundary, EmptyState, ViewerSkeleton } from "@/components/States";
import { ContentSection, FavoriteButton, mediaKindLabel } from "@/components/common";
import { useLiveStatus } from "@/hooks/useLiveStatus";

const LIBRARY_UPLOAD_ACCEPT = [
  "video/*", "audio/*",
  ".mp4", ".m4v", ".mkv", ".webm", ".mov", ".avi", ".ts", ".flv", ".wmv",
  ".mp3", ".m4a", ".wav", ".flac", ".ogg", ".aac", ".wma", ".opus",
  ".srt", ".vtt", ".ass",
  ".pdf", ".epub", ".mobi", ".azw", ".azw3", ".cbz", ".cbr", ".djvu",
  ".txt", ".md", ".rtf", ".doc", ".docx", ".odt", ".ppt", ".pptx", ".xls", ".xlsx", ".csv",
  ".jpg", ".jpeg", ".jpe", ".jfif", ".png", ".webp", ".avif", ".gif", ".bmp",
].join(",");

/** Folder-first subscriber library view. */
export function LibraryFolders() {
  const queryClient = useQueryClient();
  const [sourceId, setSourceId] = useState<string>(() => typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("sourceId") || "");
  const [path, setPath] = useState<string>(() => typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("path") || "");
  const [term, setTerm] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadNotice, setUploadNotice] = useState("");
  const [uploadFailures, setUploadFailures] = useState<{ name: string; message: string }[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const viewer = useQuery({ queryKey: ["viewer-state"], queryFn: api.viewerState, staleTime: 30_000 });
  const canManageLibrary = viewer.data?.permissions?.manageLibrary === true;
  const params = useMemo(() => {
    const next: Record<string, string> = {};
    if (sourceId) next.sourceId = sourceId;
    if (path) next.path = path;
    if (canManageLibrary) next.manage = "1";
    return next;
  }, [sourceId, path, canManageLibrary]);
  const browse = useQuery({
    queryKey: ["library-browse", sourceId, path, canManageLibrary],
    queryFn: () => api.libraryBrowse(params),
    placeholderData: keepPreviousData,
    staleTime: 30 * 60_000,
    gcTime: 60 * 60_000,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const librarySearch = useQuery({
    queryKey: ["library-browse-search", searchTerm],
    queryFn: () => api.libraryBrowse({ search: searchTerm }),
    enabled: Boolean(searchTerm),
    staleTime: 10 * 60_000,
    gcTime: 30 * 60_000,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  useEffect(() => {
    const timer = window.setTimeout(() => setSearchTerm(term.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [term]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncFromHistory = () => {
      const query = new URLSearchParams(window.location.search);
      setSourceId(query.get("sourceId") || "");
      setPath(query.get("path") || "");
    };
    window.addEventListener("popstate", syncFromHistory);
    return () => window.removeEventListener("popstate", syncFromHistory);
  }, []);

  useLiveStatus({
    onEvent: (event) => {
      if (event.type !== "library") return;
      queryClient.invalidateQueries({ predicate: (query) => String(query.queryKey[0] || "").startsWith("library") });
    },
  });

  const prefetchFolder = (entry: LibraryBrowseEntry) => {
    if (!entry.sourceId) return;
    const nextSource = String(entry.sourceId);
    const nextPath = entry.path || "";
    queryClient.prefetchQuery({
      queryKey: ["library-browse", nextSource, nextPath, canManageLibrary],
      queryFn: () => api.libraryBrowse({ sourceId: nextSource, ...(nextPath ? { path: nextPath } : {}), ...(canManageLibrary ? { manage: "1" } : {}) }),
      staleTime: 5 * 60_000,
      gcTime: 20 * 60_000,
    });
  };

  const navigateTo = (nextSourceId: string, nextPath: string) => {
    setSourceId(nextSourceId);
    setPath(nextPath);
    const next = new URL(window.location.href);
    if (nextSourceId) next.searchParams.set("sourceId", nextSourceId); else next.searchParams.delete("sourceId");
    if (nextPath) next.searchParams.set("path", nextPath); else next.searchParams.delete("path");
    window.history.pushState({}, "", `${next.pathname}${next.search}${next.hash}`);
  };
  const openRoot = () => navigateTo("", "");
  const openSource = (id: string | number) => navigateTo(String(id), "");
  const openFolder = (entry: LibraryBrowseEntry) => {
    if (!entry.sourceId) return;
    setTerm("");
    setSearchTerm("");
    navigateTo(String(entry.sourceId), entry.path || "");
  };

  const uploadFiles = async (event: ChangeEvent<HTMLInputElement>, destinationId: number | string, folderPath: string) => {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    if (!files.length) return;
    setUploading(true);
    setUploadProgress(0);
    setUploadNotice("");
    setUploadFailures([]);
    const failures: typeof uploadFailures = [];
    try {
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index];
        try {
          await api.uploadLibraryFile(destinationId, folderPath, file, (percent) => {
            setUploadProgress(Math.min(99, Math.round(((index + percent / 100) / files.length) * 100)));
          });
        } catch (error) {
          failures.push({ name: file.name, message: error instanceof Error ? error.message : "تعذر رفع الملف." });
        }
      }
      const saved = files.length - failures.length;
      setUploadFailures(failures);
      setUploadNotice(saved === 0 ? "تعذّر رفع الملفات المحددة." : `الملفات التي تم رفعها ${saved.toLocaleString("ar")} من ${files.length.toLocaleString("ar")}.`);
      if (saved) {
        await queryClient.invalidateQueries({ predicate: (query) => String(query.queryKey[0] || "").startsWith("library") });
      }
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="library-page">
      <section className="library-hero">
        <span className="badge">محتوى الشبكة</span>
        <h1>الاستراحة</h1>
        <p>تصفّح الأقسام والمجلدات المتاحة وشاهد المحتوى مباشرة من داخل الشبكة.</p>
        <div className="library-hero-orbits" aria-hidden>
          <span />
          <span />
          <span />
        </div>
      </section>
      <QueryBoundary
        query={browse}
        isEmpty={() => false}
        empty={null}
      >
        {(data) => {
          const q = term.trim().toLowerCase();
          const localMatches = data.entries.filter((entry) => {
            const matchesTerm = !q || `${entry.name} ${entry.path || ""} ${entry.media?.title || ""}`.toLowerCase().includes(q);
            return matchesTerm;
          });
          const entries = searchTerm ? (librarySearch.data?.entries || localMatches) : localMatches;
          const singleSourceMode = (data.sources?.length || 0) === 1;
          const parentPath = data.breadcrumbs.length > 1 ? data.breadcrumbs.at(-2)?.path || "" : "";
          const canGoBack = Boolean(sourceId || path);
          const onlineSources = (data.sources || []).filter((source) => source.online !== false);
          const destination = data.source || (!sourceId && onlineSources.length === 1 ? onlineSources[0] : null);
          const canUpload = destination != null && destination.online !== false && !browse.isPlaceholderData;
          return (
            <section className="folder-browser" aria-label="تصفح الاستراحة">
              {browse.isFetching && !browse.isLoading ? <div className="folder-refresh-line" aria-hidden /> : null}
              <div className="viewer-filter-bar">
                <label className="search-shell">
                  <Search size={19} aria-hidden />
                  <input value={term} onChange={(event) => setTerm(event.target.value)} placeholder="ابحث في الاستراحة" />
                </label>
              </div>
              {librarySearch.isFetching ? <div className="folder-refresh-line" aria-label="جاري البحث" /> : null}
              <nav className="folder-breadcrumbs" aria-label="تنقل الاستراحة">
                {canGoBack ? (
                  <button
                    type="button"
                    className="folder-back-button"
                    onClick={() => path ? navigateTo(sourceId, parentPath) : openRoot()}
                    aria-label="العودة إلى المجلد السابق"
                  >
                    <ArrowRight size={18} aria-hidden />
                    <span>رجوع</span>
                  </button>
                ) : null}
                <button type="button" onClick={openRoot}>الاستراحة</button>
                {data.source && !singleSourceMode ? (
                  <>
                    <span>/</span>
                    <button type="button" onClick={() => openSource(data.source!.id)}>
                      {data.source.name || data.source.label || "قسم"}
                    </button>
                  </>
                ) : null}
                {data.breadcrumbs.map((crumb) => (
                  <span key={crumb.path} className="folder-crumb">
                    <span>/</span>
                    <button type="button" onClick={() => navigateTo(sourceId, crumb.path)}>{crumb.name}</button>
                  </span>
                ))}
              </nav>
              {canManageLibrary ? (
                <aside className="library-manager-bar" aria-label="إدارة المجلد الحالي">
                  <div>
                    <span>الرفع إلى الاستراحة</span>
                    <strong>{data.breadcrumbs.at(-1)?.name || destination?.name || destination?.label || "اختر وجهة الرفع"}</strong>
                    <small role="status">{uploading ? `جارٍ الرفع ${uploadProgress}%` : uploadNotice || (canUpload ? "اختر ملفاتك لرفعها إلى هذا المجلد." : onlineSources.length ? "اختر قسمًا متاحًا للرفع." : "أضف مجلدًا من إدارة المكتبة لبدء الرفع.")}</small>
                    {uploadFailures.length ? <ul className="library-upload-errors" role="alert">
                      {uploadFailures.map(({ name, message }, index) => <li key={`${name}-${index}`}>{name} — {message}</li>)}
                    </ul> : null}
                  </div>
                  <div className="library-manager-actions">
                    {!sourceId && onlineSources.length > 1 ? (
                      <select className="input" aria-label="قسم الرفع" value="" disabled={uploading || browse.isPlaceholderData} onChange={(event) => openSource(event.target.value)}>
                        <option value="" disabled>اختر قسمًا</option>
                        {onlineSources.map((source) => <option key={source.id} value={source.id}>{source.name || source.label}</option>)}
                      </select>
                    ) : null}
                    {destination ? <>
                      <input ref={fileInput} type="file" hidden multiple accept={LIBRARY_UPLOAD_ACCEPT}
                        onChange={(event) => void uploadFiles(event, destination.id, data.path)} />
                      <button type="button" className="btn btn-primary" disabled={uploading || !canUpload} onClick={() => fileInput.current?.click()}>
                        {uploading ? "جارٍ الرفع…" : "رفع محتوى"}
                      </button>
                    </> : null}
                  </div>
                  {uploading ? <span className="library-upload-progress" role="progressbar" aria-label="تقدم رفع الملفات" aria-valuenow={uploadProgress}><i style={{ width: `${uploadProgress}%` }} /></span> : null}
                </aside>
              ) : null}
              <ContentSection title={data.source ? "محتوى القسم" : "أقسام الاستراحة"} subtitle="تصفّح المحتوى المتاح داخل الشبكة">
                {entries.length ? (
                  <div className="folder-grid">
                    {entries.map((entry) =>
                      entry.type === "folder" ? (
                        <FolderCard
                          key={`${entry.sourceId || "root"}-${entry.path || entry.name}`}
                          entry={entry}
                          onOpen={() => openFolder(entry)}
                          onPrefetch={() => prefetchFolder(entry)}
                        />
                      ) : (
                        <MediaFileCard key={`${entry.media?.id || entry.path}`} entry={entry} />
                      ),
                    )}
                  </div>
                ) : (
                  <EmptyState
                    icon="W"
                    title={searchTerm ? "لا توجد نتائج" : "لا يوجد محتوى متاح حاليًا"}
                    text={searchTerm ? "جرّب كلمة أخرى أو اكتب جزءًا من اسم المحتوى." : "ستظهر الأقسام هنا عند توفر محتوى جديد على الشبكة."}
                  />
                )}
              </ContentSection>
              {browse.isLoading ? <ViewerSkeleton variant="folders" count={6} /> : null}
            </section>
          );
        }}
      </QueryBoundary>
    </div>
  );
}

function FolderCard({ entry, onOpen, onPrefetch }: { entry: LibraryBrowseEntry; onOpen: () => void; onPrefetch?: () => void }) {
  return (
    <button type="button" className="folder-card folder-card-cinematic" onClick={onOpen} onPointerEnter={onPrefetch} onFocus={onPrefetch}>
      <div className="folder-card-art">
        <ArtworkImage src={entry.cover} kind="folder" />
        {!entry.online ? <span className="offline-ribbon">غير متاح حاليًا</span> : null}
      </div>
      <div className="folder-card-body">
        <span className="folder-card-title">{entry.name}</span>
        <span className="folder-card-sub">{entry.count || 0} عنصر</span>
      </div>
    </button>
  );
}

function MediaFileCard({ entry }: { entry: LibraryBrowseEntry }) {
  const item = entry.media;
  const title = item?.title || item?.name || entry.name;
  const mediaId = item?.id ? String(item.id) : "";
  if (!mediaId) {
    return (
      <div className="folder-card folder-file-card" aria-disabled="true">
        <div className="folder-card-art">
          <ArtworkImage src={entry.cover} kind="media" />
          <span className="offline-ribbon">غير جاهز</span>
        </div>
        <div className="folder-card-body">
          <span className="folder-card-title">{title}</span>
          <span className="folder-card-sub">هذا المحتوى غير جاهز للمشاهدة الآن</span>
        </div>
      </div>
    );
  }
  return (
    <div className="folder-card-wrap">
      <AppLink
        href="/watch/media/$id"
        params={{ id: mediaId }}
        className="folder-card folder-file-card"
      >
        <div className="folder-card-art">
          <ArtworkImage src={entry.cover} kind="media" />
          {!entry.online ? <span className="offline-ribbon">غير متاح حاليًا</span> : null}
        </div>
        <div className="folder-card-body">
          <span className="folder-card-title">{title}</span>
          <span className="folder-card-sub">{item?.category || mediaKindLabel(item?.kind)}</span>
        </div>
      </AppLink>
      <FavoriteButton mediaId={mediaId} />
    </div>
  );
}

function ArtworkImage({ src, kind }: { src?: string; kind: "folder" | "media" }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  if (src && !failed) {
    return <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />;
  }
  return (
    <span className="folder-art-placeholder" aria-hidden>
      {kind === "folder" ? <FolderOpen size={34} /> : <Film size={34} />}
    </span>
  );
}
