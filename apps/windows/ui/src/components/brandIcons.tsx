import type { ReactNode } from "react";

export type BrandIconId =
  | "vscode"
  | "cursor"
  | "zed"
  | "terminal"
  | "edge"
  | "chrome"
  | "firefox"
  | "brave"
  | "vivaldi"
  | "opera"
  | "arc"
  | "zen"
  | "safari"
  | "figma"
  | "github"
  | "gitlab"
  | "linear"
  | "vercel"
  | "cloudflare"
  | "notion"
  | "obsidian"
  | "slack"
  | "discord"
  | "zoom"
  | "teams"
  | "gmail"
  | "outlook"
  | "meet"
  | "line"
  | "youtube"
  | "x"
  | "spotify"
  | "netflix"
  | "twitch"
  | "reddit"
  | "chatgpt"
  | "claude"
  | "gemini"
  | "google"
  | "gdocs"
  | "gcalendar"
  | "qiita"
  | "zenn"
  | "note"
  | "excel"
  | "word"
  | "powerpoint"
  | "amazon"
  | "instagram"
  | "bluesky"
  | "stackoverflow"
  | "rustdocs"
  | "explorer"
  | "browser";

/**
 * Match an entity (key, display_name, entity_type, browser_family) to a crisp built-in brand icon.
 */
