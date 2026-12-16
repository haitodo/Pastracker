import { categoryAccent } from "../../categoryAccent";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  copyTextToClipboard,
  formatDurationCompact,
  type TimelineBlock,
  type TimelineBlockEntityItem,
  type TimelineBlockStep,
  type WebVisitItemView,
} from "../../types";
import { EntityIcon } from "../EntityIcon";
import {
  buildAccentStripeBackground,
  type DisplayTimelineBlock,
} from "./timelineLayout";

interface Props {
  block: TimelineBlock | DisplayTimelineBlock;
  onClearSelection: () => void;
  onInspectEntity?: (entityKey: string) => void;
}

interface ChronologicalEntry {
  id: string;
  timestamp: number;
  timeLabel: string;
  durationSec: number | null; // null => instant visit
  entityKey: string;
  displayName: string;
  entityType: string;
  browserFamily?: string | null;
  brandColor: string;
  detailTitle: string | null;
  url: string | null;
  device: string | null;
  isVisit: boolean;
}

function formatStepDuration(sec: number): string {
  if (sec < 60) return `${sec}s`;
  return formatDurationCompact(sec);
}

/**
 * Merge block's chronological activity steps with any web page visits that are not already
 * represented by an overlapping step with the exact same URL/title.
 */
function buildChronologicalEntries(
  steps: TimelineBlockStep[],
  visits: WebVisitItemView[],
): ChronologicalEntry[] {
  const out: ChronologicalEntry[] = steps.map((s) => ({
    id: s.id,
    timestamp: s.start_at,
    timeLabel: s.start_label,
    durationSec: s.duration_sec,
    entityKey: s.entity_key,
    displayName: s.display_name,
    entityType: s.entity_type,
    browserFamily: s.browser_family,
    brandColor: s.brand_color,
    detailTitle: s.detail_title,
    url: s.url,
    device: s.device,
    isVisit: false,
  }));

  for (const v of visits) {
    const duplicate = steps.some((s) => {
      if (s.entity_type !== "website") return false;
      const near = v.visited_at >= s.start_at - 15_000 && v.visited_at <= s.end_at + 15_000;
      if (!near) return false;
      if (s.url && v.url && s.url === v.url) return true;
      if (s.detail_title && v.title && s.detail_title.trim() === v.title.trim()) return true;
      return false;
    });
    if (duplicate) continue;

    out.push({
      id: `visit:${v.record_id}`,
      timestamp: v.visited_at,
      timeLabel: v.time_label,
      durationSec: v.active_sec > 0 ? v.active_sec : null,
      entityKey: v.domain,
      displayName: v.domain,
      entityType: "website",
      browserFamily: null,
      brandColor: v.brand_color,
      detailTitle: v.title,
      url: v.url,
      device: v.origin_kind === 1 ? "android" : null,
      isVisit: true,
    });
  }

  out.sort((a, b) => a.timestamp - b.timestamp);
  return out;
}

function itemLabelMeta(item: TimelineBlockEntityItem): { primary: string; secondary: string | null } {
  if (item.entity_type === "website") {
    const cleanDomain = item.entity_key.replace(/^www\./, "");
    const primary = item.display_name || cleanDomain;
    const secondary =
      cleanDomain.toLowerCase() !== primary.toLowerCase() ? cleanDomain : item.detail_title;
    return { primary, secondary };
  }
  return {
    primary: item.display_name,
    secondary: item.detail_title,
  };
}

