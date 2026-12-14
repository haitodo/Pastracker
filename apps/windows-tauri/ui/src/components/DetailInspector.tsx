import { useState, type ReactNode } from "react";
import { refreshNativeAppIcon, supportsNativeAppIcon } from "../iconCache";
import { EntityIcon } from "./EntityIcon";
import {
  formatCategoryLabel,
  formatDuration,
  formatEntityTypeLabel,
  type CategoryDef,
  type CategoryRole,
  type DetailPeriod,
  type EntityDetailViewModel,
} from "../types";
import { SiteGroupedBreakdown } from "./SiteGroupedBreakdown";

interface Props {
  detail: EntityDetailViewModel;
  categories?: CategoryDef[];
  period: DetailPeriod;
  onChangePeriod: (period: DetailPeriod) => void;
  onInspectDomain?: (domainKey: string) => void;
  headerAction?: ReactNode;
  onRename: (name: string | null) => Promise<void>;
  onUpdate: (patch: {
    category: number;
    categoryId?: string;
  }) => void;
}

const LEGACY_CAT_OPTIONS: Array<{
  id: number;
  categoryId: string;
  key: string;
  label: string;
  color: string;
}> = [
  {
    id: 1,
    categoryId: "work",
    key: "productivity",
    label: "仕事・開発",
    color: "var(--cat-work)",
  },
  {
    id: 2,
    categoryId: "social",
    key: "social",
    label: "コミュニケーション",
    color: "var(--cat-social)",
  },
  {
    id: 3,
    categoryId: "entertainment",
    key: "entertainment",
    label: "エンタメ",
    color: "var(--cat-fun)",
  },
  {
    id: 0,
    categoryId: "other",
    key: "other",
    label: "その他",
    color: "var(--cat-other)",
  },
];

function roleToLegacy(role: CategoryRole): number {
  switch (role) {
    case "focus":
      return 1;
    case "communication":
      return 2;
    case "distraction":
      return 3;
    default:
      return 0;
  }
}

function AppNameEditor({ detail, onRename }: Pick<Props, "detail" | "onRename">) {
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(name: string | null) {
    setBusy(true);
    setError("");
    try {
      await onRename(name);
      setDraft(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  if (draft === null) {
    return (
      <button className="inspector-back-btn" onClick={() => {
        setError("");
        setDraft(detail.display_name);
      }}>
        表示名を変更
      </button>
    );
  }
  return (
    <form className="app-name-editor" onSubmit={(e) => {
      e.preventDefault();
      if (!busy && draft.trim()) void save(draft.trim());
    }}>
      <input className="search-input" aria-label="アプリの表示名" value={draft} autoFocus
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            if (!e.nativeEvent.isComposing) setDraft(null);
          }
        }} />
      <button className="pill-btn primary" disabled={busy || !draft.trim()}>保存</button>
      <button className="pill-btn" type="button" disabled={busy} onClick={() => setDraft(null)}>キャンセル</button>
      {detail.custom_name && (
        <button className="pill-btn" type="button" disabled={busy} onClick={() => void save(null)}>自動に戻す</button>
      )}
      {error && <span role="alert">{error}</span>}
    </form>
  );
}

function AppIconRefresh({ appKey }: { appKey: string }) {
  const [status, setStatus] = useState<"idle" | "busy" | "done" | "failed">("idle");

  async function refresh() {
    setStatus("busy");
    setStatus(await refreshNativeAppIcon(appKey) ? "done" : "failed");
  }

  return (
    <div className="app-icon-refresh">
      <button type="button" className="inspector-back-btn" disabled={status === "busy"}
        onClick={() => void refresh()}>
        {status === "busy" ? "再取得中…" : "アイコンを再取得"}
      </button>
      <span role="status">
        {status === "done" && "再取得しました"}
        {status === "failed" && "再取得できませんでした"}
      </span>
    </div>
  );
}

