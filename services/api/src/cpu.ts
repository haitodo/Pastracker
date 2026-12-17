export interface CpuWindow {
  requests: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  exceeded: number;
}

export interface CpuProfile {
  http: CpuWindow | null;
  cron: CpuWindow | null;
}

export interface CpuRow {
  dimensions: { eventType: string };
  sum: { requests: number };
  quantiles: { cpuTimeP50: number; cpuTimeP95: number; cpuTimeP99: number };
}
export interface OutcomeRow {
  dimensions: { eventType: string; status: string };
  sum: { requests: number };
}

export function cpuProfile(rows: CpuRow[], outcomes: OutcomeRow[]): CpuProfile {
  function sample(event: string): CpuWindow | null {
    const row = rows.find(r => r.dimensions.eventType === event);
    if (!row || !row.sum.requests) return null;
    const q = row.quantiles;
    const times = [q.cpuTimeP50, q.cpuTimeP95, q.cpuTimeP99];
    if (times.some(n => !Number.isFinite(n) || n < 0)) return null;
    return {
      requests: row.sum.requests,
      p50_ms: q.cpuTimeP50 / 1000, p95_ms: q.cpuTimeP95 / 1000, p99_ms: q.cpuTimeP99 / 1000,
      exceeded: outcomes.filter(r => r.dimensions.eventType === event && /exceeded[_ ]?cpu|cpu[_ ]?exceeded/i.test(r.dimensions.status))
        .reduce((sum, r) => sum + r.sum.requests, 0),
    };
  }
  return {http: sample("fetch"), cron: sample("cron")};
}

// With little traffic a single outlier determines P99. Use P95 to set the
// page size and keep a safety margin on the first high sample.
export function nextBatch(http: CpuWindow | null, previous: number): number {
  if (!http) return 20;
  if (http.exceeded) return 5;
  if (http.p95_ms >= 10 && previous <= 10) return 5;
  if (http.p95_ms >= 8 || http.p99_ms >= 10) return 10;
  if (http.p95_ms >= 5 || http.requests < 20) return 20;
  return http.p99_ms < 8.5 ? 40 : 20;
}
