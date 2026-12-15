import { useEffect, useRef, useState } from "react";
import { openExternalUrl, searchUnifiedHistory } from "../api";
import { EntityIcon } from "../components/EntityIcon";
import { CheckIcon, CloseIcon, CopyIcon, ExternalLinkIcon, SearchIcon } from "../components/NavIcons";
import {
  copyTextToClipboard,
  formatDuration,
  formatIsoDateJa,
  type DeviceScope,
  type HistorySearchItemView,
  type HistorySearchKind,
} from "../types";

export interface HistoryHeaderSummary {
  count: number;
  loading: boolean;
  useCloud: boolean;
  r2PartitionsScanned: number;
}

interface Props {
  dayCutoffHour: number;
  scope?: DeviceScope;
  onChangeScope?: (scope: DeviceScope) => void;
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
  dayCutoffHour,
  scope = "all",
  onChangeScope,
  selectedId,
  onInspectItem,
  onSummaryChange,
}: Props) {
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<HistorySearchKind>("all");
  const [domainFilter, setDomainFilter] = useState<string | null>(null);
  // days === 0 means All-Time Hybrid Cloud (D1 hot + R2 cold + local unsynced)
  const [days, setDays] = useState(30);
  const [items, setItems] = useState<HistorySearchItemView[]>([]);
  const [r2PartitionsScanned, setR2PartitionsScanned] = useState(0);
  const [loading, setLoading] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [immediateSeq, setImmediateSeq] = useState(0);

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
  // Map the global title-bar device scope onto unified history origin_kind:
  // all -> null, windows -> 0 (PC), android -> 1 (synced mobile web)
  const originKind = scope === "windows" ? 0 : scope === "android" ? 1 : null;

  useEffect(() => {
    let cancelled = false;
    // Local SQLite is <2ms so 120ms feels instant; Cloud search uses 700ms debounce (0ms on Enter) to protect D1 rows_read
    const debounceMs = !useCloud ? 120 : query.trim().length > 0 ? 700 : 120;
    const timer = setTimeout(
      () => {
        setLoading(true);
        searchUnifiedHistory({
          query,
          kind: kindFilter,
          domain: domainFilter,
          days: days === 0 ? null : days,
          originKind,
          dayCutoffHour,
          useCloud,
        })
          .then((res) => {
            if (cancelled) return;
            setItems(res.items);
            setR2PartitionsScanned(res.r2_partitions_scanned);
          })
          .catch(() => {
            if (cancelled) return;
            setItems([]);
            setR2PartitionsScanned(0);
          })
          .finally(() => {
            if (!cancelled) setLoading(false);
          });
      },
      immediateSeq > 0 ? 0 : debounceMs,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, kindFilter, domainFilter, days, originKind, dayCutoffHour, useCloud, immediateSeq]);

  useEffect(() => {
    onSummaryChangeRef.current?.({
      count: items.length,
      loading,
      useCloud,
      r2PartitionsScanned,
    });
  }, [items.length, loading, useCloud, r2PartitionsScanned]);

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

  const isAndroidAppOnly = scope === "android" && kindFilter === "app";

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
                if (e.key === "Enter") {
                  setImmediateSeq((n) => n + 1);
                }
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
          <div className="card list-empty">
            <div>
              {loading
                ? "タイトル・URL 履歴を検索しています..."
                : isAndroidAppOnly
                  ? "Android 端末のアプリ画面タイトルは記録対象外です。Web 履歴を見るか、対象デバイスを切り替えてください。"
                  : days === 0 || days > 30
                    ? "一致する履歴が見つかりません（全期間検索には設定画面で pst_app_* トークンを登録してください）。"
                    : "直近キャッシュに一致する履歴が見つかりません。「全期間」に切り替えるとクラウド保管分も横断検索できます。"}
            </div>
            {!loading && (isAndroidAppOnly || hasActiveFilters) && (
              <div className="list-empty-actions">
                {isAndroidAppOnly && (
                  <button
                    type="button"
                    className="pill-btn primary"
                    onClick={() => setKindFilter("web")}
                  >
                    Web 履歴を表示
                  </button>
                )}
                {isAndroidAppOnly && onChangeScope && (
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => onChangeScope("all")}
                  >
                    デバイスを「すべて」にする
                  </button>
                )}
                {!isAndroidAppOnly && hasActiveFilters && (
                  <button type="button" className="pill-btn" onClick={resetFilters}>
                    絞り込みをリセット
                  </button>
                )}
              </div>
            )}
          </div>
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
                  const pages = it.pages;
                  const isExpanded = expanded === it.record_id;
                  return (
                    <div
                      key={`${it.item_kind}:${it.record_id}`}
                      className={`history-row${selectedId === it.record_id ? " selected-row" : ""}`}
                      onClick={() => onInspectItem(it)}
                    >
                      <time
                        className="tabular"
                        dateTime={new Date(it.start_at).toISOString()}
                        title={it.time_label}
                      >
                        {it.time_label}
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
                        <span
                          className={isApp ? "history-url" : "mono history-url"}
                          title={isApp ? appName : url}
                        >
                          {isApp ? appName : url}
                        </span>
                      </button>
                      <div className="history-badges">
                        {isApp ? (
                          <>
                            <span className="badge-tag">アプリ</span>
                            {it.active_sec > 0 && (
                              <span className="badge-tag tabular">
                                利用 {formatDuration(it.active_sec)}
                              </span>
                            )}
                          </>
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
                            {it.active_sec > 0 && (
                              <span className="badge-tag tabular">
                                閲覧 {formatDuration(it.active_sec)}
                              </span>
                            )}
                          </>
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
                          <span>{copiedId === it.record_id ? "コピー済" : "タイトルコピー"}</span>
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