export function TimelineBlockInspector({
  block,
  onClearSelection,
  onInspectEntity,
}: Props) {
  const isActivity = block.kind === "activity";
  const display = block as Partial<DisplayTimelineBlock>;
  const isConsolidated = Boolean(display.isConsolidated);
  const categoryBreakdown = display.categoryBreakdown ?? [];
  const isMixedCategory = isActivity && categoryBreakdown.length > 1;
  const swatchBg = isActivity
    ? buildAccentStripeBackground(categoryBreakdown, block.category_color)
    : "var(--text-muted)";

  const [filterEntityKey, setFilterEntityKey] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const appsColRef = useRef<HTMLElement>(null);
  const chronoColRef = useRef<HTMLElement>(null);

  // Reset entity filter and column scroll whenever a different calendar block is selected
  useEffect(() => {
    setFilterEntityKey(null);
    appsColRef.current?.scrollTo({ top: 0 });
    chronoColRef.current?.scrollTo({ top: 0 });
  }, [block.block_key]);

  useEffect(() => {
    chronoColRef.current?.scrollTo({ top: 0 });
  }, [filterEntityKey]);

  const maxItemSec = useMemo(
    () => Math.max(1, ...(block.items ?? []).map((it) => it.duration_sec)),
    [block.items],
  );

  const allEntries = useMemo(
    () => buildChronologicalEntries(block.steps ?? [], block.visits ?? []),
    [block.steps, block.visits],
  );

  const filteredEntries = useMemo(() => {
    if (!filterEntityKey) return allEntries;
    const targetItem = block.items.find((it) => it.entity_key === filterEntityKey);
    const targetKeyLower = filterEntityKey.toLowerCase();
    return allEntries.filter((entry) => {
      if (entry.entityKey.toLowerCase() === targetKeyLower) return true;
      // Clicking a browser app row also filters to website entries from that browser family
      if (
        targetItem &&
        targetItem.entity_type === "app" &&
        targetItem.browser_family &&
        entry.browserFamily === targetItem.browser_family
      ) {
        return true;
      }
      return false;
    });
  }, [allEntries, filterEntityKey, block.items]);

  const activeFilterItem = filterEntityKey
    ? block.items.find((it) => it.entity_key === filterEntityKey) ?? null
    : null;

  const handleCopyUrl = async (id: string, url: string) => {
    const ok = await copyTextToClipboard(url);
    if (ok) {
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 1500);
    }
  };

  return (
    <div className="tl-inspector-pane">
      {/* Clean Block Header */}
      <header className="tl-insp-header">
        <div className="tl-insp-header-top">
          <div className="tl-insp-title-row">
            <span
              className="tl-insp-cat-swatch"
              style={{ background: swatchBg }}
              aria-hidden="true"
            />
            <h2 className="tl-insp-heading">
              {isActivity ? block.category_name : block.title}
            </h2>
            {isConsolidated && display.sourceBlocks && (
              <span className="tl-cal-cluster-pill tabular">
                {display.sourceBlocks.length}統合
              </span>
            )}
            {block.is_current && <span className="tl-live-pill">記録中</span>}
          </div>
          <button
            type="button"
            className="pill-btn"
            onClick={onClearSelection}
            title="ブロックの選択を解除 (Esc)"
          >
            選択解除
          </button>
        </div>

        <div className="tl-insp-subtitle">
          <span className="tabular tl-insp-time">
            {block.start_label} – {block.end_label}
          </span>
          <span className="tl-insp-sep">·</span>
          <strong className="tabular tl-insp-dur">{formatDurationCompact(block.duration_sec)}</strong>
          {block.devices.length > 0 && (
            <span className="tl-insp-devices">
              {block.devices.map((dev) => (
                <span key={dev} className="tl-dev-pill">
                  <i className={`tl-origin tl-${dev}`} aria-hidden="true" />
                  {dev === "windows" ? "Win" : "Android"}
                </span>
              ))}
            </span>
          )}
        </div>

        {isMixedCategory && (
          <div className="tl-insp-cat-breakdown">
            <div className="tl-cal-mix-bar" aria-hidden="true">
              {categoryBreakdown.slice(0, 6).map((seg) => (
                <span
                  key={seg.category_id}
                  className="tl-cal-mix-seg"
                  style={{
                    flexGrow: Math.max(1, seg.duration_sec),
                    background: categoryAccent(seg.category_color),
                  }}
                />
              ))}
            </div>
            <div className="tl-insp-cat-chips tabular">
              {categoryBreakdown.slice(0, 5).map((seg) => (
                <span key={seg.category_id} className="tl-insp-cat-chip">
                  <span className="tl-cat-dot" style={{ background: categoryAccent(seg.category_color) }} />
                  <span>{seg.category_name}</span>
                  <span className="tl-muted-xs">{seg.share_pct}%</span>
                </span>
              ))}
            </div>
          </div>
        )}
      </header>

      {!isActivity ? (
        <div className="tl-insp-body tl-insp-body-single">
          <section className="tl-insp-section">
            <p className="tl-muted-sm">
              {block.kind === "idle"
                ? "画面オフ・ロック・または無操作による離席区間です。"
                : "記録が一時停止または中断されていた区間です。"}
            </p>
          </section>
        </div>
      ) : (
        <div className="tl-insp-body tl-insp-body-split">
          {/* Section 1: Clean Icon-First App & Site List */}
          <section
            ref={appsColRef}
            className="tl-insp-section tl-insp-col tl-insp-col-primary"
            aria-label="使用アプリ・サイト"
          >
            <div className="tl-insp-sec-head">
              <h3>アプリ・サイト</h3>
              <span className="tl-muted-xs tabular">
                {block.items.length}件 · 切替 {block.switch_count}回
              </span>
            </div>

            {block.items.length === 0 ? (
              <p className="tl-muted-sm">記録されたアプリ・サイトはありません。</p>
            ) : (
              <ul className="tl-app-list">
                {block.items.map((item) => {
                  const isFiltered = filterEntityKey === item.entity_key;
                  const barPct = Math.max(4, Math.round((item.duration_sec / maxItemSec) * 100));
                  const count = Math.max(1, item.session_count ?? 1);
                  const { primary } = itemLabelMeta(item);

                  return (
                    <li
                      key={item.entity_key}
                      className={`tl-app-row-wrap ${isFiltered ? "active" : ""}`}
                    >
                      <button
                        type="button"
                        className="tl-app-row"
                        aria-pressed={isFiltered}
                        onClick={() =>
                          setFilterEntityKey((cur) =>
                            cur === item.entity_key ? null : item.entity_key,
                          )
                        }
                        title={
                          isFiltered
                            ? "クリックで絞り込みを解除"
                            : `${primary} の時系列詳細を絞り込む`
                        }
                      >
                        <EntityIcon
                          entityKey={item.entity_key}
                          displayName={primary}
                          entityType={item.entity_type}
                          browserFamily={item.browser_family}
                          brandColor={item.brand_color}
                          size={22}
                        />
                        <div className="tl-app-main">
                          <div className="tl-app-line">
                            <span className="tl-app-name">{primary}</span>
                            <span className="tl-app-count tabular">{count}×</span>
                            <span className="tl-app-dur tabular">
                              {formatDurationCompact(item.duration_sec)}
                            </span>
                          </div>
                          <div className="tl-app-bar-track" aria-hidden="true">
                            <div
                              className="tl-app-bar-fill"
                              style={{
                                width: `${barPct}%`,
                                background: isFiltered
                                  ? "var(--stamp)"
                                  : categoryAccent(item.category_color || block.category_color),
                              }}
                            />
                          </div>
                        </div>
                      </button>

                      {onInspectEntity && (
                        <button
                          type="button"
                          className="tl-app-inspect-btn"
                          onClick={() => onInspectEntity(item.entity_key)}
                          title={`${primary} のカテゴリ・プライバシー設定を開く`}
                          aria-label={`${primary} の設定を開く`}
                        >
                          ›
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* Section 2: Chronological Activity & Opened Pages */}
          <section
            ref={chronoColRef}
            className="tl-insp-section tl-insp-col tl-insp-col-secondary tl-insp-chrono-section"
            aria-label="時系列の詳細"
          >
            <div className="tl-insp-sec-head">
              <div className="tl-insp-sec-title-wrap">
                <h3>時系列の詳細</h3>
                {activeFilterItem && (
                  <button
                    type="button"
                    className="tl-filter-pill-clear"
                    onClick={() => setFilterEntityKey(null)}
                    title="絞り込みを解除"
                  >
                    <span>{activeFilterItem.display_name}</span>
                    <span aria-hidden="true">×</span>
                  </button>
                )}
              </div>
              <span className="tl-muted-xs tabular">{filteredEntries.length}件</span>
            </div>

            {filteredEntries.length === 0 ? (
              <p className="tl-muted-sm">該当する時系列記録はありません。</p>
            ) : (
              <ol className="tl-chrono-list">
                {filteredEntries.map((entry) => {
                  const headline = entry.detailTitle || entry.displayName;
                  const showContext =
                    Boolean(entry.detailTitle) && entry.detailTitle !== entry.displayName;
                  const hasMeta = showContext || Boolean(entry.url);
                  return (
                    <li
                      key={entry.id}
                      className={`tl-chrono-item ${hasMeta ? "" : "no-meta"}`}
                    >
                      <span className="tl-chrono-time tabular">{entry.timeLabel}</span>
                      <span className="tl-chrono-icon">
                        <EntityIcon
                          entityKey={entry.entityKey}
                          displayName={entry.displayName}
                          entityType={entry.entityType}
                          browserFamily={entry.browserFamily}
                          brandColor={entry.brandColor}
                          size={18}
                        />
                      </span>
                      <span className="tl-chrono-title" title={entry.url ?? headline}>
                        {headline}
                      </span>
                      <div className="tl-chrono-meta">
                        {showContext && <span className="tl-chrono-app">{entry.displayName}</span>}
                        {entry.url && (
                          <button
                            type="button"
                            className="tl-chrono-url-btn mono"
                            onClick={() => void handleCopyUrl(entry.id, entry.url!)}
                            title={`クリックでURLをコピー: ${entry.url}`}
                          >
                            {copiedId === entry.id
                              ? "URLをコピーしました"
                              : entry.url.replace(/^https?:\/\/(www\.)?/, "")}
                          </button>
                        )}
                      </div>
                      <span className="tl-chrono-dur tabular">
                        {entry.durationSec !== null
                          ? formatStepDuration(entry.durationSec)
                          : "訪問"}
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
