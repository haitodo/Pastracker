export const DEFAULT_DAY_CUTOFF_HOUR = 0;

export function shiftIsoDate(iso: string, deltaDays: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + deltaDays);
  return date.toISOString().slice(0, 10);
}

export function currentLogicalDate(dayCutoffHour: number): string {
  const tokyoOffsetHours = 9;
  const cutoff = Math.min(12, dayCutoffHour);
  const shifted = Date.now() + (tokyoOffsetHours - cutoff) * 60 * 60 * 1000;
  return new Date(shifted).toISOString().slice(0, 10);
}
