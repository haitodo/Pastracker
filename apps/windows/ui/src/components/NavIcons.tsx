import type { NavTab } from "../types";

interface IconProps {
  className?: string;
}

export function NavTabIcon({ tab }: { tab: NavTab }) {
  switch (tab) {
    case "timeline":
      return (
        <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.5" y="3.25" width="13" height="12" rx="2.2" />
          <path d="M2.5 7h13M6 2v2.2M12 2v2.2" />
        </svg>
      );
    case "apps":
      return (
        <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.5" y="2.5" width="5.2" height="5.2" rx="1.2" />
          <rect x="10.3" y="2.5" width="5.2" height="5.2" rx="1.2" />
          <rect x="2.5" y="10.3" width="5.2" height="5.2" rx="1.2" />
          <rect x="10.3" y="10.3" width="5.2" height="5.2" rx="1.2" />
        </svg>
      );
    case "history":
      return (
        <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="9" cy="9" r="6.75" />
          <path d="M2.6 9h12.8M9 2.25a10 10 0 0 1 0 13.5M9 2.25a10 10 0 0 0 0 13.5" />
        </svg>
      );
  }
}

export function SettingsIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="9" cy="9" r="2.25" />
      <path d="M14.7 11.1a1.2 1.2 0 0 0 .24 1.32l.04.04a1.45 1.45 0 1 1-2.05 2.05l-.04-.04a1.2 1.2 0 0 0-1.32-.24 1.2 1.2 0 0 0-.72 1.1v.12a1.45 1.45 0 0 1-2.9 0v-.06a1.2 1.2 0 0 0-.78-1.1 1.2 1.2 0 0 0-1.32.24l-.04.04a1.45 1.45 0 1 1-2.05-2.05l.04-.04a1.2 1.2 0 0 0 .24-1.32 1.2 1.2 0 0 0-1.1-.72h-.12a1.45 1.45 0 0 1 0-2.9h.06a1.2 1.2 0 0 0 1.1-.78 1.2 1.2 0 0 0-.24-1.32l-.04-.04a1.45 1.45 0 1 1 2.05-2.05l.04.04a1.2 1.2 0 0 0 1.32.24h.06a1.2 1.2 0 0 0 .72-1.1v-.12a1.45 1.45 0 0 1 2.9 0v.06a1.2 1.2 0 0 0 .72 1.1 1.2 1.2 0 0 0 1.32-.24l.04-.04a1.45 1.45 0 1 1 2.05 2.05l-.04.04a1.2 1.2 0 0 0-.24 1.32v.06a1.2 1.2 0 0 0 1.1.72h.12a1.45 1.45 0 0 1 0 2.9h-.06a1.2 1.2 0 0 0-1.1.72z" />
    </svg>
  );
}

export function PaletteIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 2.25a6.75 6.75 0 1 0 0 13.5h1.1a1.55 1.55 0 0 0 1.13-2.62 1.5 1.5 0 0 1 1.1-2.53h1.42A2 2 0 0 0 15.75 8.6 6.75 6.75 0 0 0 9 2.25z" />
      <circle cx="6.2" cy="7.2" r=".75" fill="currentColor" stroke="none" />
      <circle cx="9.2" cy="5.6" r=".75" fill="currentColor" stroke="none" />
      <circle cx="12.1" cy="7.1" r=".75" fill="currentColor" stroke="none" />
      <circle cx="5.9" cy="10.4" r=".75" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function LayoutPaneIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.25" y="3" width="13.5" height="12" rx="2.2" />
      <path d="M11.25 3v12" />
    </svg>
  );
}

export function KeyboardIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="4" width="14" height="10" rx="2" />
      <path d="M5 7.5h.01M7.75 7.5h.01M10.5 7.5h.01M13 7.5h.01M5.5 11h7" />
    </svg>
  );
}

export function GlobeIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="9" cy="9" r="6.75" />
      <path d="M2.6 9h12.8M9 2.25a10 10 0 0 1 0 13.5M9 2.25a10 10 0 0 0 0 13.5" />
    </svg>
  );
}

export function ActivityPulseIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.25 9.5h2.8l1.9-5 3.1 9 1.9-4h3.8" />
    </svg>
  );
}

export function CloudSyncIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5.2 13.5h8.1a3.2 3.2 0 0 0 .55-6.35A4.6 4.6 0 0 0 4.9 6.2a3.3 3.3 0 0 0 .3 7.3z" />
    </svg>
  );
}

