import { categoryAccent } from "../../categoryAccent";
import type { CSSProperties } from "react";
import {
  formatDuration,
  formatDurationCompact,
  type TimelineBlock,
} from "../../types";
import { EntityIcon } from "../EntityIcon";
import type { DisplayTimelineBlock } from "./timelineLayout";

interface Props {
  block: TimelineBlock | DisplayTimelineBlock;
  dayPrefix?: string;
  style?: CSSProperties;
}

/**
 * Lightweight hover preview card shown when hovering an unselected calendar block.
 * Mirrors the crisp icon + share % + app · detail + progress bar rhythm, and highlights
 * category composition for zoom-consolidated multi-category session blocks.
 */
export function TimelineHoverPopover({ block, dayPrefix, style }: Props) {
  const isActivity = block.kind === "activity";
  const topItems = (block.items ?? []).slice(0, 5);
  const maxPct = Math.max(1, ...topItems.map((it) => Math.max(1, Math.round(it.share_pct))));
  const display = block as Partial<DisplayTimelineBlock>;
  const isConsolidated = Boolean(display.isConsolidated);
  const breakdown = display.categoryBreakdown ?? [];
  const isMixedCategory = isActivity && breakdown.length > 1;

  return (
    <div className="tl-active-popover" style={style} role="tooltip">
      <div className="tl-pop-head">
        <div className="tl-pop-title-group">
          <span
            className="tl-cat-dot"
            style={{ background: isActivity ? categoryAccent(block.category_color) : "var(--text-muted)" }}
          />
          <strong className="tl-pop-heading">
            {isActivity ? block.category_name : block.title}
          </strong>
          {isConsolidated && display.sourceBlocks && (
            <span className="tl-cal-cluster-pill tabular">
              {display.sourceBlocks.length}統合
            </span>
          )}
          <span className="tl-pop-range tabular">
            {dayPrefix ? `${dayPrefix} ` : ""}
            {block.start_label} – {block.end_label}
          </span>
        </div>
        <span className="tl-pop-dur tabular">{formatDurationCompact(block.duration_sec)}</span>
      </div>

      {isMixedCategory && (
        <div className="tl-pop-cat-strip">
          <div className="tl-cal-mix-bar" aria-hidden="true">
            {breakdown.slice(0, 5).map((seg) => (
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
          <div className="tl-pop-cat-legend tabular">
            {breakdown.slice(0, 3).map((seg) => (
              <span key={seg.category_id} className="tl-pop-cat-chip">
                <span className="tl-cat-dot" style={{ background: categoryAccent(seg.category_color) }} />
                {seg.category_name} {seg.share_pct}%
              </span>
            ))}
          </div>
        </div>
      )}

      {isActivity && topItems.length > 0 ? (
        <ul className="tl-pop-list">
          {topItems.map((item) => {
            const pct = Math.max(1, Math.round(item.share_pct));
            const barWidth = Math.max(6, Math.round((pct / maxPct) * 100));
            return (
              <li key={item.entity_key} className="tl-pop-row">
                <EntityIcon
                  entityKey={item.entity_key}
                  displayName={item.display_name}
                  entityType={item.entity_type}
                  browserFamily={item.browser_family}
                  brandColor={item.brand_color}
                  size={16}
                />
                <span className="tl-pop-pct tabular">{pct}%</span>
                <span className="tl-pop-label">
                  <span className="tl-pop-app">{item.display_name}</span>
                  {item.detail_title && (
                    <span className="tl-pop-detail"> · {item.detail_title}</span>
                  )}
                </span>
                <span className="tl-pop-track" aria-hidden="true">
                  <span
                    className="tl-pop-fill"
                    style={{
                      width: `${barWidth}%`,
                      background: categoryAccent(item.category_color || block.category_color),
                    }}
                  />
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="tl-pop-fallback">
          <span>{block.title}</span>
          <span className="tabular">{formatDuration(block.duration_sec)}</span>
        </div>
      )}
    </div>
  );
}
