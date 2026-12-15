export type SidebarMenuKey = "timeline" | "apps" | "history";

export type SidebarWidthMap = Record<SidebarMenuKey, number>;

export interface SidebarMenuConfig {
  key: SidebarMenuKey;
  label: string;
  description: string;
  factoryDefault: number;
  minWidth: number;
  maxWidth: number;
  minMainWidth: number;
  maxRatio: number;
  presets: ReadonlyArray<{ label: string; width: number }>;
}

export const SIDEBAR_MENU_ORDER: readonly SidebarMenuKey[] = [
  "timeline",
  "apps",
  "history",
] as const;

export const SIDEBAR_DEFAULT_WIDTH = 460;
const SIDEBAR_MIN_WIDTH = 320;
const SIDEBAR_MAX_WIDTH = 960;
const SIDEBAR_MIN_MAIN_WIDTH = 360;
const SIDEBAR_MAX_RATIO = 0.65;

export const SIDEBAR_MENU_CONFIG: Record<SidebarMenuKey, SidebarMenuConfig> = {
  timeline: {
    key: "timeline",
    label: "タイムライン",
    description: "日・週カレンダーの右側にあるブロック詳細欄",
    factoryDefault: SIDEBAR_DEFAULT_WIDTH,
    minWidth: SIDEBAR_MIN_WIDTH,
    maxWidth: SIDEBAR_MAX_WIDTH,
    minMainWidth: SIDEBAR_MIN_MAIN_WIDTH,
    maxRatio: SIDEBAR_MAX_RATIO,
    presets: [
      { label: "狭め", width: 380 },
      { label: "標準", width: SIDEBAR_DEFAULT_WIDTH },
      { label: "広め", width: 600 },
      { label: "2列", width: 720 },
    ],
  },
  apps: {
    key: "apps",
    label: "アプリ・サイト",
    description: "一覧の右側にあるアプリ・サイトの詳細欄",
    factoryDefault: SIDEBAR_DEFAULT_WIDTH,
    minWidth: SIDEBAR_MIN_WIDTH,
    maxWidth: SIDEBAR_MAX_WIDTH,
    minMainWidth: SIDEBAR_MIN_MAIN_WIDTH,
    maxRatio: SIDEBAR_MAX_RATIO,
    presets: [
      { label: "狭め", width: 380 },
      { label: "標準", width: SIDEBAR_DEFAULT_WIDTH },
      { label: "広め", width: 600 },
      { label: "特大", width: 720 },
    ],
  },
  history: {
    key: "history",
    label: "履歴検索",
    description: "一覧の右側にある訪問ページやアプリタイトルの詳細欄",
    factoryDefault: SIDEBAR_DEFAULT_WIDTH,
    minWidth: SIDEBAR_MIN_WIDTH,
    maxWidth: SIDEBAR_MAX_WIDTH,
    minMainWidth: SIDEBAR_MIN_MAIN_WIDTH,
    maxRatio: SIDEBAR_MAX_RATIO,
    presets: [
      { label: "狭め", width: 380 },
      { label: "標準", width: SIDEBAR_DEFAULT_WIDTH },
      { label: "広め", width: 600 },
      { label: "特大", width: 720 },
    ],
  },
};

export const SIDEBAR_FACTORY_DEFAULTS: SidebarWidthMap = {
  timeline: SIDEBAR_MENU_CONFIG.timeline.factoryDefault,
  apps: SIDEBAR_MENU_CONFIG.apps.factoryDefault,
  history: SIDEBAR_MENU_CONFIG.history.factoryDefault,
};

const DEFAULTS_STORAGE_KEY = "pastracker.sidebar.defaults";
const WIDTHS_STORAGE_KEY = "pastracker.sidebar.widths";
const LEGACY_TIMELINE_WIDTH_KEY = "pastracker.timeline.sidebarWidth";

export function clampSidebarConfigWidth(menu: SidebarMenuKey, raw: number): number {
  const cfg = SIDEBAR_MENU_CONFIG[menu];
  if (!Number.isFinite(raw)) return cfg.factoryDefault;
  return Math.round(Math.max(cfg.minWidth, Math.min(cfg.maxWidth, raw)));
}

export function getMaxAllowedSidebarWidth(
  menu: SidebarMenuKey,
  containerWidth: number,
  fallbackMax?: number,
): number {
  const cfg = SIDEBAR_MENU_CONFIG[menu];
  if (containerWidth <= 0) {
    return Math.max(cfg.factoryDefault, fallbackMax ?? cfg.maxWidth);
  }
  const byRatio = Math.floor(containerWidth * cfg.maxRatio);
  const byMainMin = containerWidth - cfg.minMainWidth;
  return Math.max(cfg.minWidth, Math.min(cfg.maxWidth, byRatio, byMainMin));
}

export function clampEffectiveSidebarWidth(
  menu: SidebarMenuKey,
  width: number,
  containerWidth: number,
): number {
  const cfg = SIDEBAR_MENU_CONFIG[menu];
  const maxAllowed = getMaxAllowedSidebarWidth(menu, containerWidth, width);
  return Math.round(Math.max(cfg.minWidth, Math.min(maxAllowed, width)));
}

function readJsonRecord(key: string): Record<string, unknown> | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore storage/parse failures
  }
  return null;
}

export function loadSidebarDefaults(): SidebarWidthMap {
  const saved = readJsonRecord(DEFAULTS_STORAGE_KEY);
  return {
    timeline:
      typeof saved?.timeline === "number"
        ? clampSidebarConfigWidth("timeline", saved.timeline)
        : SIDEBAR_FACTORY_DEFAULTS.timeline,
    apps:
      typeof saved?.apps === "number"
        ? clampSidebarConfigWidth("apps", saved.apps)
        : SIDEBAR_FACTORY_DEFAULTS.apps,
    history:
      typeof saved?.history === "number"
        ? clampSidebarConfigWidth("history", saved.history)
        : SIDEBAR_FACTORY_DEFAULTS.history,
  };
}

export function saveSidebarDefaults(defaults: SidebarWidthMap): void {
  try {
    window.localStorage.setItem(DEFAULTS_STORAGE_KEY, JSON.stringify(defaults));
  } catch {
    // ignore storage failures
  }
}

export function loadSidebarWidths(defaults: SidebarWidthMap): SidebarWidthMap {
  const saved = readJsonRecord(WIDTHS_STORAGE_KEY);

  let legacyTimeline: number | null = null;
  try {
    const legacyRaw = window.localStorage.getItem(LEGACY_TIMELINE_WIDTH_KEY);
    if (legacyRaw) {
      const n = Number.parseInt(legacyRaw, 10);
      if (Number.isFinite(n)) legacyTimeline = clampSidebarConfigWidth("timeline", n);
    }
  } catch {
    // ignore storage failures
  }

  return {
    timeline:
      typeof saved?.timeline === "number"
        ? clampSidebarConfigWidth("timeline", saved.timeline)
        : legacyTimeline ?? defaults.timeline,
    apps:
      typeof saved?.apps === "number"
        ? clampSidebarConfigWidth("apps", saved.apps)
        : defaults.apps,
    history:
      typeof saved?.history === "number"
        ? clampSidebarConfigWidth("history", saved.history)
        : defaults.history,
  };
}

export function saveSidebarWidths(widths: SidebarWidthMap): void {
  try {
    window.localStorage.setItem(WIDTHS_STORAGE_KEY, JSON.stringify(widths));
    window.localStorage.setItem(LEGACY_TIMELINE_WIDTH_KEY, String(widths.timeline));
  } catch {
    // ignore storage failures
  }
}
