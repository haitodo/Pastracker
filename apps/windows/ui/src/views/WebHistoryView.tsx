import { useEffect, useRef, useState } from "react";
import { openExternalUrl, searchUnifiedHistory } from "../api";
import { EntityIcon } from "../components/EntityIcon";
import { CheckIcon, CloseIcon, CopyIcon, ExternalLinkIcon, SearchIcon } from "../components/NavIcons";
import {
  copyTextToClipboard,
  formatIsoDateJa,
  historyTimingNote,
  historyUsage,
  type DeviceScope,
  type HistorySearchItemView,
  type HistorySearchKind,
  type UnifiedHistorySearchResponse,
} from "../types";

type SearchStatus = "loading" | "ready" | "failed";
type SearchResult = UnifiedHistorySearchResponse & { status: SearchStatus };

export interface HistoryHeaderSummary {
  count: number;
  status: SearchStatus;
  useCloud: boolean;
  r2PartitionsScanned: number;
}

export async function loadHistory(params: Parameters<typeof searchUnifiedHistory>[0]): Promise<SearchResult> {
  try {
    const response = await searchUnifiedHistory(params);
    return { ...response, status: "ready" };
  } catch {
    // IPC errors can contain raw server responses. Keep them out of UI state.
    return { status: "failed", items: [], r2_partitions_scanned: 0 };
  }
}

export function HistorySearchNotice({
  status, useCloud, onRetry, onReset,
}: {
  status: SearchStatus;
  useCloud: boolean;
  onRetry: () => void;
  onReset?: () => void;
}) {
  if (status === "failed") {
    return (
      <div className="card list-empty">
        <div role="alert">履歴を検索できませんでした。</div>
        <div className="list-empty-actions">
          <button type="button" className="pill-btn" onClick={onRetry}>再試行</button>
        </div>
      </div>
    );
  }
  return (
    <div className="card list-empty">
      <div role="status">
        {status === "loading"
          ? "履歴を検索しています..."
          : useCloud
            ? "一致する履歴が見つかりません（全期間検索には設定画面で pst_app_* トークンを登録してください）。"
            : "直近キャッシュに一致する履歴が見つかりません。「全期間」に切り替えるとクラウド保管分も横断検索できます。"}
      </div>
      {status === "ready" && onReset && (
        <div className="list-empty-actions">
          <button type="button" className="pill-btn" onClick={onReset}>絞り込みをリセット</button>
        </div>
      )}
    </div>
  );
}

interface Props {
  refreshTrigger?: number;
  dayCutoffHour: number;
  scope?: DeviceScope;
  selectedId?: string;
  onInspectItem: (item: HistorySearchItemView) => void;
  onSummaryChange?: (summary: HistoryHeaderSummary) => void;
}

