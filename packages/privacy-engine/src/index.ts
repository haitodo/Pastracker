import defaultRulesJson from "../../../contracts/privacy-rules-default.json" with { type: "json" };
import historyRules from "../../../contracts/web-history-rules.json" with { type: "json" };

export * from "./crypto";

interface HistorySiteRule {
  id: string;
  hosts: string[];
  canonical_host?: string;
  path_kind?: string;
  path_exact?: string;
  path_prefix?: string;
  ignore?: string[];
  ignore_prefixes?: string[];
  ignore_pairs?: string[];
  priority_params?: string[];
  sort_query?: boolean;
}

interface SitePaginationRule {
  hosts: string[];
  path_exact?: string;
  path_prefix?: string;
  params: string[];
}

interface WebHistoryRuleset {
  schema_version: number;
  host_aliases: Record<string, string>;
  rules: HistorySiteRule[];
  pagination: {
    default_params: string[];
    site_params: SitePaginationRule[];
  };
}

const WEB_HISTORY_RULES = historyRules as WebHistoryRuleset;

function stripAmazonLangPrefix(path: string): string {
  if (path.startsWith("/-/")) {
    const rest = path.slice(3);
    const slash = rest.indexOf("/");
    if (slash >= 2 && slash <= 7) {
      const lang = rest.slice(0, slash);
      if (/^[A-Za-z_-]+$/.test(lang)) {
        return path.slice(3 + slash);
      }
    }
  }
  return path;
}

function amazonProductId(rawPath: string): string | null {
  const path = stripAmazonLangPrefix(rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath);
  let tail: string | null = null;
  if (path.startsWith("/dp/")) {
    tail = path.slice(4);
  } else if (path.startsWith("/gp/product/")) {
    tail = path.slice(12);
  } else if (path.startsWith("/gp/aw/d/")) {
    tail = path.slice(9);
  } else {
    const idx = path.indexOf("/dp/");
    if (idx > 1) {
      const slug = path.slice(0, idx);
      if (slug.startsWith("/") && !slug.slice(1).includes("/")) {
        tail = path.slice(idx + 4);
      }
    }
  }
  if (!tail) return null;
  const refIdx = tail.indexOf("/ref=");
  let id = tail;
  if (refIdx >= 0) {
    const refPart = tail.slice(refIdx + 5);
    id = refPart.includes("/") ? "" : tail.slice(0, refIdx);
  }
  return /^[A-Z0-9]{10}$/.test(id) ? id : null;
}

