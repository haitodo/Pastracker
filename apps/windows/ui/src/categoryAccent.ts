/**
 * Only adjust lightness on small marks. The saved color still drives the
 * block tint and the color editor. CSS resolves the bounds on theme changes,
 * including for each stop of a consolidated block's gradient.
 */
export function categoryAccent(color: string): string {
  if (!color) return "var(--text-muted)";
  return `oklch(from ${color} clamp(var(--category-min-l), l, var(--category-max-l)) c h)`;
}
