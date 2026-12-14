import type { CSSProperties } from "react";
import { useNativeAppIcon } from "../iconCache";
import { initialsFor } from "../types";
import { matchBrandIconId, renderBrandSvg } from "./brandIcons";

interface Props {
  entityKey?: string | null;
  displayName: string;
  entityType?: string | null;
  browserFamily?: string | null;
  brandColor?: string | null;
  size?: number;
  className?: string;
}

/**
 * Unified App / Website icon component for Windows Pastracker.
 * Resolution order:
 * 1. Websites: crisp built-in brand SVG -> clean domain badge fallback
 * 2. Windows & synced Android apps: local AppsFolder / exe PNG or cloud-synced
 *    Android PNG (via Tauri IPC + cache) -> built-in brand SVG -> clean rounded monogram fallback
 * 3. Other apps (browser groups, etc.): built-in brand SVG -> monogram fallback
 */
export function EntityIcon({
  entityKey,
  displayName,
  entityType,
  browserFamily,
  brandColor,
  size = 20,
  className = "",
}: Props) {
  const isWebsite = entityType === "website";
  const nativeUrl = useNativeAppIcon(isWebsite ? null : entityKey);
  const brandId = matchBrandIconId({
    entityKey,
    displayName,
    entityType,
    browserFamily,
  });

  const radius = Math.max(4, Math.round(size * 0.24));
  const boxStyle: CSSProperties = {
    width: size,
    height: size,
    minWidth: size,
    borderRadius: radius,
  };

  // 1. Local Windows app icon or cloud-synced Android app icon
  if (!isWebsite && nativeUrl) {
    return (
      <span className={`entity-icon entity-icon-native ${className}`} style={boxStyle} aria-hidden="true">
        <img src={nativeUrl} alt="" width={size} height={size} draggable={false} />
      </span>
    );
  }

  // 2. Built-in high-contrast brand SVG icon
  if (brandId) {
    return (
      <span className={`entity-icon entity-icon-svg ${className}`} style={boxStyle} aria-hidden="true">
        {renderBrandSvg(brandId, size)}
      </span>
    );
  }

  // 3. Fallback: clean rounded badge (website globe accent or app monogram)
  const bg = brandColor && /^#[0-9a-f]{6}$/i.test(brandColor) ? brandColor : "#475569";
  const fontSize = Math.max(7.5, Math.round(size * 0.43));
  return (
    <span
      className={`entity-icon entity-icon-fallback ${className}`}
      style={{
        ...boxStyle,
        background: `color-mix(in srgb, ${bg} 86%, #0f172a)`,
        fontSize,
      }}
      aria-hidden="true"
    >
      {initialsFor(displayName)}
    </span>
  );
}
