import { useEffect, useRef, useState } from "react";
import { getCachedCloudflareUsageReport, getCloudflareUsageReport } from "../api";
import { formatCloudflareBytes, type QuotaOverview } from "../types";
import { CloudSyncIcon } from "./NavIcons";
import "./QuotaIndicator.css";

function Meter({ label, amount, limit, value }: {
  label: string; amount?: number | null; limit: number; value: string;
}) {
  return (
    <div className="quota-meter">
      <div><span>{label}</span><strong>{amount == null ? "未取得" : value}</strong></div>
      {amount != null && <div className="quota-track" aria-hidden="true">
        <span style={{ width: Math.min(100, amount * 100 / limit) + "%" }} />
      </div>}
    </div>
  );
}

function pct(n: number | null | undefined, total: number) {
  if (n == null) return "—";
  return n > 0 && n < total / 100 ? "<1%" : Math.floor(n * 100 / total) + "%";
}

export function QuotaIndicator({ revision, syncing, settingsOpen, onSettings }: {
  revision: number; syncing: boolean; settingsOpen: boolean; onSettings: () => void;
}) {
  const [info, setInfo] = useState<QuotaOverview>();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [expired, setExpired] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (settingsOpen) { setOpen(false); return; }
    if (syncing && !open) return;
    let active = true;
    // Only opening the popover can issue an Analytics request (subject to TTL).
    const load = open ? getCloudflareUsageReport(false) : getCachedCloudflareUsageReport();
    load.then(report => {
      if (active) {
        setInfo(report.overview);
        setFailed(false);
      }
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [open, revision, settingsOpen, syncing, expired]);

  useEffect(() => {
    if (!info?.expires_at) return;
    const id = window.setTimeout(() => setExpired(n => n + 1), Math.max(1000, info.expires_at - Date.now()));
    return () => window.clearTimeout(id);
  }, [info]);

  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open]);

  const capacity = info?.capacity_bytes;
  const writes = info?.writes;
  const level = failed ? "unknown" : info?.level ?? "unknown";
  const warning = ["notice", "warning", "critical"].includes(level);
  const message = failed ? "使用量を更新できませんでした" : info?.message ?? "使用量を確認中…";
  const compact = info?.compact ?? "無料枠 —";
  const other = warning && !/^(容量 |書込 )/.test(compact);
  const label = `容量 ${pct(capacity, 500_000_000)}　書込 ${pct(writes, 100_000)}`;
  return (
    <div ref={root} className="quota-inline tabular" data-level={level}>
      <button ref={trigger} type="button" className="quota-trigger" aria-expanded={open}
        aria-controls={open ? "quota-details" : undefined} aria-label={`無料枠 ${label}。 ${message}`}
        title={message} onClick={() => setOpen(v => !v)}>
        <CloudSyncIcon />
        {other || (writes == null && capacity == null) ? compact : <>
          <span className="quota-wide">{label}</span><span className="quota-narrow">{compact}</span>
        </>}
        {warning && <b aria-hidden="true">!</b>}
      </button>
      {open && <section id="quota-details" role="region" aria-label="Cloudflare 無料枠">
        <div className="quota-heading">
          <strong>Cloudflare 無料枠</strong>
          <button type="button" onClick={() => { setOpen(false); onSettings(); }}>全項目・設定 ›</button>
        </div>
        <div className="quota-message" role="status">{message}</div>
        <Meter label="このDBの容量" amount={capacity} limit={500_000_000}
          value={`${formatCloudflareBytes(capacity ?? 0)} / 500 MB`} />
        <Meter label="本日の書き込み" amount={writes} limit={100_000}
          value={`${(writes ?? 0).toLocaleString("ja-JP")} / 100,000 行`} />
        <small>アカウント全体 · 毎朝9時にリセット（日本時間）</small>
        <dl>{info?.details.map(([name, value]) =>
          <div key={name}><dt>{name}</dt><dd>{value}</dd></div>
        )}</dl>
      </section>}
    </div>
  );
}
