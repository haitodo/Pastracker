import { useEffect, useState } from "react";
import { openExternalUrl, searchUnifiedHistory } from "../api";
import { EntityIcon } from "../components/EntityIcon";
import {
  copyTextToClipboard,
  formatDuration,
  formatIsoDateJa,
  type HistorySearchItemView,
  type HistorySearchKind,
} from "../types";

interface Props {
  dayCutoffHour: number;
  selectedId?: string;
  onInspectItem: (item: HistorySearchItemView) => void;
}

export function WebHistoryView({ dayCutoffHour, selectedId, onInspectItem }: Props) {
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<HistorySearchKind>("all");
  const [domainFilter, setDomainFilter] = useState<string | null>(null);
  // days === 0 means All-Time Hybrid Cloud (D1 hot + R2 cold + local unsynced)
  const [days, setDays] = useState(30);
  const [originFilter, setOriginFilter] = useState<number | null>(null);
  const [items, setItems] = useState<HistorySearchItemView[]>([]);
  const [r2PartitionsScanned, setR2PartitionsScanned] = useState(0);
  const [loading, setLoading] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [immediateSeq, setImmediateSeq] = useState(0);

  // Local SQLite retains 30 days across all synced devices; only >30d / All-Time needs Cloud D1+R2!
  const useCloud = days === 0 || days > 30;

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
          originKind: kindFilter === "app" ? null : originFilter,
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
  }, [query, kindFilter, domainFilter, days, originFilter, dayCutoffHour, useCloud, immediateSeq]);

  const handleCopyText = async (recordId: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedId(recordId);
      setTimeout(() => {
        setCopiedId((cur) => (cur === recordId ? null : cur));
      }, 1500);
    }
  };

  // 論理日ごとにグループ化
  const grouped = new Map<string, HistorySearchItemView[]>();
  for (const it of items) {
    const arr = grouped.get(it.logical_date) ?? [];
    arr.push(it);
    grouped.set(it.logical_date, arr);
  }

  return (
    <div className="flush-page">
      <div className="list-toolbar">
        <div style={{ display: "flex", alignItems: "center", gap: 8, flex: 1, minWidth: 220 }}>
          <input
            className="search-input"
            aria-label="履歴を検索"
            placeholder="タイトル・URL・アプリ名を検索（いつ頃見ていたか調べる・ページの再訪問）"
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
          {domainFilter && (
            <button
              type="button"
              className="pill-btn mono"
              style={{ flexShrink: 0, fontSize: 11 }}
              onClick={() => setDomainFilter(null)}
              title="ドメイン絞り込みを解除"
            >
              {domainFilter} ×
            </button>
          )}
        </div>
        <div className="controls-row">
          {r2PartitionsScanned > 0 && (
            <span
              className="badge-tag tabular"
              title="Cloudflare R2 辞書重複排除アーカイブを自動統合"
            >
              R2 保管庫 {r2PartitionsScanned}区分走査
            </span>
          )}
          <div className="segmented" role="group" aria-label="検索対象">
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
                className="seg-btn"
                aria-pressed={kindFilter === k}
                onClick={() => {
                  setKindFilter(k);
                  if (k === "app") setDomainFilter(null);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="segmented" role="group" aria-label="検索期間">
            {(
              [
                [1, "今日"],
                [7, "7日間"],
                [30, "30日間"],
                [90, "90日間"],
                [0, "全期間（D1+R2）"],
              ] as const
            ).map(([d, label]) => (
              <button
                key={d}
                type="button"
                className="seg-btn"
                aria-pressed={days === d}
                onClick={() => setDays(d)}
              >
                {label}
              </button>
            ))}
          </div>
          {kindFilter !== "app" && (
            <div className="segmented" role="group" aria-label="取得元">
              {(
                [
                  [null, "すべて"],
                  [0, "PC"],
                  [1, "同期モバイル"],
                ] as const
              ).map(([orig, label]) => (
                <button
                  key={String(orig)}
                  type="button"
                  className="seg-btn"
                  aria-pressed={originFilter === orig}
                  onClick={() => setOriginFilter(orig)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {items.length === 0 ? (
        <div className="card list-empty">
          {loading
            ? "タイトル・URL 履歴を検索しています..."
            : days === 0 || days > 30
              ? "一致する履歴が見つかりません（全期間検索には設定画面で pst_app_* トークンを登録してください）。"
              : "直近キャッシュに一致する履歴が見つかりません。「全期間（D1+R2）」に切り替えるとクラウド保管分も横断検索できます。"}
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
                        className="pill-btn"
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleCopyText(it.record_id, it.title);
                        }}
                      >
                        {copiedId === it.record_id ? "コピー済" : "タイトルコピー"}
                      </button>
                    ) : (
                      <div className="history-actions">
                        <button
                          type="button"
                          className="pill-btn primary"
                          onClick={(event) => {
                            event.stopPropagation();
                            void openExternalUrl(url);
                          }}
                          title="既定のブラウザでページを開く"
                        >
                          開く
                        </button>
                        <button
                          type="button"
                          className="pill-btn"
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleCopyText(it.record_id, url);
                          }}
                        >
                          {copiedId === it.record_id ? "コピー済" : "URLコピー"}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