function youtubeShortId(path: string): string | null {
  if (!path.startsWith("/")) return null;
  let trimmed = path.slice(1);
  if (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  return /^[A-Za-z0-9_-]{11}$/.test(trimmed) ? trimmed : null;
}

function xStatusPath(path: string): string | null {
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  if (!trimmed.startsWith("/")) return null;
  const segs = trimmed.slice(1).split("/");
  if (
    segs.length === 3 &&
    segs[0]!.length > 0 &&
    segs[1] === "status" &&
    /^[0-9]{1,24}$/.test(segs[2]!)
  ) {
    return trimmed;
  }
  if (
    segs.length === 4 &&
    segs[0] === "i" &&
    segs[1] === "web" &&
    segs[2] === "status" &&
    /^[0-9]{1,24}$/.test(segs[3]!)
  ) {
    return trimmed;
  }
  return null;
}

function pairKeyLower(pair: string): string {
  const eq = pair.indexOf("=");
  return (eq >= 0 ? pair.slice(0, eq) : pair).toLowerCase();
}

// Keep the original encoding and order of every unknown parameter. Re-encoding
// the query with URLSearchParams can change an opaque value or a repeated key.
function canonicalizeWebLocation(
  host: string,
  portSuffix: string,
  path: string,
  pairs: string[],
): { host: string; location: string } {
  let matchedRule: HistorySiteRule | null = null;
  let finalPath = path;
  let injectedPair: string | null = null;

  for (const rule of WEB_HISTORY_RULES.rules) {
    if (!rule.hosts.includes(host)) continue;
    if (rule.path_kind) {
      if (rule.path_kind === "amazon_product") {
        const asin = amazonProductId(path);
        if (!asin) continue;
        matchedRule = rule;
        finalPath = `/dp/${asin}`;
        break;
      }
      if (rule.path_kind === "youtube_short") {
        const vid = youtubeShortId(path);
        if (!vid) continue;
        matchedRule = rule;
        finalPath = "/watch";
        injectedPair = `v=${vid}`;
        break;
      }
      if (rule.path_kind === "x_status") {
        const clean = xStatusPath(path);
        if (!clean) continue;
        matchedRule = rule;
        finalPath = clean;
        break;
      }
      continue;
    }
    if (rule.path_exact !== undefined && path !== rule.path_exact) continue;
    if (rule.path_prefix !== undefined && !path.startsWith(rule.path_prefix)) continue;
    matchedRule = rule;
    break;
  }

  const aliasedHost = !portSuffix ? WEB_HISTORY_RULES.host_aliases[host] : undefined;
  const finalHost = matchedRule?.canonical_host ?? aliasedHost ?? host;
  let outPairs = pairs;

  if (matchedRule) {
    const ignoreSet = (matchedRule.ignore ?? []).map((k) => k.toLowerCase());
    const ignorePrefixes = (matchedRule.ignore_prefixes ?? []).map((p) => p.toLowerCase());
    const ignorePairs = (matchedRule.ignore_pairs ?? []).map((p) => p.toLowerCase());
    const filtered: string[] = [];

    if (injectedPair) {
      const injKey = pairKeyLower(injectedPair);
      if (!pairs.some((p) => pairKeyLower(p) === injKey)) {
        filtered.push(injectedPair);
      }
    }
    for (const part of pairs) {
      const keyLower = pairKeyLower(part);
      if (
        ignorePairs.includes(part.toLowerCase()) ||
        ignoreSet.includes(keyLower) ||
        ignorePrefixes.some((pref) => keyLower.startsWith(pref))
      ) {
        continue;
      }
      filtered.push(part);
    }
    if (matchedRule.sort_query && filtered.length > 1) {
      const prio = (matchedRule.priority_params ?? []).map((k) => k.toLowerCase());
      filtered.sort((a, b) => {
        const ka = pairKeyLower(a);
        const kb = pairKeyLower(b);
        const pa = prio.indexOf(ka);
        const pb = prio.indexOf(kb);
        const ra = pa >= 0 ? pa : Number.MAX_SAFE_INTEGER;
        const rb = pb >= 0 ? pb : Number.MAX_SAFE_INTEGER;
        if (ra !== rb) return ra - rb;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
    }
    outPairs = filtered;
  }

  const location = outPairs.length ? `${finalPath}?${outPairs.join("&")}` : finalPath;
  return { host: finalHost, location };
}

export function hasPaginationQueryChange(prevUrl: string, nextUrl: string): boolean {
  let prev: URL;
  let next: URL;
  try {
    prev = new URL(prevUrl);
    next = new URL(nextUrl);
  } catch {
    return false;
  }
  const host = next.hostname.toLowerCase();
  const path = next.pathname || "/";
  if (/\/page\/\d{1,9}\/?$/.test(path) && prev.pathname !== next.pathname) {
    return true;
  }
  const defaultParams = WEB_HISTORY_RULES.pagination.default_params.map((p) => p.toLowerCase());
  const siteParams = WEB_HISTORY_RULES.pagination.site_params
    .filter(
      (r) =>
        r.hosts.includes(host) &&
        (r.path_exact === undefined || path === r.path_exact) &&
        (r.path_prefix === undefined || path.startsWith(r.path_prefix)),
    )
    .flatMap((r) => r.params.map((p) => p.toLowerCase()));
  const allowed = new Set([...defaultParams, ...siteParams]);

  let changed = false;
  next.searchParams.forEach((v, k) => {
    const kl = k.toLowerCase();
    if (allowed.has(kl) && /^\d{1,9}$/.test(v) && prev.searchParams.get(k) !== v) {
      changed = true;
    }
  });
  return changed;
}

export interface PrivacyDefaults {
  omit_browser_os_window_title: boolean;
  strip_all_fragments: boolean;
  max_title_length: number;
  max_url_length: number;
}

export interface ExcludedDomainRule {
  match: "exact" | "exact_or_subdomain";
  domain: string;
}

export interface ExcludedAppRule {
  os: "windows" | "android" | "any";
  match: "exact" | "exe_basename" | "prefix";
  app_pattern: string;
}

export interface PrivacyRuleset {
  schema_version: 2;
  defaults: PrivacyDefaults;
  excluded_domains: ExcludedDomainRule[];
  excluded_apps: ExcludedAppRule[];
  tracking_params: {
    exact: string[];
    prefixes: string[];
  };
  sensitive_params: {
    strip_entire_query_on_keys: string[];
    redact_keys_exact: string[];
    redact_keys_suffixes: string[];
  };
  sensitive_path_prefixes: string[];
  entropy_guard: {
    hex_token_min_length: number;
    random_token_min_length: number;
    random_token_min_char_classes: number;
    random_token_min_shannon_entropy: number;
    allow_standard_uuid: boolean;
  };
}

export interface SanitizedWebResult {
  dropped: boolean;
  url: string | null;
  domain: string | null;
  title: string | null;
  actions: string[];
}

export interface SanitizedAppResult {
  dropped: boolean;
  window_title: string | null;
  actions: string[];
}

export const DEFAULT_PRIVACY_RULES: PrivacyRuleset = defaultRulesJson as PrivacyRuleset;

export class PrivacyEngine {
  readonly rules: PrivacyRuleset;

  constructor(rules: PrivacyRuleset = DEFAULT_PRIVACY_RULES) {
    this.rules = rules;
  }

  isDomainExcluded(domain: string): boolean {
    const host = domain.trim().replace(/\.+$/, "").toLowerCase();
    for (const rule of this.rules.excluded_domains ?? []) {
      const pat = rule.domain.trim().replace(/\.+$/, "").toLowerCase();
      const matched =
        rule.match === "exact" ? host === pat : host === pat || host.endsWith(`.${pat}`);
      if (matched) return true;
    }
    return false;
  }

  isAppExcluded(os: string, appKey: string): boolean {
    const osL = os.toLowerCase();
    const keyL = appKey.toLowerCase();
    const basename = extractExeBasename(keyL);

    for (const rule of this.rules.excluded_apps ?? []) {
      const ruleOs = rule.os.toLowerCase();
      if (ruleOs !== "any" && ruleOs !== osL) continue;
      const pat = rule.app_pattern.toLowerCase();
      if (rule.match === "exact" && keyL === pat) return true;
      if (rule.match === "prefix" && keyL.startsWith(pat)) return true;
      if (rule.match === "exe_basename" && basename === pat) return true;
    }
    return false;
  }

  sanitizeWeb(rawUrl: string, rawTitle: string | null = null): SanitizedWebResult {
    const actions: string[] = [];
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      actions.push("drop:invalid_url");
      return { dropped: true, url: null, domain: null, title: null, actions };
    }

    const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
    if (scheme !== "http" && scheme !== "https") {
      actions.push(`drop:scheme:${scheme}`);
      return { dropped: true, url: null, domain: null, title: null, actions };
    }

    const host = parsed.hostname.replace(/\.+$/, "").toLowerCase();
    if (!host) {
      actions.push("drop:missing_host");
      return { dropped: true, url: null, domain: null, title: null, actions };
    }

    if (this.isDomainExcluded(host)) {
      actions.push(`drop:excluded_domain:${host}`);
      return { dropped: true, url: null, domain: null, title: null, actions };
    }

    if (parsed.username || parsed.password) {
      actions.push("strip:userinfo");
    }
    if (this.rules.defaults.strip_all_fragments && parsed.hash) {
      actions.push("strip:fragment");
    }

    // Sensitive path prefix & high-entropy secret segment scrubbing
    const rawPath = parsed.pathname || "/";
    let dropAllQuery = false;
    const matchedPrefix = this.matchSensitivePathPrefix(rawPath);
    let finalPath: string;
    if (matchedPrefix !== null) {
      dropAllQuery = true;
      actions.push(`redact:sensitive_path:${matchedPrefix}`);
      finalPath = `${matchedPrefix}/[REDACTED]`;
    } else {
      const segs = rawPath.split("/").map((seg) => {
        if (!seg) return "";
        const decoded = safeDecodeURIComponent(seg);
        if (this.isSecretValue(decoded)) {
          actions.push("redact:path_secret");
          return "[REDACTED]";
        }
        return seg;
      });
      finalPath = segs.join("/") || "/";
    }

    // Tracking & sensitive query parameter filtering
    const keptPairs: string[] = [];
    const rawQuery = parsed.search.startsWith("?") ? parsed.search.slice(1) : "";
    if (!dropAllQuery && rawQuery) {
      const pairs = rawQuery
        .split("&")
        .filter((p) => p.length > 0)
        .map((part): [string, string | null] => {
          const eq = part.indexOf("=");
          return eq >= 0 ? [part.slice(0, eq), part.slice(eq + 1)] : [part, null];
        });

      const stripAll = pairs.some(([rk]) => {
        const dk = decodeQueryComponent(rk).toLowerCase();
        return this.rules.sensitive_params.strip_entire_query_on_keys.some(
          (k) => k.toLowerCase() === dk,
        );
      });

      if (stripAll) {
        actions.push("strip:presigned_query");
      } else {
        for (const [rk, rv] of pairs) {
          const dk = decodeQueryComponent(rk).toLowerCase();
          if (this.isTrackingParam(dk)) {
            actions.push(`strip:tracking:${dk}`);
            continue;
          }
          if (this.isSensitiveParam(dk)) {
            actions.push(`strip:sensitive_key:${dk}`);
            continue;
          }
          if (rv !== null) {
            const dv = decodeQueryComponent(rv);
            if (this.isSecretValue(dv)) {
              actions.push(`strip:secret_value:${dk}`);
              continue;
            }
            keptPairs.push(`${rk}=${rv}`);
          } else {
            keptPairs.push(rk);
          }
        }
      }
    }

    const portSuffix = parsed.port ? `:${parsed.port}` : "";
    const canon = canonicalizeWebLocation(host, portSuffix, finalPath, keptPairs);
    let outUrl = `${scheme}://${canon.host}${portSuffix}${canon.location}`;
    if (!this.rules.defaults.strip_all_fragments && parsed.hash) {
      outUrl += parsed.hash;
    }
    outUrl = truncateChars(outUrl, this.rules.defaults.max_url_length);

    const sanitizedTitle =
      rawTitle !== null ? this.sanitizeTitle(rawTitle, actions) || null : null;

    return {
      dropped: false,
      url: outUrl,
      domain: canon.host,
      title: sanitizedTitle,
      actions,
    };
  }

  sanitizeApp(
    os: string,
    appKey: string,
    rawTitle: string | null = null,
    isBrowser = false,
  ): SanitizedAppResult {
    const actions: string[] = [];
    if (this.isAppExcluded(os, appKey)) {
      actions.push(`drop:excluded_app:${appKey}`);
      return { dropped: true, window_title: null, actions };
    }
    if (isBrowser && this.rules.defaults.omit_browser_os_window_title) {
      actions.push("omit:browser_os_title");
      return { dropped: false, window_title: null, actions };
    }
    if (rawTitle !== null) {
      const lower = rawTitle.toLowerCase();
      if (
        lower.includes("inprivate") ||
        lower.includes("incognito") ||
        lower.includes("private browsing") ||
        rawTitle.includes("シークレット")
      ) {
        actions.push("omit:private_browsing_title");
        return { dropped: false, window_title: null, actions };
      }
      const clean = this.sanitizeTitle(rawTitle, actions);
      return { dropped: false, window_title: clean || null, actions };
    }
    return { dropped: false, window_title: null, actions };
  }

  private matchSensitivePathPrefix(path: string): string | null {
    const lower = path.toLowerCase();
    for (const prefix of this.rules.sensitive_path_prefixes) {
      const clean = prefix.replace(/\/+$/, "");
      const p = clean.toLowerCase();
      if (lower === p || lower.startsWith(`${p}/`)) {
        return clean;
      }
    }
    return null;
  }

  private isTrackingParam(keyLower: string): boolean {
    if (this.rules.tracking_params.exact.some((k) => k.toLowerCase() === keyLower)) return true;
    return this.rules.tracking_params.prefixes.some((p) => keyLower.startsWith(p.toLowerCase()));
  }

  private isSensitiveParam(keyLower: string): boolean {
    if (this.rules.sensitive_params.redact_keys_exact.some((k) => k.toLowerCase() === keyLower)) {
      return true;
    }
    return this.rules.sensitive_params.redact_keys_suffixes.some((s) =>
      keyLower.endsWith(s.toLowerCase()),
    );
  }

  private isSecretValue(val: string): boolean {
    const v = val.trim();
    if (!v) return false;
    if (isKnownTokenString(v)) return true;
    if (looksLikeEmail(v)) return true;
    if (this.rules.entropy_guard.allow_standard_uuid && isStandardUuid(v)) return false;
    if (/[\s]|[^\x00-\x7F]/.test(v)) return false;
    if (v.includes("-") && /^[a-z0-9-]+$/.test(v)) return false;

    if (v.length >= this.rules.entropy_guard.hex_token_min_length && /^[0-9a-fA-F]+$/.test(v)) {
      return true;
    }
    if (v.length >= this.rules.entropy_guard.random_token_min_length) {
      const classes = countAsciiCharClasses(v);
      if (
        classes >= this.rules.entropy_guard.random_token_min_char_classes &&
        shannonEntropy(v) >= this.rules.entropy_guard.random_token_min_shannon_entropy
      ) {
        return true;
      }
    }
    return false;
  }

  private sanitizeTitle(raw: string, actions: string[]): string {
    const normalized = raw.replace(/[\x00-\x1F\x7F\s]+/g, " ").trim();
    if (!normalized) return "";
    const words = normalized.split(" ").map((w) => maskTokenInTitleWord(w, actions));
    return truncateChars(words.join(" "), this.rules.defaults.max_title_length);
  }
}

function maskTokenInTitleWord(word: string, actions: string[]): string {
  const leadRe = /^[(\[{<"']+/;
  const trailRe = /[)\]}>"',;.]+$/;
  const leadMatch = word.match(leadRe);
  const prefix = leadMatch ? leadMatch[0] : "";
  const rest = word.slice(prefix.length);
  const trailMatch = rest.match(trailRe);
  const suffix = trailMatch ? trailMatch[0] : "";
  const core = rest.slice(0, rest.length - suffix.length);
  if (!core) return word;
  if (looksLikeEmail(core)) {
    actions.push("mask:title_email");
    return `${prefix}[EMAIL]${suffix}`;
  }
  if (isKnownTokenString(core)) {
    actions.push("mask:title_token");
    return `${prefix}[REDACTED]${suffix}`;
  }
  return word;
}

function extractExeBasename(keyLower: string): string {
  const trimmed = keyLower.replace(/[/\\]+$/, "");
  const parts = trimmed.split(/[/\\:]/);
  return parts[parts.length - 1] ?? trimmed;
}

function safeDecodeURIComponent(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function decodeQueryComponent(s: string): string {
  return safeDecodeURIComponent(s.replace(/\+/g, " "));
}

const KNOWN_TOKEN_PREFIXES = [
  "ghp_",
  "github_pat_",
  "sk-",
  "sk-ant-",
  "sk_live_",
  "rk_live_",
  "xoxb-",
  "xoxp-",
  "xoxa-",
  "xoxr-",
  "xoxs-",
  "AIza",
  "AKIA",
  "ASIA",
  "ya29.",
  "glpat-",
  "SG.",
  "pst_ing_",
  "pst_app_",
  "pst_e2ee_",
];

function isKnownTokenString(s: string): boolean {
  if (KNOWN_TOKEN_PREFIXES.some((p) => s.startsWith(p) && s.length >= p.length + 8)) {
    return true;
  }
  if (s.startsWith("eyJ")) {
    const parts = s.split(".");
    if (parts.length === 3 && parts.every((p) => p.length >= 6 && /^[A-Za-z0-9_-]+$/.test(p))) {
      return true;
    }
  }
  return false;
}

function looksLikeEmail(s: string): boolean {
  if (s.length < 5 || s.length > 254 || s.includes(" ")) return false;
  const at = s.indexOf("@");
  if (at <= 0 || at !== s.lastIndexOf("@")) return false;
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  if (domain.length < 3) return false;
  const dot = domain.lastIndexOf(".");
  if (dot <= 0) return false;
  const tld = domain.slice(dot + 1);
  return (
    tld.length >= 2 &&
    /^[A-Za-z]+$/.test(tld) &&
    /^[A-Za-z0-9._%+-]+$/.test(local) &&
    /^[A-Za-z0-9.-]+$/.test(domain)
  );
}

function isStandardUuid(s: string): boolean {
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s);
}

function countAsciiCharClasses(s: string): number {
  let upper = 0;
  let lower = 0;
  let digit = 0;
  let sym = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 65 && c <= 90) upper = 1;
    else if (c >= 97 && c <= 122) lower = 1;
    else if (c >= 48 && c <= 57) digit = 1;
    else sym = 1;
  }
  return upper + lower + digit + sym;
}

function shannonEntropy(s: string): number {
  if (!s.length) return 0;
  const counts = new Map<number, number>();
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function truncateChars(s: string, maxChars: number): string {
  const arr = Array.from(s);
  return arr.length <= maxChars ? s : arr.slice(0, maxChars).join("");
}
