import { categoryAccent } from "../categoryAccent";
import { useState, type CSSProperties } from "react";
import { EntityIcon } from "./EntityIcon";
import {
  formatDuration,
  type DetailPeriod,
  type SitePageUsage,
  type SiteUsageGroup,
} from "../types";

const UNKNOWN_SITE_KEY = "\u0000unknown";
const DEFAULT_GROUP_LIMIT = 6;
const DEFAULT_PAGE_LIMIT = 5;

function siteGroupKey(group: SiteUsageGroup): string {
  return group.domain ?? UNKNOWN_SITE_KEY;
}

interface Props {
  entityKey: string;
  entityType: string;
  isBrowser: boolean;
  brandColor: string;
  period: DetailPeriod;
  totalSec: number;
  siteGroups: SiteUsageGroup[];
  pageUsages: SitePageUsage[];
  windowTitles: SitePageUsage[];
  onChangePeriod: (period: DetailPeriod) => void;
  onInspectDomain?: (domainKey: string) => void;
}

/**
 * 右サイドバー内の活動内訳セクション。
 * - ブラウザ: ドメイン → ページタイトル の2階層アコーディオン（未識別は常に末尾）
 * - 個別サイト: ページ別滞在時間ランキング
 * - 通常アプリ: ウィンドウタイトル別滞在時間ランキング
 */
