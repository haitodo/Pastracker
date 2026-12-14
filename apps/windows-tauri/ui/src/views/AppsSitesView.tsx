import { useState } from "react";
import { EntityIcon } from "../components/EntityIcon";
import {
  formatCategoryLabel,
  formatDuration,
  formatEntityTypeLabel,
  type AppsSitesViewModel,
} from "../types";

interface Props {
  data: AppsSitesViewModel;
  period: "today" | "week" | "all";
  selectedKey: string | null;
  onChangePeriod: (p: "today" | "week" | "all") => void;
  onSelectEntity: (key: string) => void;
}

export function AppsSitesView({ data, period, selectedKey, onChangePeriod, onSelectEntity }: Props) {
  const [search, setSearch] = useState("");
  const [catFilter, setCatFilter] = useState<string>("all");
  const [groupMode, setGroupMode] = useState<"app" | "flat">("app");

  const hasGrouped = Boolean(data.app_grouped_items && data.app_grouped_items.length > 0);
  const sourceItems = groupMode === "app" && hasGrouped ? data.app_grouped_items! : data.items;

  const filtered = sourceItems.filter((it) => {
    if (catFilter !== "all") {
      const itemCat = it.category_id ?? it.category;
      if (itemCat !== catFilter && it.category !== catFilter) return false;
    }
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      const topSitesMatch = (it.grouped_top_sites ?? []).some((s) => s.toLowerCase().includes(q));
      return (
        it.display_name.toLowerCase().includes(q) ||
        it.key.toLowerCase().includes(q) ||
        topSitesMatch
      );
    }
    return true;
  });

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
          { id: "productivity", label: "仕事・開発", sec: data.productivity_sec, color: "var(--cat-work)" },
          { id: "social", label: "コミュニケーション", sec: data.social_sec, color: "var(--cat-social)" },
          { id: "entertainment", label: "エンタメ", sec: data.entertainment_sec, color: "var(--cat-fun)" },
        ];

  const maxSec = Math.max(1, filtered[0]?.duration_sec ?? 1);

  return (
    <div className="flush-page">
      {/* 検索 + 表示単位切替 + 期間切替 */}
      <div className="list-toolbar">
        <input
          className="search-input"
          aria-label="アプリやサイトを検索"
          placeholder="アプリやサイトを検索"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="controls-row">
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
                ["all", "過去30日間"],
              ] as const
            ).map(([id, label]) => (
              <button key={id} className="seg-btn" aria-pressed={period === id} onClick={() => onChangePeriod(id)}>
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* カテゴリ絞り込みピル */}
      <div className="controls-row category-controls" role="group" aria-label="カテゴリ">
        {categoryChips.map((chip) => (
          <button
            key={chip.id}
            className="pill-btn"
            aria-pressed={catFilter === chip.id}
            onClick={() => setCatFilter(chip.id)}
          >
            {chip.color && <span className="cat-swatch" style={{ background: chip.color }} />}
            <span>{chip.label}</span>
            <span className="tabular" style={{ color: "var(--text-muted)" }}>{formatDuration(chip.sec)}</span>
          </button>
        ))}
      </div>

      {/* 14日スパークライン付きランキング表 */}
      {filtered.length === 0 ? (
        <div className="card list-empty">
          {data.items.length === 0
            ? "この期間に記録されたアプリ・サイトはありません。"
            : "条件に一致するアプリ・サイトはありません。"}
        </div>
      ) : (
        <div className="card rank-frame">
          <table className="rank-table">
            <thead>
              <tr>
                <th style={{ width: 28 }}>#</th>
                <th>名称</th>
                <th className="rank-trend" style={{ width: 102 }}>過去14日間</th>
                <th style={{ width: 68, textAlign: "right" }}>利用回数</th>
                <th style={{ width: 112, textAlign: "right" }}>利用時間</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((item) => {
                const sMax = Math.max(1, ...item.sparkline_14d);
                const pts = item.sparkline_14d
                  .map((v, idx) => `${(idx * (84 / 13)).toFixed(1)},${(20 - (v / sMax) * 17).toFixed(1)}`)
                  .join(" ");
                const barPct = (item.duration_sec / maxSec) * 100;
                return (
                  <tr
                    key={item.key}
                    className={`clickable ${selectedKey === item.key ? "selected-row" : ""}`}
                    onClick={() => onSelectEntity(item.key)}
                  >
                    <td className="tabular" style={{ color: "var(--text-muted)", fontSize: 11.5 }}>{item.rank}</td>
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
                          <button type="button" className="rank-title">{item.display_name}</button>
                          <div className="rank-meta">
                            <span>
                              {item.is_browser && (item.grouped_site_count ?? 0) > 0
                                ? `${item.grouped_site_count}サイト · ${(item.grouped_top_sites ?? []).join("、")}`
                                : `${item.category_name ?? formatCategoryLabel(item.category)} · ${formatEntityTypeLabel(item.entity_type)}`}
                            </span>
                            {item.is_browser && (item.grouped_site_count ?? 0) > 0 && (
                              <span className="badge-tag browser">ブラウザ</span>
                            )}
                            {item.devices.includes("android") && <span className="badge-tag android">Android</span>}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="rank-trend">
                      <svg viewBox="0 0 86 22" width="86" height="22">
                        {pts && (
                          <polyline
                            points={pts}
                            fill="none"
                            stroke={selectedKey === item.key ? "var(--stamp)" : "var(--cat-social)"}
                            strokeWidth="1.6"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        )}
                      </svg>
                    </td>
                    <td className="tabular" style={{ textAlign: "right", fontSize: 12, color: "var(--text-secondary)" }}>
                      {item.visits}回
                    </td>
                    <td style={{ textAlign: "right" }}>
                      <div className="tabular emphasis" style={{ fontSize: 12 }}>{formatDuration(item.duration_sec)}</div>
                      <div style={{ height: 3, background: "var(--bg-well)", borderRadius: 99, marginTop: 3, overflow: "hidden" }}>
                        <div style={{ width: `${Math.max(4, barPct)}%`, height: "100%", background: "var(--stamp)" }} />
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
  );
}