export function matchBrandIconId(params: {
  entityKey?: string | null;
  displayName?: string | null;
  entityType?: string | null;
  browserFamily?: string | null;
}): BrandIconId | null {
  const key = (params.entityKey ?? "").toLowerCase().trim();
  const name = (params.displayName ?? "").toLowerCase().trim();
  const type = (params.entityType ?? "").toLowerCase().trim();
  const bf = (params.browserFamily ?? "").toLowerCase().trim();
  const domain = key.replace(/^www\./, "");

  // 1. Specific websites / domains first (avoid matching browserFamily for website items)
  if (type === "website" || (!key.startsWith("windows:") && !key.startsWith("android:") && !key.startsWith("browser:") && key.includes("."))) {
    if (domain.includes("youtube.com") || domain === "youtu.be" || name === "youtube") return "youtube";
    if (domain === "github.com" || domain.endsWith(".github.com") || domain.endsWith(".github.io")) return "github";
    if (domain === "gitlab.com" || domain.endsWith(".gitlab.com")) return "gitlab";
    if (domain === "figma.com" || domain.endsWith(".figma.com")) return "figma";
    if (domain === "linear.app") return "linear";
    if (domain === "vercel.com" || domain.endsWith(".vercel.app")) return "vercel";
    if (domain.includes("cloudflare.com")) return "cloudflare";
    if (domain === "notion.so" || domain === "notion.site" || domain.endsWith(".notion.so")) return "notion";
    if (domain === "slack.com" || domain.endsWith(".slack.com")) return "slack";
    if (domain === "discord.com" || domain === "discord.gg") return "discord";
    if (domain === "zoom.us" || domain.endsWith(".zoom.us")) return "zoom";
    if (domain === "teams.microsoft.com" || domain.endsWith(".teams.microsoft.com")) return "teams";
    if (domain === "mail.google.com") return "gmail";
    if (domain === "meet.google.com") return "meet";
    if (domain === "calendar.google.com") return "gcalendar";
    if (domain === "docs.google.com" || domain === "drive.google.com" || domain === "sheets.google.com" || domain === "slides.google.com") return "gdocs";
    if (domain === "gemini.google.com") return "gemini";
    if (domain === "google.com" || domain === "google.co.jp" || domain.endsWith(".google.com")) return "google";
    if (domain.includes("outlook.live.com") || domain.includes("outlook.office.com")) return "outlook";
    if (domain === "x.com" || domain === "twitter.com") return "x";
    if (domain === "chatgpt.com" || domain === "chat.openai.com" || domain === "openai.com") return "chatgpt";
    if (domain === "claude.ai" || domain === "anthropic.com") return "claude";
    if (domain === "qiita.com") return "qiita";
    if (domain === "zenn.dev") return "zenn";
    if (domain === "note.com") return "note";
    if (domain.includes("spotify.com")) return "spotify";
    if (domain.includes("netflix.com")) return "netflix";
    if (domain.includes("twitch.tv")) return "twitch";
    if (domain.includes("reddit.com")) return "reddit";
    if (domain.includes("amazon.co.jp") || domain.includes("amazon.com")) return "amazon";
    if (domain.includes("instagram.com")) return "instagram";
    if (domain === "bsky.app") return "bluesky";
    if (domain === "stackoverflow.com") return "stackoverflow";
    if (domain === "docs.rs" || domain.includes("rust-lang.org")) return "rustdocs";
  }

  // 2. Editors, terminals, productivity, communication, media apps
  if (key.endsWith("code.exe") || key.includes("visual studio code") || name.includes("visual studio code") || name === "vs code") return "vscode";
  if (key.endsWith("cursor.exe") || name === "cursor") return "cursor";
  if (key.endsWith("zed.exe") || name === "zed") return "zed";
  if (key.includes("windowsterminal") || key.endsWith("wt.exe") || key.endsWith("powershell.exe") || key.endsWith("pwsh.exe") || key.endsWith("cmd.exe") || name.includes("terminal") || name.includes("powershell")) return "terminal";
  if (key.endsWith("figma.exe") || key === "android:com.figma.mirror" || name === "figma") return "figma";
  if (key === "android:com.github.android" || name === "github") return "github";
  if (key.endsWith("obsidian.exe") || key.includes("md.obsidian") || name === "obsidian") return "obsidian";
  if (key.endsWith("notion.exe") || key.includes("notion.id") || name === "notion") return "notion";
  if (key.endsWith("slack.exe") || key === "android:com.slack" || name === "slack") return "slack";
  if (key.endsWith("discord.exe") || key === "android:com.discord" || name === "discord") return "discord";
  if (key.endsWith("zoom.exe") || key.includes("zoom.videomeetings") || name === "zoom") return "zoom";
  if (key.endsWith("ms-teams.exe") || key.endsWith("teams.exe") || key === "android:com.microsoft.teams" || name.includes("teams")) return "teams";
  if (key.endsWith("outlook.exe") || key === "android:com.microsoft.office.outlook" || name === "outlook") return "outlook";
  if (key === "android:com.google.android.gm" || name === "gmail") return "gmail";
  if (key === "android:com.google.android.apps.meetings" || key === "android:com.google.android.apps.tachyon" || name === "google meet") return "meet";
  if (key.endsWith("line.exe") || key === "android:jp.naver.line.android" || name === "line") return "line";
  if (key.endsWith("excel.exe") || key === "android:com.microsoft.office.excel" || name.includes("excel")) return "excel";
  if (key.endsWith("winword.exe") || key === "android:com.microsoft.office.word" || name.includes("microsoft word")) return "word";
  if (key.endsWith("powerpnt.exe") || key === "android:com.microsoft.office.powerpoint" || name.includes("powerpoint")) return "powerpoint";
  if (key.endsWith("spotify.exe") || key === "android:com.spotify.music" || name === "spotify") return "spotify";
  if (key === "android:com.google.android.youtube" || name === "youtube") return "youtube";
  if (key === "android:com.netflix.mediaclient" || name === "netflix") return "netflix";
  if (key === "android:tv.twitch.android.app" || name === "twitch") return "twitch";
  if (key === "android:com.reddit.frontpage" || name === "reddit") return "reddit";
  if (key === "android:com.openai.chatgpt" || name === "chatgpt") return "chatgpt";
  if (key === "android:com.anthropic.claude" || name === "claude") return "claude";
  if (key === "android:com.google.android.apps.bard" || name === "gemini") return "gemini";
  if (key === "android:com.google.android.googlequicksearchbox" || name === "google") return "google";
  if (key === "android:com.twitter.android" || name === "x") return "x";
  if (key === "android:com.instagram.android" || name === "instagram") return "instagram";
  if (key === "android:xyz.blueskyweb.app" || name === "bluesky") return "bluesky";
  if (key === "android:mu.note.android" || name === "note") return "note";
  if (
    key === "android:com.google.android.apps.docs" ||
    key.startsWith("android:com.google.android.apps.docs.editors.") ||
    key === "android:com.google.android.apps.googledrive" ||
    name === "google ドキュメント"
  ) return "gdocs";
  if (key === "android:com.google.android.calendar" || name === "google カレンダー") return "gcalendar";
  if (key.includes("amazon")) return "amazon";
  if (key.endsWith("explorer.exe") || name === "エクスプローラー" || name === "file explorer") return "explorer";

  // 3. Browsers (by key, browserFamily, or name)
  if (key === "browser:edge" || key.endsWith("msedge.exe") || key === "android:com.microsoft.emmx" || name.includes("edge")) return "edge";
  if (key === "browser:chrome" || key.endsWith("chrome.exe") || key === "android:com.android.chrome" || name.includes("chrome")) return "chrome";
  if (key === "browser:firefox" || key.endsWith("firefox.exe") || key === "android:org.mozilla.firefox" || name.includes("firefox")) return "firefox";
  if (key === "browser:brave" || key.endsWith("brave.exe") || key === "android:com.brave.browser" || name.includes("brave")) return "brave";
  if (key === "browser:vivaldi" || key.endsWith("vivaldi.exe") || key === "android:com.vivaldi.browser" || name.includes("vivaldi")) return "vivaldi";
  if (key === "browser:opera" || key.endsWith("opera.exe") || key === "android:com.opera.browser" || name.includes("opera")) return "opera";
  if (key === "browser:arc" || key.endsWith("arc.exe") || name === "arc") return "arc";
  if (key === "browser:zen" || key.endsWith("zen.exe") || name.includes("zen browser")) return "zen";
  if (name.includes("safari")) return "safari";

  if (type !== "website" && bf) {
    if (bf === "edge") return "edge";
    if (bf === "chrome") return "chrome";
    if (bf === "firefox") return "firefox";
    if (bf === "brave") return "brave";
    if (bf === "vivaldi") return "vivaldi";
    if (bf === "opera") return "opera";
    if (bf === "arc") return "arc";
    if (bf === "zen") return "zen";
    return "browser";
  }

  return null;
}