export function DetailInspector({
  detail,
  categories,
  period,
  onChangePeriod,
  onInspectDomain,
  headerAction,
  onRename,
  onUpdate,
}: Props) {
  const options =
    categories && categories.length > 0
      ? categories.map((c) => ({
          id: roleToLegacy(c.role),
          categoryId: c.id,
          key: c.id,
          label: c.name,
          color: c.color_hex,
        }))
      : LEGACY_CAT_OPTIONS;

  const activeCategoryId =
    detail.category_id ??
    LEGACY_CAT_OPTIONS.find((c) => c.key === detail.category)?.categoryId ??
    "other";
  const max30 = Math.max(60, ...detail.last_30d_sec);
  const isBrowser = Boolean(detail.is_browser);
  const siteGroups = detail.site_groups ?? [];
  const pageUsages = detail.page_usages ?? [];
  const windowTitles = detail.window_titles ?? [];
  const effectivePeriod: DetailPeriod = detail.breakdown_period ?? period;

  return (
    <div className="inspector-card">
      <div className="inspector-header">
        <EntityIcon
          entityKey={detail.key}
          displayName={detail.display_name}
          entityType={detail.entity_type}
          browserFamily={detail.browser_family}
          brandColor={detail.brand_color}
          size={28}
        />
        <div className="inspector-heading">
          <h2 className="section-title">{detail.display_name}</h2>
          <div className="page-subtitle">
            {isBrowser
              ? "ブラウザ · ドメイン別集計対応"
              : `${detail.category_name ?? formatCategoryLabel(detail.category)} · ${formatEntityTypeLabel(detail.entity_type)}`}
          </div>
          {detail.entity_type === "app" ? (
            <AppNameEditor key={detail.key} detail={detail} onRename={onRename} />
          ) : (
            <div className="mono inspector-key">{detail.key}</div>
          )}
        </div>
        {headerAction}
      </div>

      <div className="inspector-body">
        <div className="inspector-kpi-2x2">
          <div className="inspector-kpi-box">
            <div className="kicker">今日</div>
            <div className="tabular emphasis" style={{ fontSize: 15, marginTop: 3 }}>
              {formatDuration(detail.today_sec)}
            </div>
          </div>
          <div className="inspector-kpi-box">
            <div className="kicker">今週</div>
            <div className="tabular emphasis" style={{ fontSize: 15, marginTop: 3 }}>
              {formatDuration(detail.week_sec)}
            </div>
          </div>
          <div className="inspector-kpi-box">
            <div className="kicker">過去30日間</div>
            <div className="tabular emphasis" style={{ fontSize: 15, marginTop: 3 }}>
              {formatDuration(detail.all_time_sec)}
            </div>
          </div>
          <div className="inspector-kpi-box">
            <div className="kicker">利用回数</div>
            <div className="tabular emphasis" style={{ fontSize: 15, marginTop: 3 }}>
              {detail.visits_total}回
            </div>
          </div>
        </div>

        {/* 過去30日間の推移グラフ */}
        <div>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "baseline",
              marginBottom: 6,
            }}
          >
            <span className="emphasis" style={{ fontSize: 12.5 }}>過去30日間の推移</span>
            <span className="tabular" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
              {detail.active_days_30d}日 · 平均 {formatDuration(detail.avg_daily_30d_sec)}
            </span>
          </div>
          <svg viewBox="0 0 270 58" width="100%" height="58">
            {detail.last_30d_sec.map((v, i) => {
              const bh = Math.max(v > 0 ? 3 : 1, (v / max30) * 52);
              return (
                <rect
                  key={i}
                  x={i * 9}
                  y={56 - bh}
                  width="6"
                  height={bh}
                  rx="2"
                  fill={v > 0 ? detail.brand_color : "var(--bg-well)"}
                  opacity={v > 0 ? 0.88 : 1}
                />
              );
            })}
          </svg>
        </div>

        {/* サイト別 / ページ別 / ウィンドウ別内訳（ブラウザ時はドメイングルーピング） */}
        <SiteGroupedBreakdown
          key={`${detail.key}|${effectivePeriod}`}
          entityKey={detail.key}
          entityType={detail.entity_type}
          isBrowser={isBrowser}
          brandColor={detail.brand_color}
          period={effectivePeriod}
          totalSec={detail.breakdown_total_sec ?? 0}
          siteGroups={siteGroups}
          pageUsages={pageUsages}
          windowTitles={windowTitles}
          onChangePeriod={onChangePeriod}
          onInspectDomain={onInspectDomain}
        />

        {/* カテゴリ分類ピッカー */}
        <div>
          <div className="emphasis" style={{ fontSize: 12.5, marginBottom: isBrowser ? 2 : 6 }}>
            カテゴリ分類
          </div>
          {isBrowser && (
            <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 6 }}>
              未識別・ブラウザ内部の時間に適用されます。各 Web サイトの分類は上のドメイン横の
              › から変更できます。
            </div>
          )}
          <div className="cat-picker-2x2">
            {options.map((c) => (
              <button
                key={c.categoryId}
                className={`cat-pick-btn ${activeCategoryId === c.categoryId ? "active" : ""}`}
                onClick={() =>
                  onUpdate({
                    category: c.id,
                    categoryId: c.categoryId,
                  })
                }
              >
                <span className="cat-swatch" style={{ background: c.color }} />
                <span>{c.label}</span>
              </button>
            ))}
          </div>
        </div>

        {detail.entity_type === "app" && (
          <details key={detail.key} className="inspector-technical">
            <summary>技術情報</summary>
            <div className="mono inspector-key">{detail.key}</div>
            {supportsNativeAppIcon(detail.key) && <AppIconRefresh appKey={detail.key} />}
          </details>
        )}

        {/* このドメインの最近訪問したページ */}
        {detail.recent_pages.length > 0 && (
          <div>
            <div className="emphasis" style={{ fontSize: 11.5, marginBottom: 5 }}>
              最近の訪問ページ
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {detail.recent_pages.slice(0, 5).map((p) => (
                <div
                  key={p.record_id}
                  style={{
                    padding: "6px 8px",
                    borderRadius: "var(--control-radius)",
                    border: "1px solid var(--border-subtle)",
                    background: "var(--bg-card)",
                    fontSize: 11,
                  }}
                >
                  <div
                    className="emphasis"
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {p.title ?? p.url}
                  </div>
                  <div
                    className="tabular"
                    style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 2 }}
                  >
                    {p.logical_date} {p.time_label}
                    {p.active_sec > 0 ? ` · ${formatDuration(p.active_sec)}` : ""} ·{" "}
                    <span className="mono">{p.url}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