export function GaugeIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.2 13a6.75 6.75 0 1 1 11.6 0" />
      <path d="M9 10.2 12.2 7" />
      <circle cx="9" cy="10.5" r="1.1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function DatabaseIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <ellipse cx="9" cy="4.5" rx="5.75" ry="2.25" />
      <path d="M3.25 4.5v9c0 1.24 2.57 2.25 5.75 2.25s5.75-1.01 5.75-2.25v-9" />
      <path d="M3.25 9c0 1.24 2.57 2.25 5.75 2.25S14.75 10.24 14.75 9" />
    </svg>
  );
}

export function ShieldCheckIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 2.25 3.5 4.5v4.3c0 3.45 2.34 5.95 5.5 6.95 3.16-1 5.5-3.5 5.5-6.95V4.5L9 2.25z" />
      <path d="M6.6 9.1 8.3 10.8 11.6 7.3" />
    </svg>
  );
}

export function SearchIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5" />
      <path d="m11.8 11.8 3.6 3.6" />
    </svg>
  );
}

export function CloseIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m4.5 4.5 9 9M13.5 4.5l-9 9" />
    </svg>
  );
}

export function CheckIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m4 9.5 3.3 3.3L14 6" />
    </svg>
  );
}

export function ExternalLinkIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.25 3.5H3.75A1.25 1.25 0 0 0 2.5 4.75v7.5A1.25 1.25 0 0 0 3.75 13.5h7.5a1.25 1.25 0 0 0 1.25-1.25v-2.5" />
      <path d="M9.5 2.5h4v4" />
      <path d="M13.5 2.5 7.75 8.25" />
    </svg>
  );
}

export function CopyIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.4" />
      <path d="M10.5 5.5V4.1A1.1 1.1 0 0 0 9.4 3H4.1A1.1 1.1 0 0 0 3 4.1v5.3a1.1 1.1 0 0 0 1.1 1.1h1.4" />
    </svg>
  );
}

export function ChevronLeftIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 3.5L5.5 8 10 12.5" />
    </svg>
  );
}

export function ChevronRightIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 3.5L10.5 8 6 12.5" />
    </svg>
  );
}

export function SunIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="9" cy="9" r="3" />
      <path d="M9 2.2v1.4M9 14.4v1.4M3.8 3.8l1 1M13.2 13.2l1 1M2.2 9h1.4M14.4 9h1.4M3.8 14.2l1-1M13.2 4.8l1-1" />
    </svg>
  );
}

export function MoonIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14.8 10.7A6 6 0 0 1 7.3 3.2a6.2 6.2 0 1 0 7.5 7.5z" />
    </svg>
  );
}

export function RefreshSyncIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14.75 7.5A6 6 0 0 0 4.4 4.85L3 6.25" />
      <path d="M3 3.25v3h3" />
      <path d="M3.25 10.5a6 6 0 0 0 10.35 2.65L15 11.75" />
      <path d="M15 14.75v-3h-3" />
    </svg>
  );
}

export function SlidersIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 5.5h7.5M13.5 5.5H15M3 12.5h2.5M8.5 12.5H15" />
      <circle cx="12" cy="5.5" r="1.5" />
      <circle cx="7" cy="12.5" r="1.5" />
    </svg>
  );
}

export function ZoomInIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="7.2" cy="7.2" r="4.6" />
      <path d="M7.2 5.2v4M5.2 7.2h4M10.7 10.7l3 3" />
    </svg>
  );
}

export function ZoomOutIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="7.2" cy="7.2" r="4.6" />
      <path d="M5.2 7.2h4M10.7 10.7l3 3" />
    </svg>
  );
}

export function WindowMinimizeIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="square" aria-hidden="true">
      <path d="M1 5.5h8" />
    </svg>
  );
}

export function WindowMaximizeIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.1" aria-hidden="true">
      <rect x="1.5" y="1.5" width="7" height="7" rx="0.8" />
    </svg>
  );
}

export function WindowRestoreIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.1" aria-hidden="true">
      <rect x="1.5" y="3" width="5.5" height="5.5" rx="0.6" />
      <path d="M3.2 3V2.1c0-.33.27-.6.6-.6h4.1c.33 0 .6.27.6.6v4.1c0 .33-.27.6-.6.6H7" />
    </svg>
  );
}

export function WindowCloseIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" aria-hidden="true">
      <path d="M1.75 1.75l6.5 6.5M8.25 1.75l-6.5 6.5" />
    </svg>
  );
}
