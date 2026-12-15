import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { EntityIcon } from "../components/EntityIcon";
import { CloseIcon, SearchIcon, SlidersIcon } from "../components/NavIcons";
import { StockSparkline } from "../components/StockTrendChart";
import {
  formatCategoryLabel,
  formatDuration,
  formatDurationCompact,
  formatEntityTypeLabel,
  type AppsSitesViewModel,
} from "../types";

export interface AppsFilterSummary {
  visibleCount: number;
  totalCount: number;
  visibleSec: number;
  totalSec: number;
  filtered: boolean;
}

interface Props {
  data: AppsSitesViewModel;
  period: "today" | "week" | "all";
  selectedKey: string | null;
  onChangePeriod: (p: "today" | "week" | "all") => void;
  onSelectEntity: (key: string) => void;
  onOpenCategoryManager?: () => void;
  onSummaryChange?: (summary: AppsFilterSummary) => void;
}

export function AppsSitesView({
  data,
  period,
  selectedKey,
  onChangePeriod,
  onSelectEntity,
  onOpenCategoryManager,
  onSummaryChange,
}: Props) {
  const [search, setSearch] = useState("");
  const [catFilter, setCatFilter] = useState<string>("all");
  const [groupMode, setGroupMode] = useState<"app" | "flat">("app");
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

  const hasGrouped = Boolean(data.app_grouped_items && data.app_grouped_items.length > 0);
  const sourceItems = groupMode === "app" && hasGrouped ? data.app_grouped_items! : data.items;

  const filtered = useMemo(
    () =>
      sourceItems.filter((it) => {
        if (catFilter !== "all") {
          const itemCat = it.category_id ?? it.category;
          if (itemCat !== catFilter && it.category !== catFilter) return false;
        }
        if (search.trim()) {
          const q = search.trim().toLowerCase();
          const topSitesMatch = (it.grouped_top_sites ?? []).some((s) =>
            s.toLowerCase().includes(q),
          );
          return (
            it.display_name.toLowerCase().includes(q) ||
            it.key.toLowerCase().includes(q) ||
            topSitesMatch
          );
        }
        return true;
      }),
    [sourceItems, catFilter, search],
  );

  const hasActiveFilter = catFilter !== "all" || search.trim().length > 0;
  const visibleSec = useMemo(
    () => filtered.reduce((acc, it) => acc + it.duration_sec, 0),
    [filtered],
  );

  useEffect(() => {
    onSummaryChangeRef.current?.({
      visibleCount: filtered.length,
      totalCount: sourceItems.length,
      visibleSec,
      totalSec: data.total_sec,
      filtered: hasActiveFilter,
    });
  }, [filtered.length, sourceItems.length, visibleSec, data.total_sec, hasActiveFilter]);

  const categoryChips =
    data.category_totals && data.category_totals.length > 0
      ? [
          { id: "all", label: "すべて", sec: data.total_sec, color: null as string | null },
          ...data.category_totals.map((c) => ({
            id: c.category_id,
            label: c.name,
            sec: c.duration_sec,
            color: c.color_hex as string | null,
          })),
        ]
      : [
          { id: "all", label: "すべて", sec: data.total_sec, color: null as string | null },
          {
            id: "productivity",
            label: "仕事・開発",
            sec: data.productivity_sec,
            color: "var(--cat-work)",
          },
          {
            id: "social",
            label: "コミュニケーション",
            sec: data.social_sec,
            color: "var(--cat-social)",
          },
          {
            id: "entertainment",
            label: "エンタメ",
            sec: data.entertainment_sec,
            color: "var(--cat-fun)",
          },
        ];

  const resetFilters = () => {
    setCatFilter("all");
    setSearch("");
  };

  const maxSec = Math.max(1, filtered[0]?.duration_sec ?? 1);

  return (
    <section className="tab-view" aria-label="アプリ・サイト">
      {/* Row 1: Unified Primary Toolbar (Search + Group Mode + Period) */}
      <div className="tab-toolbar">
        <div className="tab-toolbar-left">
          <div className="toolbar-search">
            <SearchIcon className="toolbar-search-icon" />
            <input
              ref={searchInputRef}
              aria-label="アプリやサイトを検索"
              placeholder="アプリやサイトを検索…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button
                type="button"
                className="toolbar-search-clear"
                aria-label="検索をクリア"
                onClick={() => setSearch("")}
              >
                <CloseIcon />
              </button>
            )}
          </div>
        </div>

        <div className="tab-toolbar-right">
          <div className="segmented" role="group" aria-label="一覧のグループ表示">
            <button
              type="button"
              className="seg-btn"
              aria-pressed={groupMode === "app"}
              onClick={() => setGroupMode("app")}
              title="ブラウザ配下のサイトを統合表示し、サイドバーでドメインごとに展開します"
            >
              アプリ単位
            </button>
            <button
              type="button"
              className="seg-btn"
              aria-pressed={groupMode === "flat"}
              onClick={() => setGroupMode("flat")}
              title="アプリと各 Web サイトをフラットに並べて表示します"
            >
              サイト別
            </button>
          </div>

          <div className="segmented" role="group" aria-label="集計期間">
            {(
              [
                ["today", "今日"],
                ["week", "今週"],
                ["all", "30日間"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className="seg-btn"
                aria-pressed={period === id}
                onClick={() => onChangePeriod(id)}
                title={id === "all" ? "過去30日間" : undefined}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Row 2: Unified Category Filter Strip */}
      <div className="tab-filterbar" role="toolbar" aria-label="カテゴリ">
        <div className="filterbar-chips">
          {categoryChips.map((chip) => {
            const active = catFilter === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                className={["filter-chip", active && "active", chip.color && "has-color"]
                  .filter(Boolean)
                  .join(" ")}
                style={chip.color ? ({ "--chip-color": chip.color } as CSSProperties) : undefined}
                aria-pressed={active}
                onClick={() =>
                  setCatFilter((cur) => (chip.id !== "all" && cur === chip.id ? "all" : chip.id))
                }
              >
                {chip.color && (
                  <span className="filter-chip-dot" style={{ background: chip.color }} />
                )}
                <span>{chip.label}</span>
                {chip.sec > 0 && (
                  <span className="filter-chip-meta tabular">
                    {formatDurationCompact(chip.sec)}
                  </span>
                )}
              </button>
            );
          })}
          {hasActiveFilter && (
            <button type="button" className="filterbar-reset-btn" onClick={resetFilters}>
              リセット
            </button>
          )}
        </div>

        {onOpenCategoryManager && (
          <div className="filterbar-actions">
            <button
              type="button"
              className="toolbar-chip-btn"
              onClick={onOpenCategoryManager}
            >
              <SlidersIcon />
              <span>カテゴリ編集</span>
            </button>
          </div>
        )}
      </div>

      {/* Main Scrollable Ranking Table */}
      <div className="tab-scroll">
        {filtered.length === 0 ? (
          <div className="card list-empty">
            <div>
              {data.items.length === 0
                ? "この期間に記録されたアプリ・サイトはありません。"
                : "条件に一致するアプリ・サイトはありません。"}
            </div>
            {hasActiveFilter && (
              <div className="list-empty-actions">
                <button type="button" className="pill-btn" onClick={resetFilters}>
                  絞り込みをリセット
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="card rank-frame">
            <table className="rank-table">
              <thead>
                <tr>
                  <th style={{ width: 28 }}>#</th>
                  <th>名称</th>
                  <th className="rank-trend" style={{ width: 126 }}>
                    過去14日間
                  </th>
                  <th style={{ width: 68, textAlign: "right" }}>利用回数</th>
                  <th style={{ width: 156, textAlign: "right" }}>利用時間</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((item) => {
                  const barPct = Math.max(4, Math.min(100, (item.duration_sec / maxSec) * 100));
                  const sharePct = Math.round(item.share_pct);
                  return (
                    <tr
                      key={item.key}
                      className={`clickable ${selectedKey === item.key ? "selected-row" : ""}`}
                      onClick={() => onSelectEntity(item.key)}
                    >
                      <td
                        className="tabular"
                        style={{ color: "var(--text-muted)", fontSize: 11.5 }}
                      >
                        {item.rank}
                      </td>
                      <td>
                        <div className="rank-name">
                          <EntityIcon
                            entityKey={item.key}
                            displayName={item.display_name}
                            entityType={item.entity_type}
                            browserFamily={item.browser_family}
                            brandColor={item.brand_color}
                            size={26}
                          />
                          <div>
                            <button type="button" className="rank-title">
                              {item.display_name}
                            </button>
                            <div className="rank-meta">
                              <span>
                                {item.is_browser && (item.grouped_site_count ?? 0) > 0
                                  ? `${item.grouped_site_count}サイト · ${(item.grouped_top_sites ?? []).join("、")}`
                                  : `${item.category_name ?? formatCategoryLabel(item.category)} · ${formatEntityTypeLabel(item.entity_type)}`}
                              </span>
                              {item.is_browser && (item.grouped_site_count ?? 0) > 0 && (
                                <span className="badge-tag browser">ブラウザ</span>
                              )}
                              {item.devices.includes("android") && (
                                <span className="badge-tag android">Android</span>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="rank-trend">
                        <StockSparkline
                          values={item.sparkline_14d}
                          selected={selectedKey === item.key}
                        />
                      </td>
                      <td
                        className="tabular"
                        style={{
                          textAlign: "right",
                          fontSize: 12,
                          color: "var(--text-secondary)",
                        }}
                      >
                        {item.visits}回
                      </td>
                      <td className="rank-usage-cell">
                        <div
                          className="rank-usage-meter"
                          title={`構成比 ${sharePct}% · ${formatDuration(item.duration_sec)}`}
                        >
                          <span
                            className="rank-usage-fill"
                            style={{ width: `${barPct}%` }}
                            aria-hidden="true"
                          />
                          <span className="rank-usage-pct tabular">{sharePct}%</span>
                          <span className="rank-usage-dur tabular emphasis">
                            {formatDuration(item.duration_sec)}
                          </span>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
