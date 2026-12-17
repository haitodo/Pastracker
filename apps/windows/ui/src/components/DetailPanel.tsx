import { useEffect, useState, type ReactNode } from "react";
import { getEntityDetail, openExternalUrl, setAppName, updateEntityMeta } from "../api";
import { DEFAULT_DAY_CUTOFF_HOUR } from "../dates";
import {
  historyTimingNote,
  historyUsage,
  type CategoryDef,
  type DetailPeriod,
  type DeviceScope,
  type EntityDetailViewModel,
  type HistorySearchItemView,
} from "../types";
import { AppTechnicalDetails, DetailInspector } from "./DetailInspector";
import { ExternalLinkIcon } from "./NavIcons";

export interface DetailSelection {
  key: string;
  period: DetailPeriod;
  historyItem?: HistorySearchItemView;
  backTarget?: { key: string; label: string };
}

type DetailState = EntityDetailViewModel | null | "loading" | "error";

interface PanelProps {
  selection: DetailSelection;
  onSelect: (selection: DetailSelection | null) => void;
  onClearSelection?: () => void;
  parentBack?: { label: string; onBack: () => void };
  pinned: boolean;
  categories: CategoryDef[];
  dayCutoffHour?: number;
  onChanged: () => Promise<void>;
}

interface Props extends PanelProps {
  scope: DeviceScope;
  dayCutoffHour: number;
  refreshTrigger: number;
}

// 訪問日時には日付の区切りを適用する前の時刻を使う。
const visitDateOnly = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  dateStyle: "long",
});

function HistoryItemDetails({
  item,
  action,
}: {
  item: HistorySearchItemView;
  action: ReactNode;
}) {
  const timingNote = historyTimingNote(item);
  if (item.item_kind === "app") {
    const heading = item.origin_kind === 1 ? "Android アプリ" : "アプリタイトル";
    return (
      <section className="visit-details" aria-label={heading}>
        <div className="visit-heading">
          <span className="kicker">{heading}</span>
          {action}
        </div>
        <h2 className="section-title">{item.title}</h2>
        {(item.app_name || item.subtitle) !== item.title && (
          <div className="inspector-key">{item.app_name || item.subtitle}</div>
        )}
        <div className="visit-meta">
          <time className="tabular" dateTime={new Date(item.start_at).toISOString()}>
            {visitDateOnly.format(item.start_at)} {item.time_label}
          </time>
          {item.active_sec > 0 && (
            <span className="tabular">{historyUsage(item, true)}</span>
          )}
        </div>
        {timingNote && <div className="visit-meta">{timingNote}</div>}
      </section>
    );
  }

  const origin = ["PC ブラウザ", "同期モバイル"][item.origin_kind] ?? "取得元不明";
  const url = item.url ?? item.subtitle;
  return (
    <section className="visit-details" aria-label="訪問ページ">
      <div className="visit-heading">
        <span className="kicker">訪問ページ</span>
        {action}
      </div>
      <h2 className="section-title">{item.title || item.domain || url}</h2>
      <div className="mono inspector-key">{url}</div>
      <div className="visit-meta">
        <time className="tabular" dateTime={new Date(item.start_at).toISOString()}>
          {visitDateOnly.format(item.start_at)} {item.time_label}
        </time>
        <span>{origin}</span>
        {item.active_sec > 0 && (
          <span className="tabular">{historyUsage(item, true)}</span>
        )}
      </div>
      {timingNote && <div className="visit-meta">{timingNote}</div>}
      {(url.startsWith("https://") || url.startsWith("http://")) && (
        <div className="visit-actions">
          <button
            type="button"
            className="pill-btn primary"
            onClick={() => void openExternalUrl(url)}
          >
            <ExternalLinkIcon className="btn-icon-sm" />
            <span>ブラウザで開く</span>
          </button>
        </div>
      )}
    </section>
  );
}

export function DetailPanel({ scope, dayCutoffHour, refreshTrigger, ...props }: Props) {
  const { selection } = props;
  const [detail, setDetail] = useState<DetailState>("loading");

  useEffect(() => {
    let cancelled = false;
    getEntityDetail(selection.key, null, dayCutoffHour, scope, selection.period)
      .then((result) => { if (!cancelled) setDetail(result); })
      .catch(() => { if (!cancelled) setDetail("error"); });
    return () => { cancelled = true; };
  }, [selection, dayCutoffHour, scope, refreshTrigger]);

  return <DetailPanelContent {...props} dayCutoffHour={dayCutoffHour} detail={detail} />;
}

export function DetailPanelContent({
  selection,
  onSelect,
  onClearSelection,
  parentBack,
  pinned,
  categories,
  dayCutoffHour = DEFAULT_DAY_CUTOFF_HOUR,
  onChanged,
  detail,
}: PanelProps & { detail: DetailState }) {
  const { period, historyItem, backTarget } = selection;
  const hasTopDetail = Boolean(historyItem);
  const clear = onClearSelection ?? (() => onSelect(null));

  const action = pinned ? (
    <button type="button" className="pill-btn" title="選択を解除 (Esc)" onClick={clear}>
      選択解除
    </button>
  ) : (
    <button type="button" className="icon-circle-btn" aria-label="詳細パネルを閉じる" onClick={clear}>
      ×
    </button>
  );

  return (
    <>
      {backTarget ? (
        <div className="inspector-breadcrumb">
          <button
            type="button"
            className="inspector-back-btn"
            onClick={() => onSelect({ key: backTarget.key, period })}
          >
            ← {backTarget.label} に戻る
          </button>
        </div>
      ) : parentBack ? (
        <div className="inspector-breadcrumb">
          <button
            type="button"
            className="inspector-back-btn"
            onClick={parentBack.onBack}
          >
            ← {parentBack.label} に戻る
          </button>
        </div>
      ) : null}
      {historyItem && <HistoryItemDetails item={historyItem} action={action} />}
      {detail !== null && typeof detail === "object" ? (
        <DetailInspector
          detail={detail}
          headerAction={hasTopDetail ? null : action}
          categories={categories}
          period={period}
          dayCutoffHour={dayCutoffHour}
          onChangePeriod={(next) => onSelect({ ...selection, period: next })}
          onInspectDomain={(domain) => onSelect({
            key: domain, period, backTarget: { key: detail.key, label: detail.display_name },
          })}
          onRename={async (name) => {
            await setAppName(detail.key, name);
            await onChanged();
          }}
          onUpdate={async (patch) => {
            await updateEntityMeta({
              entityType: detail.entity_type,
              key: detail.key,
              category: patch.category,
              categoryId: patch.categoryId ?? null,
            });
            await onChanged();
          }}
        />
      ) : (
        <div className="inspector-header">
          <div className="inspector-heading" role="status">
            {detail === "loading" ? "利用状況を読み込んでいます…"
              : detail === "error" ? "利用状況を取得できませんでした。"
              : historyItem?.item_kind === "app" ? "過去30日間に、このアプリの利用時間を集計できる記録がありません。"
              : hasTopDetail ? "過去30日間に、このサイトの利用時間を集計できる閲覧記録がありません。"
              : "過去30日間に集計対象の利用記録がありません。"}
          </div>
          {!hasTopDetail && action}
        </div>
      )}
      {detail === null && historyItem?.item_kind === "app" && (
        <AppTechnicalDetails appKey={selection.key} showKey={false} />
      )}
    </>
  );
}
