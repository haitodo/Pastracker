import { categoryAccent } from "../categoryAccent";
import { DEFAULT_DAY_CUTOFF_HOUR } from "../dates";
import { useEffect, useState, type ReactNode } from "react";
import { getAppIcons, getAppIconStatus, triggerSyncNow } from "../api";
import {
  refreshNativeAppIcon, refreshSyncedAppIcons, supportsAppIconLookup, supportsNativeAppIcon, useIconSyncRevision,
} from "../iconCache";
import { EntityIcon } from "./EntityIcon";
import { CheckIcon } from "./NavIcons";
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
import { StockTrendChart } from "./StockTrendChart";

interface Props {
  detail: EntityDetailViewModel;
  categories?: CategoryDef[];
  period: DetailPeriod;
  dayCutoffHour?: number;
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
  const local = supportsNativeAppIcon(appKey);
  const revision = useIconSyncRevision();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [status, setStatus] = useState("");

  useEffect(() => {
    let active = true;
    if (!busy) void getAppIconStatus(appKey).then((text) => { if (active) setStatus(text); });
    return () => { active = false; };
  }, [appKey, revision, busy]);

  async function refresh() {
    setBusy(true);
    setNotice("");
    try {
      if (local) {
        setNotice(await refreshNativeAppIcon(appKey) ? "再取得しました" : "再取得できませんでした");
      } else {
        await triggerSyncNow(true);
        const images = await getAppIcons([appKey]);
        setNotice(images[appKey] ? "同期画像を読み込みました" : "Android 側でアイコンを再取得して同期してください");
      }
    } catch (error) {
      setNotice(`同期未完了　${String(error)}`);
    } finally {
      if (!local) refreshSyncedAppIcons();
      setBusy(false);
    }
  }

  return (
    <div className="app-icon-refresh">
      <button type="button" className="inspector-back-btn" disabled={busy}
        onClick={() => void refresh()}>
        {busy ? "更新中…" : local ? "アイコンを再取得" : "アイコンを再同期"}
      </button>
      <span role="status">{[notice, status].filter(Boolean).join(" · ")}</span>
    </div>
  );
}

export function AppTechnicalDetails({ appKey, showKey = true }: { appKey: string; showKey?: boolean }) {
  if (!showKey && !supportsAppIconLookup(appKey)) return null;
  return (
    <details key={appKey} className="inspector-technical">
      <summary>技術情報</summary>
      {showKey && <div className="mono inspector-key">{appKey}</div>}
      {supportsAppIconLookup(appKey) && <AppIconRefresh appKey={appKey} />}
    </details>
  );
}

export function DetailInspector({
  detail,
  categories,
  period,
  dayCutoffHour = DEFAULT_DAY_CUTOFF_HOUR,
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
          color: categoryAccent(c.color_hex),
        }))
      : LEGACY_CAT_OPTIONS;

  const activeCategoryId =
    detail.category_id ??
    LEGACY_CAT_OPTIONS.find((c) => c.key === detail.category)?.categoryId ??
    "other";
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

        {/* 過去30日間の推移チャート */}
        <StockTrendChart
          values={detail.last_30d_sec}
          activeDays30d={detail.active_days_30d}
          avgDaily30dSec={detail.avg_daily_30d_sec}
          dayCutoffHour={dayCutoffHour}
          entityResetKey={detail.key}
        />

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

        {/* カテゴリピッカー（柔らかいタグピル） */}
        <section className="inspector-section-card" aria-label="カテゴリ">
          <div className="inspector-section-head">
            <span className="inspector-section-title">カテゴリ</span>
            <span className="inspector-section-hint">クリックで切替</span>
          </div>
          {isBrowser && (
            <div className="inspector-section-note">
              未識別・ブラウザ内部の時間に適用されます。各 Web サイトは上のドメイン横の › から変更できます。
            </div>
          )}
          <div className="cat-pill-flow" role="radiogroup" aria-label="カテゴリ">
            {options.map((c) => {
              const isActive = activeCategoryId === c.categoryId;
              return (
                <button
                  key={c.categoryId}
                  type="button"
                  role="radio"
                  aria-checked={isActive}
                  className={`cat-pick-pill ${isActive ? "active" : ""}`}
                  onClick={() =>
                    onUpdate({
                      category: c.id,
                      categoryId: c.categoryId,
                    })
                  }
                >
                  <span className="cat-pill-dot" style={{ background: c.color }} aria-hidden="true" />
                  <span>{c.label}</span>
                  {isActive && <CheckIcon className="cat-pill-check" />}
                </button>
              );
            })}
          </div>
        </section>

        {detail.entity_type === "app" && <AppTechnicalDetails appKey={detail.key} />}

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
