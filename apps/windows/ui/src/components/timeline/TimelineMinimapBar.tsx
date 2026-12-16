import { categoryAccent } from "../../categoryAccent";
import {
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { formatDurationCompact, type TimelineBlock } from "../../types";
import { formatTimeClock } from "./timelineLayout";

interface Props {
  blocks: TimelineBlock[];
  mutedCategories: Set<string>;
  visibleStartMs: number;
  visibleEndMs: number;
  dayCutoffHour: number;
  startHourOffset: number;
  endHourOffset: number;
  timeZone: string;
  nowMs: number | null;
  viewportStartMs: number;
  viewportEndMs: number;
  isFullView: boolean;
  onPanToMs: (targetStartMs: number) => void;
  onZoomToRange: (rangeStartMs: number, rangeEndMs: number) => void;
  onToggleFit: () => void;
}

type DragMode = "pan" | "resize-left" | "resize-right" | "brush";

interface DragState {
  mode: DragMode;
  pointerId: number;
  startClientX: number;
  anchorMs: number;
  initialStartMs: number;
  initialEndMs: number;
  moved: boolean;
}

const MIN_LENS_WINDOW_MS = 15 * 60_000;

export function TimelineMinimapBar({
  blocks,
  mutedCategories,
  visibleStartMs,
  visibleEndMs,
  dayCutoffHour,
  startHourOffset,
  endHourOffset,
  timeZone,
  nowMs,
  viewportStartMs,
  viewportEndMs,
  isFullView,
  onPanToMs,
  onZoomToRange,
  onToggleFit,
}: Props) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const [brushPreview, setBrushPreview] = useState<{ startMs: number; endMs: number } | null>(null);
  const [hoverMs, setHoverMs] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const totalSpanMs = Math.max(60_000, visibleEndMs - visibleStartMs);
  const visibleHours = Math.max(1, endHourOffset - startHourOffset);

  const msToPct = (ms: number): number => {
    const clamped = Math.max(visibleStartMs, Math.min(visibleEndMs, ms));
    return ((clamped - visibleStartMs) / totalSpanMs) * 100;
  };

  const clientXToMs = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return visibleStartMs;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return visibleStartMs + ratio * totalSpanMs;
  };

  const hourTicks = useMemo(() => {
    const step = visibleHours >= 18 ? 3 : visibleHours >= 10 ? 2 : 1;
    const ticks: Array<{ key: number; pct: number; label: string; major: boolean }> = [];
    for (let h = startHourOffset; h <= endHourOffset; h++) {
      const pct = ((h - startHourOffset) / visibleHours) * 100;
      const raw = dayCutoffHour + h;
      const isEdge = h === startHourOffset || h === endHourOffset;
      const major = isEdge || (h - startHourOffset) % step === 0;
      ticks.push({
        key: h,
        pct,
        label: `${String(raw % 24).padStart(2, "0")}:00`,
        major,
      });
    }
    return ticks;
  }, [dayCutoffHour, endHourOffset, startHourOffset, visibleHours]);

  const segments = useMemo(() => {
    return blocks
      .filter((b) => b.end_at > visibleStartMs && b.start_at < visibleEndMs)
      .map((b) => {
        const cs = Math.max(visibleStartMs, b.start_at);
        const ce = Math.min(visibleEndMs, b.end_at);
        const leftPct = ((cs - visibleStartMs) / totalSpanMs) * 100;
        const widthPct = Math.max(0.28, ((ce - cs) / totalSpanMs) * 100);
        const isActivity = b.kind === "activity";
        const isMuted = isActivity && mutedCategories.has(b.category_id);
        return {
          id: b.id,
          leftPct,
          widthPct,
          color: isActivity ? categoryAccent(b.category_color) : "var(--text-muted)",
          isActivity,
          isMuted,
        };
      });
  }, [blocks, mutedCategories, totalSpanMs, visibleEndMs, visibleStartMs]);

  const nowPct = useMemo(() => {
    if (nowMs === null || nowMs < visibleStartMs || nowMs > visibleEndMs) return null;
    return ((nowMs - visibleStartMs) / totalSpanMs) * 100;
  }, [nowMs, totalSpanMs, visibleEndMs, visibleStartMs]);

  const activeStartMs = brushPreview ? brushPreview.startMs : viewportStartMs;
  const activeEndMs = brushPreview ? brushPreview.endMs : viewportEndMs;
  const lensLeftPct = msToPct(activeStartMs);
  const lensRightPct = Math.max(lensLeftPct + 1.2, msToPct(activeEndMs));
  const lensWidthPct = Math.min(100 - lensLeftPct, lensRightPct - lensLeftPct);

  const startDrag = (mode: DragMode, e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    const anchorMs = clientXToMs(e.clientX);
    dragRef.current = {
      mode,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      anchorMs,
      initialStartMs: viewportStartMs,
      initialEndMs: viewportEndMs,
      moved: false,
    };
    setIsDragging(true);
    try {
      trackRef.current?.setPointerCapture(e.pointerId);
    } catch {
      // ignore capture failures in synthetic environments
    }
  };

  const handleTrackPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    startDrag("brush", e);
  };

  const handleTrackPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const ms = clientXToMs(e.clientX);
    setHoverMs(ms);

    const drag = dragRef.current;
    if (!drag) return;
    if (Math.abs(e.clientX - drag.startClientX) >= 3) {
      drag.moved = true;
    }

    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const deltaMs = ((e.clientX - drag.startClientX) / rect.width) * totalSpanMs;

    if (drag.mode === "pan") {
      const span = drag.initialEndMs - drag.initialStartMs;
      const nextStart = Math.max(
        visibleStartMs,
        Math.min(visibleEndMs - span, drag.initialStartMs + deltaMs),
      );
      onPanToMs(nextStart);
      return;
    }

    if (drag.mode === "resize-left") {
      const nextStart = Math.max(
        visibleStartMs,
        Math.min(drag.initialEndMs - MIN_LENS_WINDOW_MS, drag.initialStartMs + deltaMs),
      );
      onZoomToRange(nextStart, drag.initialEndMs);
      return;
    }

    if (drag.mode === "resize-right") {
      const nextEnd = Math.min(
        visibleEndMs,
        Math.max(drag.initialStartMs + MIN_LENS_WINDOW_MS, drag.initialEndMs + deltaMs),
      );
      onZoomToRange(drag.initialStartMs, nextEnd);
      return;
    }

    if (drag.mode === "brush" && drag.moved) {
      const a = Math.min(drag.anchorMs, ms);
      const b = Math.max(drag.anchorMs, ms);
      setBrushPreview({ startMs: a, endMs: b });
    }
  };

  const finishDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setIsDragging(false);
    try {
      trackRef.current?.releasePointerCapture(drag.pointerId);
    } catch {
      // ignore
    }

    if (drag.mode === "brush") {
      const endMs = clientXToMs(e.clientX);
      setBrushPreview(null);
      if (drag.moved && Math.abs(endMs - drag.anchorMs) >= 5 * 60_000) {
        onZoomToRange(Math.min(drag.anchorMs, endMs), Math.max(drag.anchorMs, endMs));
      } else if (!drag.moved) {
        // Click on track: center the current viewport at clicked time
        const span = viewportEndMs - viewportStartMs;
        const targetStart = Math.max(
          visibleStartMs,
          Math.min(visibleEndMs - span, endMs - span / 2),
        );
        onPanToMs(targetStart);
      }
    }
  };

  const rangeReadout = useMemo(() => {
    const start = brushPreview ? brushPreview.startMs : viewportStartMs;
    const end = brushPreview ? brushPreview.endMs : viewportEndMs;
    const durSec = Math.max(60, Math.round((end - start) / 1000));
    return `${formatTimeClock(start, timeZone)} – ${formatTimeClock(end, timeZone)} · ${formatDurationCompact(durSec)}`;
  }, [brushPreview, timeZone, viewportEndMs, viewportStartMs]);

  return (
    <div
      className={`tl-minimap-bar ${isDragging ? "is-dragging" : ""} ${!isFullView ? "is-zoomed" : ""}`}
      role="region"
      aria-label="1日の全体ミニマップ（ドラッグで時間帯を拡大・移動）"
    >
      <div className="tl-minimap-meta">
        <span className="tl-minimap-caption">全体</span>
        <span className="tl-minimap-readout tabular">
          {hoverMs !== null && !isDragging
            ? formatTimeClock(hoverMs, timeZone)
            : rangeReadout}
        </span>
      </div>

      <div
        ref={trackRef}
        className="tl-minimap-track"
        onPointerDown={handleTrackPointerDown}
        onPointerMove={handleTrackPointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onPointerLeave={() => {
          if (!dragRef.current) setHoverMs(null);
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          onToggleFit();
        }}
        title="ドラッグで任意の時間帯を拡大 · 枠のドラッグで移動 · ダブルクリックで全体表示切替"
      >
        {/* Hour Ticks & Labels */}
        <div className="tl-minimap-ticks" aria-hidden="true">
          {hourTicks.map((t) => (
            <span
              key={t.key}
              className={`tl-minimap-tick ${t.major ? "is-major" : ""}`}
              style={{ left: `${t.pct}%` }}
            >
              {t.major && t.pct <= 95 && (
                <span className="tl-minimap-tick-label tabular">{t.label}</span>
              )}
            </span>
          ))}
        </div>

        {/* Full-Day Activity Color Ribbon */}
        <div className="tl-minimap-ribbon" aria-hidden="true">
          {segments.map((seg) => (
            <span
              key={seg.id}
              className={`tl-minimap-seg ${seg.isActivity ? "" : "is-break"} ${seg.isMuted ? "is-muted" : ""}`}
              style={{
                left: `${seg.leftPct}%`,
                width: `${seg.widthPct}%`,
                background: seg.color,
              }}
            />
          ))}
          {nowPct !== null && (
            <span className="tl-minimap-now" style={{ left: `${nowPct}%` }} />
          )}
        </div>

        {/* Dim Veils outside the active viewport lens */}
        {(!isFullView || brushPreview !== null) && (
          <>
            <div
              className="tl-minimap-veil"
              style={{ left: 0, width: `${lensLeftPct}%` }}
              aria-hidden="true"
            />
            <div
              className="tl-minimap-veil"
              style={{ left: `${lensLeftPct + lensWidthPct}%`, right: 0 }}
              aria-hidden="true"
            />
          </>
        )}

        {/* Interactive Viewport Lens + Left/Right Zoom Handles */}
        <div
          className={`tl-minimap-lens ${isFullView && !brushPreview ? "is-full" : ""} ${brushPreview ? "is-brushing" : ""}`}
          style={{
            left: `${lensLeftPct}%`,
            width: `${lensWidthPct}%`,
          }}
          onPointerDown={(e) => {
            // When full day fits in viewport, dragging across the bar brushes a zoom range directly;
            // when zoomed in, dragging the lens body smoothly pans the calendar.
            startDrag(isFullView ? "brush" : "pan", e);
          }}
        >
          <span
            className="tl-minimap-handle is-left"
            role="slider"
            aria-label="表示開始時刻を調整"
            aria-valuemin={visibleStartMs}
            aria-valuemax={visibleEndMs}
            aria-valuenow={Math.round(activeStartMs)}
            onPointerDown={(e) => startDrag("resize-left", e)}
          />
          <span
            className="tl-minimap-handle is-right"
            role="slider"
            aria-label="表示終了時刻を調整"
            aria-valuemin={visibleStartMs}
            aria-valuemax={visibleEndMs}
            aria-valuenow={Math.round(activeEndMs)}
            onPointerDown={(e) => startDrag("resize-right", e)}
          />
        </div>
      </div>
    </div>
  );
}