export function SiteGroupedBreakdown({
  entityType,
  isBrowser,
  brandColor,
  period,
  totalSec,
  siteGroups,
  pageUsages,
  windowTitles,
  onChangePeriod,
  onInspectDomain,
}: Props) {
  const [openKeys, setOpenKeys] = useState<Set<string>>(() => new Set());
  const [showAllGroups, setShowAllGroups] = useState(false);
  const [expandedPagesKeys, setExpandedPagesKeys] = useState<Set<string>>(() => new Set());
  const [showAllFlat, setShowAllFlat] = useState(false);

  const toggleGroup = (key: string) => {
    setOpenKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAllPages = (key: string) => {
    setExpandedPagesKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const sectionTitle = isBrowser
    ? "サイト別内訳"
    : entityType === "website"
      ? "ページ別滞在時間"
      : "ウィンドウ別内訳";

  const periodSelector = (
    <div className="segmented inspector-period-seg" role="group" aria-label="内訳の集計期間">
      {(
        [
          ["today", "今日"],
          ["week", "今週"],
          ["all", "30日"],
        ] as const
      ).map(([id, label]) => (
        <button
          key={id}
          type="button"
          className="seg-btn"
          aria-pressed={period === id}
          onClick={() => onChangePeriod(id)}
        >
          {label}
        </button>
      ))}
    </div>
  );

  // 1. ブラウザ: ドメインごとにグルーピング
  if (isBrowser) {
    const visibleGroups = showAllGroups ? siteGroups : siteGroups.slice(0, DEFAULT_GROUP_LIMIT);
    const maxGroupSec = Math.max(1, ...siteGroups.map((g) => g.duration_sec));
    const maxPageSec = Math.max(1, ...siteGroups.map((g) => g.pages[0]?.duration_sec ?? 0));
    const hasIdentifiedSite = siteGroups.some((g) => g.domain !== null);

    return (
      <section className="breakdown-section" aria-label={sectionTitle}>
        <div className="breakdown-header">
          <div className="breakdown-title-wrap">
            <span className="breakdown-title">{sectionTitle}</span>
            {totalSec > 0 && (
              <span className="tabular breakdown-total">{formatDuration(totalSec)}</span>
            )}
          </div>
          {periodSelector}
        </div>

        {siteGroups.length === 0 ? (
          <div className="breakdown-hint">
            この期間に記録されたサイト内訳はありません。
            {!hasIdentifiedSite && "（拡張機能が未導入、またはモバイルブラウザの場合はドメイン内訳が記録されません）"}
          </div>
        ) : (
          <>
            {!hasIdentifiedSite && (
              <div className="breakdown-hint">
                ブラウザ拡張機能によるサイト記録がないため、ブラウザ本体の利用時間のみ表示しています。
              </div>
            )}
            <ul className="site-group-list">
              {visibleGroups.map((g) => {
                const key = siteGroupKey(g);
                const isOpen = openKeys.has(key);
                const isUnknown = g.domain === null;
                const showAllPages = expandedPagesKeys.has(key);
                const visiblePages = showAllPages ? g.pages : g.pages.slice(0, DEFAULT_PAGE_LIMIT);
                const barPct = Math.max(4, Math.min(100, (g.duration_sec / maxGroupSec) * 100));
                const secondaryLabel =
                  g.domain && g.domain !== g.display_name.toLowerCase() ? g.domain : null;

                return (
                  <li key={key} className={`site-group-item ${isOpen ? "open" : ""}`}>
                    <div className="site-group-row">
                      <button
                        type="button"
                        className="site-group-head"
                        aria-expanded={isOpen}
                        onClick={() => toggleGroup(key)}
                        title={
                          isUnknown
                            ? "新しいタブ・設定画面・シークレットウィンドウ・拡張未取得の時間"
                            : g.domain ?? g.display_name
                        }
                      >
                        <span className={`site-chevron ${isOpen ? "open" : ""}`} aria-hidden="true">
                          ▸
                        </span>
                        {isUnknown ? (
                          <span className="site-mini-tile unknown" aria-hidden="true">
                            ?
                          </span>
                        ) : (
                          <EntityIcon
                            entityKey={g.domain}
                            displayName={g.display_name}
                            entityType="website"
                            brandColor={g.brand_color}
                            size={18}
                          />
                        )}
                        <div className="site-head-body">
                          <div className="site-head-top">
                            <span className={`site-host-name ${isUnknown ? "unknown" : ""}`}>
                              {g.display_name}
                            </span>
                            {!isUnknown && (
                              <span
                                className="site-cat-dot"
                                style={{ background: categoryAccent(g.category_color) }}
                                title={g.category_name}
                                aria-label={`カテゴリ: ${g.category_name}`}
                              />
                            )}
                            {g.pages.length > 0 && (
                              <span className="tabular site-page-count">{g.pages.length}</span>
                            )}
                            <span className="tabular site-head-time">{formatDuration(g.duration_sec)}</span>
                          </div>
                          {secondaryLabel && (
                            <div className="mono site-domain-sub">{secondaryLabel}</div>
                          )}
                          <div className="site-bar-track">
                            <div
                              className="site-bar-fill"
                              style={
                                {
                                  width: `${barPct}%`,
                                  "--bar-accent": isUnknown ? "var(--cat-away)" : g.brand_color,
                                } as CSSProperties
                              }
                            />
                          </div>
                        </div>
                      </button>
                      {g.domain && onInspectDomain && (
                        <button
                          type="button"
                          className="site-inspect-btn"
                          onClick={() => onInspectDomain(g.domain!)}
                          title={`${g.display_name} の詳細・カテゴリ設定を開く`}
                          aria-label={`${g.display_name} の詳細を開く`}
                        >
                          ›
                        </button>
                      )}
                    </div>

                    {isOpen && (
                      <div className="site-group-body">
                        {isUnknown ? (
                          <div className="site-group-note">
                            新しいタブ、ブラウザ設定画面、シークレットウィンドウ、または拡張機能で未取得の時間です。
                          </div>
                        ) : g.pages.length === 0 ? (
                          <div className="site-group-note">
                            ページタイトルの記録がありません。
                          </div>
                        ) : (
                          <>
                            <ul className="site-page-list">
                              {visiblePages.map((p, idx) => {
                                const pPct = Math.max(4, Math.min(100, (p.duration_sec / maxPageSec) * 100));
                                return (
                                  <li key={`${p.title}:${p.url ?? idx}`} className="site-page-row">
                                    <div className="site-page-top">
                                      <span
                                        className="site-page-title"
                                        title={p.url ? `${p.title}\n${p.url}` : p.title}
                                      >
                                        {p.title}
                                      </span>
                                      <span className="tabular site-page-time">
                                        {formatDuration(p.duration_sec)}
                                      </span>
                                    </div>
                                    <div className="site-page-bar-track">
                                      <div
                                        className="site-page-bar-fill"
                                        style={
                                          {
                                            width: `${pPct}%`,
                                            "--bar-accent": g.brand_color,
                                          } as CSSProperties
                                        }
                                      />
                                    </div>
                                  </li>
                                );
                              })}
                            </ul>
                            {g.pages.length > DEFAULT_PAGE_LIMIT && (
                              <button
                                type="button"
                                className="breakdown-more-btn"
                                onClick={() => toggleAllPages(key)}
                              >
                                {showAllPages
                                  ? "折りたたむ"
                                  : `ほか ${g.pages.length - DEFAULT_PAGE_LIMIT} ページを表示`}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>

            {siteGroups.length > DEFAULT_GROUP_LIMIT && (
              <button
                type="button"
                className="breakdown-more-btn"
                onClick={() => setShowAllGroups((v) => !v)}
              >
                {showAllGroups
                  ? "折りたたむ"
                  : `ほか ${siteGroups.length - DEFAULT_GROUP_LIMIT} サイトを表示`}
              </button>
            )}
          </>
        )}
      </section>
    );
  }

  // 2. 個別サイト or 通常アプリ: ページ別 / ウィンドウタイトル別滞在時間
  const flatRows = entityType === "website" ? pageUsages : windowTitles;
  const visibleFlat = showAllFlat ? flatRows : flatRows.slice(0, DEFAULT_PAGE_LIMIT);
  const maxFlatSec = Math.max(1, ...flatRows.map((r) => r.duration_sec));

  return (
    <section className="breakdown-section" aria-label={sectionTitle}>
      <div className="breakdown-header">
        <div className="breakdown-title-wrap">
          <span className="breakdown-title">{sectionTitle}</span>
          {totalSec > 0 && (
            <span className="tabular breakdown-total">{formatDuration(totalSec)}</span>
          )}
        </div>
        {periodSelector}
      </div>

      {flatRows.length === 0 ? (
        <div className="breakdown-hint">
          {entityType === "website"
            ? "この期間に記録されたページ別滞在データはありません。"
            : "この期間に記録されたウィンドウタイトルはありません。"}
        </div>
      ) : (
        <>
          <ul className="site-page-list standalone">
            {visibleFlat.map((r, idx) => {
              const pct = Math.max(4, Math.min(100, (r.duration_sec / maxFlatSec) * 100));
              return (
                <li key={`${r.title}:${r.url ?? idx}`} className="site-page-row">
                  <div className="site-page-top">
                    <span
                      className="site-page-title"
                      title={r.url ? `${r.title}\n${r.url}` : r.title}
                    >
                      {r.title}
                    </span>
                    <span className="tabular site-page-time">{formatDuration(r.duration_sec)}</span>
                  </div>
                  <div className="site-page-bar-track">
                    <div
                      className="site-page-bar-fill"
                      style={
                        {
                          width: `${pct}%`,
                          "--bar-accent": brandColor,
                        } as CSSProperties
                      }
                    />
                  </div>
                </li>
              );
            })}
          </ul>
          {flatRows.length > DEFAULT_PAGE_LIMIT && (
            <button
              type="button"
              className="breakdown-more-btn"
              onClick={() => setShowAllFlat((v) => !v)}
            >
              {showAllFlat
                ? "折りたたむ"
                : `ほか ${flatRows.length - DEFAULT_PAGE_LIMIT} 件を表示`}
            </button>
          )}
        </>
      )}
    </section>
  );
}