// Put the page number before the URL so it remains visible in narrow windows.
function pageLabel(url: string): string {
  const match = /[?&](page|paged|pg|p|offset|start|first|b)=(\d{1,9})(?:&|$)/i.exec(url);
  if (match) {
    const key = match[1]!.toLowerCase();
    const label =
      key === "page" || key === "paged" || key === "pg" || key === "p"
        ? `${match[2]}ページ目`
        : `${match[1]}=${match[2]}`;
    return `${label}  ·  ${url}`;
  }
  const pathMatch = /\/page\/(\d{1,9})\/?(?:[?#]|$)/i.exec(url);
  if (pathMatch) {
    return `${pathMatch[1]}ページ目  ·  ${url}`;
  }
  return url;
}

export function WebHistoryView({
  refreshTrigger = 0,
  dayCutoffHour,
  scope = "all",
  selectedId,
  onInspectItem,
  onSummaryChange,
}: Props) {
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<HistorySearchKind>("all");
  const [domainFilter, setDomainFilter] = useState<string | null>(null);
  // days === 0 means All-Time Hybrid Cloud (D1 hot + R2 cold + local unsynced)
  const [days, setDays] = useState(30);
  const [result, setResult] = useState<SearchResult>({
    status: "loading", items: [], r2_partitions_scanned: 0,
  });
  const { status, items, r2_partitions_scanned: r2PartitionsScanned } = result;
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [immediateSeq, setImmediateSeq] = useState(0);
  const searchNow = () => setImmediateSeq((n) => n + 1);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const onSummaryChangeRef = useRef(onSummaryChange);
  onSummaryChangeRef.current = onSummaryChange;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Local SQLite retains 30 days across all synced devices; only >30d / All-Time needs Cloud D1+R2!
  const useCloud = days === 0 || days > 30;
  const localRevision = useCloud ? 0 : refreshTrigger;
  // Map the global title-bar device scope onto unified history origin_kind:
  // all -> null, windows -> 0 (PC), android -> 1 (mobile web and Android apps)
  const originKind = scope === "windows" ? 0 : scope === "android" ? 1 : null;

  useEffect(() => {
    let cancelled = false;
    setResult((prev) => prev.status === "loading" ? prev : { ...prev, status: "loading" });
    // Local SQLite is <2ms so 120ms feels instant; Cloud search uses 700ms debounce (0ms on Enter) to protect D1 rows_read
    const debounceMs = !useCloud ? 120 : query.trim().length > 0 ? 700 : 120;
    const timer = setTimeout(
      async () => {
        const next = await loadHistory({
          query,
          kind: kindFilter,
          domain: domainFilter,
          days: days === 0 ? null : days,
          originKind,
          dayCutoffHour,
          useCloud,
        });
        if (!cancelled) setResult(next);
      },
      immediateSeq > 0 ? 0 : debounceMs,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, kindFilter, domainFilter, days, originKind, dayCutoffHour, useCloud, immediateSeq, localRevision]);

  useEffect(() => {
    onSummaryChangeRef.current?.({
      count: items.length,
      status,
      useCloud,
      r2PartitionsScanned,
    });
  }, [items.length, status, useCloud, r2PartitionsScanned]);

  const handleCopyText = async (recordId: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedId(recordId);
      setTimeout(() => {
        setCopiedId((cur) => (cur === recordId ? null : cur));
      }, 1500);
    }
  };

  const hasActiveFilters =
    query.trim().length > 0 || kindFilter !== "all" || domainFilter !== null || days !== 30;

  const resetFilters = () => {
    setQuery("");
    setKindFilter("all");
    setDomainFilter(null);
    setDays(30);
    setImmediateSeq(0);
  };

  // 論理日ごとにグループ化
  const grouped = new Map<string, HistorySearchItemView[]>();
  for (const it of items) {
    const arr = grouped.get(it.logical_date) ?? [];
    arr.push(it);
    grouped.set(it.logical_date, arr);
  }

  return (
    <section className="tab-view" aria-label="履歴検索">
      {/* Row 1: Unified Primary Toolbar (Search + Period) */}
      <div className="tab-toolbar">
        <div className="tab-toolbar-left">
          <div className="toolbar-search">
            <SearchIcon className="toolbar-search-icon" />
            <input
              ref={searchInputRef}
              aria-label="履歴を検索"
              placeholder="タイトル・URL・アプリ名を検索…"
              value={query}
              onChange={(e) => {
                setImmediateSeq(0);
                setQuery(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") searchNow();
              }}
            />
            {query && (
              <button
                type="button"
                className="toolbar-search-clear"
                aria-label="検索をクリア"
                onClick={() => {
                  setImmediateSeq(0);
                  setQuery("");
                }}
              >
                <CloseIcon />
              </button>
            )}
          </div>
        </div>

        <div className="tab-toolbar-right">
          <div className="segmented" role="group" aria-label="検索期間">
            {(
              [
                [1, "今日", "今日"],
                [7, "7日", "過去7日間"],
                [30, "30日", "過去30日間"],
                [90, "90日", "過去90日間（クラウド横断）"],
                [0, "全期間", "全期間（D1 + R2 クラウド横断検索）"],
              ] as const
            ).map(([d, label, tip]) => (
              <button
                key={d}
                type="button"
                className="seg-btn"
                aria-pressed={days === d}
                onClick={() => setDays(d)}
                title={tip}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Row 2: Unified Kind & Domain Filter Strip */}
      <div className="tab-filterbar" role="toolbar" aria-label="検索対象">
        <div className="filterbar-chips">
          {(
            [
              ["all", "すべて"],
              ["web", "Web"],
              ["app", "アプリ"],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              className={`filter-chip ${kindFilter === k ? "active" : ""}`}
              aria-pressed={kindFilter === k}
              onClick={() => {
                setKindFilter(k);
                if (k === "app") setDomainFilter(null);
              }}
            >
              <span>{label}</span>
            </button>
          ))}

          {domainFilter && (
            <>
              <span className="filterbar-sep" aria-hidden="true" />
              <button
                type="button"
                className="filter-chip active filter-chip-removable mono"
                onClick={() => setDomainFilter(null)}
                title="ドメイン絞り込みを解除"
              >
                <span>{domainFilter}</span>
                <span aria-hidden="true">×</span>
              </button>
            </>
          )}

          {hasActiveFilters && (
            <button type="button" className="filterbar-reset-btn" onClick={resetFilters}>
              リセット
            </button>
          )}
        </div>

        <div className="filterbar-actions">
          {r2PartitionsScanned > 0 ? (
            <span
              className="badge-tag tabular"
              title="Cloudflare R2 辞書重複排除アーカイブを自動統合"
            >
              R2 {r2PartitionsScanned}区分走査
            </span>
          ) : (
            <span className="filterbar-meta">
              {useCloud ? "クラウド横断" : "ローカル30日"}
            </span>
          )}
        </div>
      </div>

      {/* Main Scrollable History List */}
      <div className="tab-scroll">
        {items.length === 0 ? (
          <HistorySearchNotice
            status={status}
            useCloud={useCloud}
            onRetry={searchNow}
            onReset={hasActiveFilters ? resetFilters : undefined}
          />
        ) : (
          <div className="card history-table">
            {Array.from(grouped.entries()).map(([date, rows]) => (
              <section key={date} aria-label={formatIsoDateJa(date)}>
                <h2 className="history-day tabular">
                  {formatIsoDateJa(date)} <span>{rows.length}件</span>
                </h2>
                {rows.map((it) => {
                  const isApp = it.item_kind === "app";
                  const domain = it.domain ?? "";
                  const url = it.url ?? "";
                  const appKey = it.app_key ?? it.subtitle;
                  const appName = it.app_name ?? it.subtitle;
                  const subtitle = isApp ? appName : url;
                  const pages = it.pages;
                  const isExpanded = expanded === it.record_id;
                  const [startTime, endTime] = it.time_label.split("–");
                  const timingNote = historyTimingNote(it);
                  return (
                    <div
                      key={`${it.item_kind}:${it.record_id}`}
                      className={`history-row${selectedId === it.record_id ? " selected-row" : ""}`}
                      onClick={() => onInspectItem(it)}
                    >
                      <time
                        className="tabular"
                        dateTime={new Date(it.start_at).toISOString()}
                        title={timingNote ?? it.time_label}
                      >
                        {startTime}{endTime && <span>–{endTime}</span>}
                      </time>
                      {isApp ? (
                        <span
                          style={{
                            display: "inline-grid",
                            placeItems: "center",
                          }}
                          title={appName}
                        >
                          <EntityIcon
                            entityKey={appKey}
                            displayName={appName}
                            entityType="app"
                            brandColor={it.brand_color}
                            size={24}
                          />
                        </span>
                      ) : (
                        <button
                          type="button"
                          style={{
                            background: "transparent",
                            border: "none",
                            padding: 0,
                            cursor: "pointer",
                            display: "inline-grid",
                            placeItems: "center",
                          }}
                          title={`${domain} で絞り込む`}
                          onClick={(event) => {
                            event.stopPropagation();
                            setDomainFilter((cur) => (cur === domain ? null : domain));
                          }}
                        >
                          <EntityIcon
                            entityKey={domain}
                            displayName={domain}
                            entityType="website"
                            brandColor={it.brand_color}
                            size={24}
                          />
                        </button>
                      )}
                      <button
                        type="button"
                        className="history-copy"
                        aria-current={selectedId === it.record_id}
                      >
                        <span className="history-title">{it.title || domain || appName}</span>
                        {(!isApp || it.title !== subtitle) && (
                          <span
                            className={isApp ? "history-url" : "mono history-url"}
                            title={subtitle}
                          >
                            {subtitle}
                          </span>
                        )}
                      </button>
                      <div className="history-badges">
                        {isApp ? (
                          it.origin_kind === 1 ? (
                            <span className="badge-tag android" title="Android アプリ">Android</span>
                          ) : (
                            <span className="badge-tag" title="Windows アプリ">Win</span>
                          )
                        ) : (
                          <>
                            {it.origin_kind === 1 && (
                              <span className="badge-tag android">同期モバイル</span>
                            )}
                            {pages && pages.length > 1 && (
                              <button
                                type="button"
                                className="row-action-btn"
                                aria-expanded={isExpanded}
                                aria-controls={isExpanded ? `pages-${it.record_id}` : undefined}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setExpanded(isExpanded ? null : it.record_id);
                                }}
                              >
                                {pages.length}ページ {isExpanded ? "▴" : "▾"}
                              </button>
                            )}
                          </>
                        )}
                        {it.active_sec > 0 && (
                          <span className="badge-tag tabular" title={timingNote ?? historyUsage(it, true)}>
                            {historyUsage(it)}
                          </span>
                        )}
                      </div>
                      {isApp ? (
                        <button
                          type="button"
                          className={`row-action-btn ${copiedId === it.record_id ? "is-copied" : ""}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleCopyText(it.record_id, it.title);
                          }}
                        >
                          {copiedId === it.record_id ? <CheckIcon /> : <CopyIcon />}
                          <span>
                            {copiedId === it.record_id
                              ? "コピー済"
                              : it.origin_kind === 1 ? "アプリ名コピー" : "タイトルコピー"}
                          </span>
                        </button>
                      ) : (
                        <div className="history-actions">
                          <button
                            type="button"
                            className="row-action-btn is-open"
                            onClick={(event) => {
                              event.stopPropagation();
                              void openExternalUrl(url);
                            }}
                            title="既定のブラウザでページを開く"
                          >
                            <ExternalLinkIcon />
                            <span>開く</span>
                          </button>
                          <button
                            type="button"
                            className={`row-action-btn ${copiedId === it.record_id ? "is-copied" : ""}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              void handleCopyText(it.record_id, url);
                            }}
                          >
                            {copiedId === it.record_id ? <CheckIcon /> : <CopyIcon />}
                            <span>{copiedId === it.record_id ? "コピー済" : "URLコピー"}</span>
                          </button>
                        </div>
                      )}
                      {pages && isExpanded && (
                        <ol
                          id={`pages-${it.record_id}`}
                          className="history-pages"
                          aria-label="閲覧したページ（新しい順）"
                          onClick={(event) => event.stopPropagation()}
                        >
                          {pages.map((page) => (
                            <li key={page.record_id}>
                              <time className="tabular" dateTime={new Date(page.visited_at).toISOString()}>
                                {page.time_label}
                              </time>
                              <button type="button" className="history-copy" title={page.url}
                                onClick={() => void openExternalUrl(page.url)}>
                                <span className="mono history-url">{pageLabel(page.url)}</span>
                              </button>
                              <button type="button" className="row-action-btn is-open"
                                onClick={() => void openExternalUrl(page.url)}>
                                <ExternalLinkIcon />開く
                              </button>
                              <button type="button" className="row-action-btn"
                                onClick={() => void handleCopyText(page.record_id, page.url)}>
                                {copiedId === page.record_id ? <CheckIcon /> : <CopyIcon />}
                                {copiedId === page.record_id ? "コピー済" : "URLコピー"}
                              </button>
                            </li>
                          ))}
                        </ol>
                      )}
                    </div>
                  );
                })}
              </section>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