export function renderBrandSvg(id: BrandIconId, size: number): ReactNode {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    xmlns: "http://www.w3.org/2000/svg",
    "aria-hidden": true as const,
  };

  switch (id) {
    case "vscode":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#0F172A" />
          <path d="M16.8 4.4L9.2 11.4L6.1 9L4.7 10.1L7.3 12L4.7 13.9L6.1 15L9.2 12.6L16.8 19.6L19.5 18.3V5.7L16.8 4.4Z" fill="#007ACC" />
          <path d="M16.8 4.4V19.6L19.5 18.3V5.7L16.8 4.4Z" fill="#38BDF8" />
          <path d="M16.8 8.3L12.1 12L16.8 15.7V8.3Z" fill="#0F172A" />
        </svg>
      );
    case "cursor":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#18181B" />
          <path d="M12 4.2L19 8.2V15.8L12 19.8L5 15.8V8.2L12 4.2Z" stroke="#E4E4E7" strokeWidth="1.4" />
          <path d="M12 4.2L19 8.2L12 12.2L5 8.2L12 4.2Z" fill="#FFFFFF" fillOpacity="0.92" />
          <path d="M12 12.2L19 8.2V15.8L12 19.8V12.2Z" fill="#A1A1AA" />
        </svg>
      );
    case "zed":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#14151A" />
          <rect x="4.5" y="4.5" width="15" height="15" rx="2.5" stroke="#E4E4E7" strokeWidth="1.4" />
          <path d="M8.2 8.8H15.8L8.2 15.2H15.8" stroke="#F4F4F5" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "terminal":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1E293B" />
          <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" fill="#0F172A" stroke="#475569" strokeWidth="1" />
          <path d="M7.2 9.4L10.3 12L7.2 14.6" stroke="#38BDF8" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M12.2 14.6H16.6" stroke="#E2E8F0" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case "edge":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#0B2239" />
          <circle cx="12" cy="12" r="7.4" fill="#0078D7" />
          <path d="M18.8 14.6C17.6 17.5 14.8 19.4 11.4 19.4C7.5 19.4 4.6 16.5 4.6 12.6C4.6 9.5 6.8 6.8 9.9 6.1C7.9 7.8 7.6 10.7 9.4 12.6C11 14.2 13.8 14.3 15.7 13.2C14.7 15.1 12.5 15.9 10.6 15.3C12.3 17.2 16 17.1 18.8 14.6Z" fill="#38BDF8" />
          <path d="M6.4 7.7C8.2 5.4 11.3 4.3 14.4 5.1C17.4 5.9 19.4 8.5 19.4 11.5C19.4 12.9 18.4 14 16.9 14C15.5 14 14.5 13 14.5 11.7C14.5 9.9 13 8.5 11.1 8.5C9.4 8.5 7.7 9.3 6.4 7.7Z" fill="#34D399" />
        </svg>
      );
    case "chrome":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#181C24" />
          <path d="M12 4.5A7.5 7.5 0 0 1 18.9 9H12A3 3 0 0 0 9.4 10.5L6.2 6.8A7.5 7.5 0 0 1 12 4.5Z" fill="#EA4335" />
          <path d="M18.9 9A7.5 7.5 0 0 1 11.6 19.5L14.6 13.5A3 3 0 0 0 12 9H18.9Z" fill="#FBBC05" />
          <path d="M11.6 19.5A7.5 7.5 0 0 1 6.2 6.8L9.4 10.5A3 3 0 0 0 14.6 13.5L11.6 19.5Z" fill="#34A853" />
          <circle cx="12" cy="12" r="3.4" fill="#FFFFFF" />
          <circle cx="12" cy="12" r="2.5" fill="#4285F4" />
        </svg>
      );
    case "firefox":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1E1433" />
          <circle cx="12" cy="12.2" r="7.2" fill="#FF7139" />
          <path d="M16.5 6.8C18.5 8.5 19.4 11.3 18.5 14.2C17.4 17.6 13.8 19.6 10.2 18.9C7.4 18.3 5.2 15.8 5.2 12.8C5.2 10.5 6.4 8.4 8.3 7.3C7.7 9.1 8.4 11.2 10.1 12.1C11.7 13 14.1 12.5 15.1 10.8C15.9 9.5 15.7 8 16.5 6.8Z" fill="#FFAB2E" />
          <circle cx="12.2" cy="12.8" r="3.2" fill="#7C3AED" />
        </svg>
      );
    case "brave":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#2A1208" />
          <path d="M12 4.5L18.2 7.5L16.6 15.4L12 19.5L7.4 15.4L5.8 7.5L12 4.5Z" fill="#FB542B" />
          <path d="M12 7.2L15.4 9.2L14.2 14.5L12 16.5L9.8 14.5L8.6 9.2L12 7.2Z" fill="#FFF7ED" />
          <path d="M12 10.8L13.5 13.3H10.5L12 10.8Z" fill="#FB542B" />
        </svg>
      );
    case "vivaldi":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#EF3939" />
          <path d="M7.5 8.2L12 16.8L16.5 8.2" stroke="#FFFFFF" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "opera":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1F0B0E" />
          <circle cx="12" cy="12" r="6.8" stroke="#FF1B2D" strokeWidth="3.2" />
        </svg>
      );
    case "arc":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#312E81" />
          <path d="M6.8 17.5L12 5.8L17.2 17.5" stroke="#A5B4FC" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M8.8 14.2C10.5 12.9 13.5 12.9 15.2 14.2" stroke="#F472B6" strokeWidth="2" strokeLinecap="round" />
        </svg>
      );
    case "zen":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1E293B" />
          <circle cx="12" cy="12" r="6.5" stroke="#E2E8F0" strokeWidth="1.6" />
          <circle cx="12" cy="12" r="3" stroke="#94A3B8" strokeWidth="1.5" />
        </svg>
      );
    case "safari":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#0284C7" />
          <circle cx="12" cy="12" r="7.5" stroke="#E0F2FE" strokeWidth="1.3" />
          <path d="M15.8 8.2L13.3 13.3L8.2 15.8L10.7 10.7L15.8 8.2Z" fill="#EF4444" />
          <path d="M10.7 10.7L13.3 13.3L8.2 15.8L10.7 10.7Z" fill="#FFFFFF" />
        </svg>
      );
    case "figma":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1E1E24" />
          <path d="M9.5 4.8H12V9.6H9.5A2.4 2.4 0 0 1 9.5 4.8Z" fill="#F24E1E" />
          <path d="M12 4.8H14.5A2.4 2.4 0 0 1 14.5 9.6H12V4.8Z" fill="#FF7262" />
          <path d="M9.5 9.6H12V14.4H9.5A2.4 2.4 0 0 1 9.5 9.6Z" fill="#A259FF" />
          <circle cx="14.4" cy="12" r="2.4" fill="#1ABCFE" />
          <path d="M9.5 14.4H12V16.8A2.4 2.4 0 1 1 9.5 14.4Z" fill="#0ACF83" />
        </svg>
      );
    case "github":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1B1F24" />
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M12 4.8C8 4.8 4.8 8 4.8 12C4.8 15.2 6.9 17.9 9.7 18.8C10.1 18.9 10.2 18.6 10.2 18.4V17C8.2 17.4 7.8 16.1 7.8 16.1C7.5 15.3 7 15.1 7 15.1C6.3 14.6 7 14.6 7 14.6C7.7 14.7 8.1 15.4 8.1 15.4C8.8 16.5 9.8 16.2 10.2 16C10.3 15.5 10.5 15.2 10.7 15C9.1 14.8 7.5 14.2 7.5 11.4C7.5 10.6 7.8 10 8.2 9.5C8.1 9.3 7.9 8.6 8.3 7.6C8.3 7.6 8.9 7.4 10.2 8.3C10.8 8.1 11.4 8.1 12 8.1C12.6 8.1 13.2 8.1 13.8 8.3C15.1 7.4 15.7 7.6 15.7 7.6C16.1 8.6 15.9 9.3 15.8 9.5C16.2 10 16.5 10.6 16.5 11.4C16.5 14.2 14.9 14.8 13.3 15C13.6 15.2 13.8 15.7 13.8 16.4V18.4C13.8 18.6 13.9 18.9 14.3 18.8C17.1 17.9 19.2 15.2 19.2 12C19.2 8 16 4.8 12 4.8Z"
            fill="#F8FAFC"
          />
        </svg>
      );
    case "gitlab":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1F1624" />
          <path d="M12 18.6L15 9.6H9L12 18.6Z" fill="#E24329" />
          <path d="M12 18.6L9 9.6H5.2L12 18.6Z" fill="#FC6D26" />
          <path d="M12 18.6L15 9.6H18.8L12 18.6Z" fill="#FC6D26" />
          <path d="M5.2 9.6L6.8 5.2L9 9.6H5.2Z" fill="#FCA326" />
          <path d="M18.8 9.6L17.2 5.2L15 9.6H18.8Z" fill="#FCA326" />
        </svg>
      );
    case "linear":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#5E6AD2" />
          <circle cx="12" cy="12" r="6.5" stroke="#FFFFFF" strokeWidth="1.6" />
          <path d="M6.5 14.2L9.8 17.5M5.8 11.5L12.5 18.2M7.3 9.2L14.8 16.7" stroke="#FFFFFF" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      );
    case "vercel":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#111113" />
          <path d="M12 6.2L18.5 17.2H5.5L12 6.2Z" fill="#FFFFFF" />
        </svg>
      );
    case "cloudflare":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#23140A" />
          <path d="M16.6 15.8H7.2C5.8 15.8 4.8 14.8 4.8 13.5C4.8 12.3 5.7 11.4 6.9 11.2C7.3 9.2 9.1 7.8 11.2 7.8C13.4 7.8 15.2 9.3 15.6 11.4H16.5C17.9 11.4 19 12.4 19 13.6C19 14.8 17.9 15.8 16.6 15.8Z" fill="#F38020" />
        </svg>
      );
    case "notion":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#F4F4F5" />
          <rect x="5" y="5" width="14" height="14" rx="2.5" stroke="#18181B" strokeWidth="1.5" />
          <path d="M9.2 15.4V8.8L14.8 15.4V8.8" stroke="#18181B" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "obsidian":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1E1433" />
          <path d="M13.2 4.5L18 9.2L15.6 18.8L9.6 19.5L6.2 13.6L9.4 6.8L13.2 4.5Z" fill="#7C3AED" />
          <path d="M13.2 4.5L18 9.2L12.6 12.6L9.4 6.8L13.2 4.5Z" fill="#A78BFA" />
        </svg>
      );
    case "slack":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1E1824" />
          <rect x="6" y="10.2" width="4.8" height="2.1" rx="1.05" fill="#36C5F0" />
          <rect x="10.2" y="5.5" width="2.1" height="4.8" rx="1.05" fill="#2EB67D" />
          <rect x="13.2" y="11.7" width="4.8" height="2.1" rx="1.05" fill="#ECB22E" />
          <rect x="11.7" y="13.7" width="2.1" height="4.8" rx="1.05" fill="#E01E5A" />
          <circle cx="9.6" cy="7.5" r="1.2" fill="#36C5F0" />
          <circle cx="15.8" cy="9.4" r="1.2" fill="#2EB67D" />
          <circle cx="14.4" cy="16.5" r="1.2" fill="#ECB22E" />
          <circle cx="8.2" cy="14.6" r="1.2" fill="#E01E5A" />
        </svg>
      );
    case "discord":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#5865F2" />
          <path d="M16.8 8.3C15.8 7.8 14.8 7.5 13.7 7.3L13.3 8.1C12.4 8 11.6 8 10.7 8.1L10.3 7.3C9.2 7.5 8.2 7.8 7.2 8.3C5.3 11.2 4.8 14 5.1 16.7C6.4 17.6 7.7 18.2 9.1 18.6L9.9 17.4C9.3 17.2 8.8 16.9 8.3 16.6L8.7 16.3C10.8 17.2 13.2 17.2 15.3 16.3L15.7 16.6C15.2 16.9 14.7 17.2 14.1 17.4L14.9 18.6C16.3 18.2 17.6 17.6 18.9 16.7C19.2 13.6 18.4 10.8 16.8 8.3Z" fill="#FFFFFF" />
          <circle cx="9.8" cy="13.2" r="1.25" fill="#5865F2" />
          <circle cx="14.2" cy="13.2" r="1.25" fill="#5865F2" />
        </svg>
      );
    case "zoom":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#2D8CFF" />
          <rect x="5.2" y="8.4" width="9.4" height="7.2" rx="1.8" fill="#FFFFFF" />
          <path d="M15.4 10.6L18.8 8.7V15.3L15.4 13.4V10.6Z" fill="#FFFFFF" />
        </svg>
      );
    case "teams":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#4B53BC" />
          <rect x="5" y="7" width="10.2" height="10.2" rx="2" fill="#7B83EB" />
          <path d="M7.6 10H12.6M10.1 10V15" stroke="#FFFFFF" strokeWidth="1.9" strokeLinecap="round" />
          <circle cx="17.2" cy="9.2" r="1.8" fill="#C7D2FE" />
          <path d="M15.5 16.5V12.8C15.5 12 16.2 11.5 17.1 11.5H18.4C19 11.5 19.5 12 19.5 12.6V15.5C19.5 16.3 18.8 17 18 17H15.5V16.5Z" fill="#A5B4FC" />
        </svg>
      );
    case "gmail":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#FFFFFF" />
          <path d="M5.5 17.2V8.4L12 13.1L18.5 8.4V17.2" stroke="#EA4335" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M5.5 8.4V17.2" stroke="#4285F4" strokeWidth="2.1" strokeLinecap="round" />
          <path d="M18.5 8.4V17.2" stroke="#34A853" strokeWidth="2.1" strokeLinecap="round" />
        </svg>
      );
    case "outlook":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#0078D4" />
          <rect x="5.5" y="7.2" width="13" height="9.6" rx="1.8" stroke="#FFFFFF" strokeWidth="1.6" />
          <path d="M6.2 8.2L12 12.6L17.8 8.2" stroke="#FFFFFF" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "meet":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#182224" />
          <rect x="5.2" y="7.8" width="9.5" height="8.4" rx="1.8" fill="#00AC47" />
          <path d="M14.7 10.2L18.8 7.8V16.2L14.7 13.8V10.2Z" fill="#FFBA00" />
          <path d="M5.2 12H10.5V16.2H7C6 16.2 5.2 15.4 5.2 14.4V12Z" fill="#0066DA" />
        </svg>
      );
    case "line":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#06C755" />
          <path d="M12 6.2C8.2 6.2 5.2 8.6 5.2 11.6C5.2 14.2 7.5 16.4 10.6 16.9L10.3 19L13.5 16.9C16.7 16.4 18.8 14.2 18.8 11.6C18.8 8.6 15.8 6.2 12 6.2Z" fill="#FFFFFF" />
        </svg>
      );
    case "youtube":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#201114" />
          <rect x="4" y="6.4" width="16" height="11.2" rx="3.4" fill="#FF0033" />
          <path d="M10.4 9.4L15.1 12L10.4 14.6V9.4Z" fill="#FFFFFF" />
        </svg>
      );
    case "x":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#141418" />
          <path d="M6.4 6.2H9.3L12.6 10.6L16.3 6.2H17.8L13.3 11.5L18.1 17.8H15.2L11.6 13.1L7.6 17.8H6.1L10.9 12.2L6.4 6.2Z" fill="#FFFFFF" />
        </svg>
      );
    case "spotify":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1DB954" />
          <path d="M7.3 9.7C10.5 8.8 14.1 9 16.8 10.5" stroke="#09090B" strokeWidth="1.9" strokeLinecap="round" />
          <path d="M8.1 12.6C10.7 11.9 13.6 12.1 15.8 13.3" stroke="#09090B" strokeWidth="1.7" strokeLinecap="round" />
          <path d="M8.9 15.3C10.9 14.8 13.1 15 14.8 15.9" stroke="#09090B" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
    case "netflix":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#141414" />
          <path d="M8.2 18V6H10.5L13.6 14.5V6H15.8V18H13.5L10.4 9.5V18H8.2Z" fill="#E50914" />
        </svg>
      );
    case "twitch":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#9146FF" />
          <path d="M6.8 5.5H18.2V13.8L15 17H12L9.8 19V17H6.8V5.5Z" fill="#FFFFFF" />
          <path d="M11.2 9.2V12.8M14.8 9.2V12.8" stroke="#9146FF" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
    case "reddit":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#FF4500" />
          <ellipse cx="12" cy="13.5" rx="6.2" ry="4.5" fill="#FFFFFF" />
          <circle cx="9.8" cy="13.2" r="1.1" fill="#FF4500" />
          <circle cx="14.2" cy="13.2" r="1.1" fill="#FF4500" />
          <path d="M12 9L13.4 6.2L16.3 6.9" stroke="#FFFFFF" strokeWidth="1.3" strokeLinecap="round" />
          <circle cx="17" cy="7.1" r="1.1" fill="#FFFFFF" />
        </svg>
      );
    case "chatgpt":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#10A37F" />
          <circle cx="12" cy="12" r="5.6" stroke="#FFFFFF" strokeWidth="1.6" strokeDasharray="3.8 2" />
          <circle cx="12" cy="12" r="2.2" stroke="#FFFFFF" strokeWidth="1.5" />
        </svg>
      );
    case "claude":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#D97757" />
          <path d="M12 5.4V18.6M5.4 12H18.6M7.4 7.4L16.6 16.6M16.6 7.4L7.4 16.6" stroke="#FFF7ED" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case "gemini":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#172554" />
          <path d="M12 4.8C12.8 9.2 14.8 11.2 19.2 12C14.8 12.8 12.8 14.8 12 19.2C11.2 14.8 9.2 12.8 4.8 12C9.2 11.2 11.2 9.2 12 4.8Z" fill="#60A5FA" />
        </svg>
      );
    case "google":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#FFFFFF" />
          <path d="M17.8 12.2C17.8 11.8 17.8 11.4 17.7 11H12V13.4H15.3C15.1 14.2 14.6 14.9 13.9 15.3V16.9H15.9C17.1 15.8 17.8 14.2 17.8 12.2Z" fill="#4285F4" />
          <path d="M12 18.2C13.6 18.2 15 17.7 15.9 16.9L13.9 15.3C13.4 15.7 12.8 15.9 12 15.9C10.5 15.9 9.2 14.9 8.7 13.5H6.6V15.1C7.6 17 9.6 18.2 12 18.2Z" fill="#34A853" />
          <path d="M8.7 13.5C8.5 13 8.5 12.5 8.5 12C8.5 11.5 8.6 11 8.7 10.5V8.9H6.6C6.1 9.9 5.8 10.9 5.8 12C5.8 13.1 6.1 14.1 6.6 15.1L8.7 13.5Z" fill="#FBBC05" />
          <path d="M12 8.1C12.9 8.1 13.7 8.4 14.3 9L16 7.3C15 6.4 13.6 5.8 12 5.8C9.6 5.8 7.6 7 6.6 8.9L8.7 10.5C9.2 9.1 10.5 8.1 12 8.1Z" fill="#EA4335" />
        </svg>
      );
    case "gdocs":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#2563EB" />
          <path d="M8 8.5H16M8 12H16M8 15.5H13.2" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case "gcalendar":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1A73E8" />
          <rect x="5.5" y="6.5" width="13" height="12" rx="2" fill="#FFFFFF" />
          <rect x="5.5" y="6.5" width="13" height="3.6" rx="1.5" fill="#60A5FA" />
          <text x="12" y="16" textAnchor="middle" fill="#1A73E8" fontSize="6.8" className="emphasis" fontFamily="sans-serif">31</text>
        </svg>
      );
    case "qiita":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#55C500" />
          <circle cx="11.6" cy="11.4" r="4.4" stroke="#FFFFFF" strokeWidth="2.1" />
          <path d="M14.8 14.6L17.4 17.2" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" />
        </svg>
      );
    case "zenn":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#3EA8FF" />
          <path d="M7.5 8H16.5L7.5 16H16.5" stroke="#FFFFFF" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "note":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#2CB696" />
          <path d="M8.5 16.5V9.5C8.5 8.4 9.4 7.5 10.5 7.5H13.5C14.6 7.5 15.5 8.4 15.5 9.5V16.5" stroke="#FFFFFF" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      );
    case "excel":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#217346" />
          <path d="M8 7.5L16 16.5M16 7.5L8 16.5" stroke="#FFFFFF" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      );
    case "word":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#2B579A" />
          <path d="M6.8 8L9 16L12 10L15 16L17.2 8" stroke="#FFFFFF" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "powerpoint":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#D24726" />
          <path d="M9 17V7.5H13C14.7 7.5 15.8 8.6 15.8 10.2C15.8 11.8 14.7 12.9 13 12.9H9" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "amazon":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#232F3E" />
          <path d="M6.8 14.5C9.5 16.8 14.4 16.8 17.2 14.5" stroke="#FF9900" strokeWidth="2" strokeLinecap="round" />
          <path d="M15.4 13.8L17.6 14.3L16.7 16.5" stroke="#FF9900" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          <text x="12" y="12.6" textAnchor="middle" fill="#FFFFFF" fontSize="8.5" className="emphasis" fontFamily="sans-serif">a</text>
        </svg>
      );
    case "instagram":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#E1306C" />
          <rect x="6.5" y="6.5" width="11" height="11" rx="3.2" stroke="#FFFFFF" strokeWidth="1.7" />
          <circle cx="12" cy="12" r="2.7" stroke="#FFFFFF" strokeWidth="1.7" />
          <circle cx="15.3" cy="8.7" r="0.9" fill="#FFFFFF" />
        </svg>
      );
    case "bluesky":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1185FE" />
          <path d="M12 12.2C10.5 9.2 7.5 6.8 6.4 7.7C5.5 8.5 6.3 11.8 7.5 13C6.8 13.8 7 15.8 8.8 16.4C10.2 16.9 11.5 15.5 12 14.2C12.5 15.5 13.8 16.9 15.2 16.4C17 15.8 17.2 13.8 16.5 13C17.7 11.8 18.5 8.5 17.6 7.7C16.5 6.8 13.5 9.2 12 12.2Z" fill="#FFFFFF" />
        </svg>
      );
    case "stackoverflow":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#231F20" />
          <path d="M7.5 14.2V17.5H16.5V14.2" stroke="#94A3B8" strokeWidth="1.6" strokeLinecap="round" />
          <path d="M9.4 15H14.6M9.7 12.6L14.8 13.5M10.6 10.2L15.3 12.2M12.1 7.9L16.1 10.9" stroke="#F48024" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
    case "rustdocs":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1E293B" />
          <circle cx="12" cy="12" r="5.6" stroke="#F97316" strokeWidth="2" strokeDasharray="2.5 1.8" />
          <circle cx="12" cy="12" r="2.2" fill="#F8FAFC" />
        </svg>
      );
    case "explorer":
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1E293B" />
          <path d="M4.8 8.2C4.8 7.2 5.6 6.4 6.6 6.4H10.2L11.8 8H17.4C18.4 8 19.2 8.8 19.2 9.8V16.4C19.2 17.4 18.4 18.2 17.4 18.2H6.6C5.6 18.2 4.8 17.4 4.8 16.4V8.2Z" fill="#F59E0B" />
          <rect x="4.8" y="9.8" width="14.4" height="8.4" rx="1.6" fill="#FBBF24" />
        </svg>
      );
    case "browser":
    default:
      return (
        <svg {...common}>
          <rect width="24" height="24" rx="5.5" fill="#1E293B" />
          <circle cx="12" cy="12" r="6.4" stroke="#60A5FA" strokeWidth="1.6" />
          <ellipse cx="12" cy="12" rx="3" ry="6.4" stroke="#60A5FA" strokeWidth="1.4" />
          <path d="M5.8 12H18.2" stroke="#60A5FA" strokeWidth="1.4" />
        </svg>
      );
  }
}
