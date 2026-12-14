use crate::models::{Category, CategoryDef, CategoryRole};

#[derive(Debug, Clone)]
pub struct EntityPreset {
    pub display_name: &'static str,
    pub category: Category,
    pub category_id: &'static str,
    pub brand_color: &'static str,
}

/// 既定の 5 カテゴリ（仕事・開発 / 調査・学習 / コミュニケーション / エンタメ・SNS / その他）
pub fn default_categories() -> Vec<CategoryDef> {
    vec![
        CategoryDef {
            id: "work".to_string(),
            name: "仕事・開発".to_string(),
            subtitle: "コーディング・デザイン・執筆・資料作成".to_string(),
            color_hex: "#4154B3".to_string(),
            role: CategoryRole::Focus,
            sort_order: 0,
            is_system: false,
        },
        CategoryDef {
            id: "research".to_string(),
            name: "調査・学習".to_string(),
            subtitle: "技術記事・ドキュメント・AI活用・ノート".to_string(),
            color_hex: "#0D9488".to_string(),
            role: CategoryRole::Focus,
            sort_order: 1,
            is_system: false,
        },
        CategoryDef {
            id: "social".to_string(),
            name: "コミュニケーション".to_string(),
            subtitle: "チャット・メール・オンライン会議".to_string(),
            color_hex: "#7C5CFA".to_string(),
            role: CategoryRole::Communication,
            sort_order: 2,
            is_system: false,
        },
        CategoryDef {
            id: "entertainment".to_string(),
            name: "エンタメ・SNS".to_string(),
            subtitle: "動画・SNS・ニュース・息抜き".to_string(),
            color_hex: "#E85D3F".to_string(),
            role: CategoryRole::Distraction,
            sort_order: 3,
            is_system: false,
        },
        CategoryDef {
            id: "other".to_string(),
            name: "その他".to_string(),
            subtitle: "未分類のアプリ・サイト".to_string(),
            color_hex: "#64748B".to_string(),
            role: CategoryRole::Neutral,
            sort_order: 4,
            is_system: true,
        },
    ]
}

const fn preset(
    display_name: &'static str,
    category: Category,
    category_id: &'static str,
    brand_color: &'static str,
) -> EntityPreset {
    EntityPreset {
        display_name,
        category,
        category_id,
        brand_color,
    }
}

/// 正規化ドメイン（例: "github.com", "qiita.com"）から組み込みプリセットを検索する。
pub fn domain_preset(domain: &str) -> Option<EntityPreset> {
    let d = domain.to_ascii_lowercase();
    let base = d.strip_prefix("www.").unwrap_or(&d);

    let p = match base {
        // 仕事・開発 (work)
        "github.com" => preset("GitHub", Category::Productivity, "work", "#24292F"),
        "gitlab.com" => preset("GitLab", Category::Productivity, "work", "#FC6D26"),
        "bitbucket.org" => preset("Bitbucket", Category::Productivity, "work", "#0052CC"),
        "figma.com" => preset("Figma", Category::Productivity, "work", "#A259FF"),
        "linear.app" => preset("Linear", Category::Productivity, "work", "#5E6AD2"),
        "docs.google.com" | "drive.google.com" => {
            preset("Google ドキュメント", Category::Productivity, "work", "#4285F4")
        }
        "calendar.google.com" => {
            preset("Google カレンダー", Category::Productivity, "work", "#1A73E8")
        }
        "backlog.jp" | "backlog.com" => preset("Backlog", Category::Productivity, "work", "#42CE9F"),
        "freee.co.jp" | "secure.freee.co.jp" => {
            preset("freee", Category::Productivity, "work", "#2864F0")
        }
        "moneyforward.com" | "accounting.moneyforward.com" => {
            preset("マネーフォワード", Category::Productivity, "work", "#0075C2")
        }
        "miro.com" => preset("Miro", Category::Productivity, "work", "#050038"),
        "vercel.com" => preset("Vercel", Category::Productivity, "work", "#111827"),
        "dash.cloudflare.com" => preset("Cloudflare", Category::Productivity, "work", "#F38020"),

        // 調査・学習 (research)
        "notion.so" | "notion.site" => preset("Notion", Category::Productivity, "research", "#1F2937"),
        "claude.ai" => preset("Claude", Category::Productivity, "research", "#D97757"),
        "chatgpt.com" | "chat.openai.com" => {
            preset("ChatGPT", Category::Productivity, "research", "#10A37F")
        }
        "gemini.google.com" => preset("Gemini", Category::Productivity, "research", "#4285F4"),
        "qiita.com" => preset("Qiita", Category::Productivity, "research", "#55C500"),
        "zenn.dev" => preset("Zenn", Category::Productivity, "research", "#3EA8FF"),
        "note.com" => preset("note", Category::Productivity, "research", "#41C9B4"),
        "docs.rs" | "developer.mozilla.org" | "learn.microsoft.com" | "developer.android.com"
        | "developers.cloudflare.com" | "stackoverflow.com" => {
            preset("開発ドキュメント", Category::Productivity, "research", "#2563EB")
        }

        // コミュニケーション (social)
        "mail.google.com" => preset("Gmail", Category::Social, "social", "#EA4335"),
        "outlook.live.com" | "outlook.office.com" => {
            preset("Outlook", Category::Social, "social", "#0078D4")
        }
        "slack.com" | "app.slack.com" => preset("Slack", Category::Social, "social", "#611F69"),
        "chatwork.com" | "kcw.kddi.ne.jp" => {
            preset("Chatwork", Category::Social, "social", "#E53935")
        }
        "discord.com" => preset("Discord", Category::Social, "social", "#5865F2"),
        "teams.microsoft.com" => preset("Microsoft Teams", Category::Social, "social", "#6264A7"),
        "zoom.us" => preset("Zoom", Category::Social, "social", "#2D8CFF"),
        "meet.google.com" => preset("Google Meet", Category::Social, "social", "#00897B"),
        "instagram.com" => preset("Instagram", Category::Social, "social", "#E1306C"),
        "misskey.io" => preset("Misskey", Category::Social, "social", "#86B300"),
        "bsky.app" => preset("Bluesky", Category::Social, "social", "#1185FE"),

        // エンタメ・SNS (entertainment)
        "x.com" | "twitter.com" => preset("X", Category::Entertainment, "entertainment", "#111827"),
        "youtube.com" | "m.youtube.com" => {
            preset("YouTube", Category::Entertainment, "entertainment", "#FF0033")
        }
        "nicovideo.jp" | "live.nicovideo.jp" => {
            preset("ニコニコ動画", Category::Entertainment, "entertainment", "#252525")
        }
        "pixiv.net" => preset("pixiv", Category::Entertainment, "entertainment", "#0096FA"),
        "abema.tv" => preset("ABEMA", Category::Entertainment, "entertainment", "#111827"),
        "tver.jp" => preset("TVer", Category::Entertainment, "entertainment", "#00B4ED"),
        "video.unext.jp" => preset("U-NEXT", Category::Entertainment, "entertainment", "#1F2937"),
        "primevideo.com" => {
            preset("Prime Video", Category::Entertainment, "entertainment", "#00A8E1")
        }
        "netflix.com" => preset("Netflix", Category::Entertainment, "entertainment", "#E50914"),
        "twitch.tv" => preset("Twitch", Category::Entertainment, "entertainment", "#9146FF"),
        "reddit.com" => preset("Reddit", Category::Entertainment, "entertainment", "#FF4500"),
        "open.spotify.com" => {
            preset("Spotify", Category::Entertainment, "entertainment", "#1DB954")
        }
        "yahoo.co.jp" | "news.yahoo.co.jp" => {
            preset("Yahoo! JAPAN", Category::Entertainment, "entertainment", "#FF0033")
        }
        "nikkei.com" => preset("日本経済新聞", Category::Entertainment, "entertainment", "#003E7E"),
        "nhk.or.jp" | "www3.nhk.or.jp" => {
            preset("NHK NEWS", Category::Entertainment, "entertainment", "#0052A5")
        }
        "b.hatena.ne.jp" | "hatenablog.com" => {
            preset("はてな", Category::Entertainment, "entertainment", "#00A4DE")
        }
        "amazon.co.jp" => {
            preset("Amazon.co.jp", Category::Entertainment, "entertainment", "#FF9900")
        }
        "rakuten.co.jp" | "item.rakuten.co.jp" => {
            preset("楽天市場", Category::Entertainment, "entertainment", "#BF0000")
        }
        "mercari.com" | "jp.mercari.com" => {
            preset("メルカリ", Category::Entertainment, "entertainment", "#FF0211")
        }
        "tabelog.com" => preset("食べログ", Category::Entertainment, "entertainment", "#FF9600"),
        "syosetu.com" => {
            preset("小説家になろう", Category::Entertainment, "entertainment", "#3B82F6")
        }
        "kakuyomu.jp" => preset("カクヨム", Category::Entertainment, "entertainment", "#1B95E0"),
        _ => {
            if base.ends_with(".slack.com") {
                return Some(preset("Slack", Category::Social, "social", "#611F69"));
            }
            if base.ends_with(".cybozu.com") {
                return Some(preset("kintone", Category::Productivity, "work", "#F7B500"));
            }
            if base.ends_with(".backlog.jp") || base.ends_with(".backlog.com") {
                return Some(preset("Backlog", Category::Productivity, "work", "#42CE9F"));
            }
            return None;
        }
    };
    Some(p)
}

// Match the complete filename so e.g. barcode.exe never becomes Code.
fn exe_file_name(key: &str) -> &str {
    key.strip_prefix("windows:exe:").unwrap_or(key)
        .rsplit(['/', '\\']).next().unwrap_or_default()
}

/// Windows / Android の app_key から組み込みプリセットを検索する。
pub fn app_preset(app_key: &str) -> Option<EntityPreset> {
    let k = app_key.to_ascii_lowercase();
    let exe = exe_file_name(&k);
    if exe == "mstsc.exe" {
        return Some(preset("リモート デスクトップ接続", Category::Other, "other", "#0078D4"));
    }
    if exe == "explorer.exe" {
        return Some(preset("エクスプローラー", Category::Other, "other", "#E4AC36"));
    }
    if exe == "code.exe" || k.contains("visual studio code") {
        return Some(preset("Visual Studio Code", Category::Productivity, "work", "#007ACC"));
    }
    if exe == "cursor.exe" {
        return Some(preset("Cursor", Category::Productivity, "work", "#111827"));
    }
    if k.contains("windowsterminal") || exe == "wt.exe" || exe == "powershell.exe" {
        return Some(preset("Windows Terminal", Category::Productivity, "work", "#334155"));
    }
    if exe == "figma.exe" {
        return Some(preset("Figma", Category::Productivity, "work", "#A259FF"));
    }
    if exe == "obsidian.exe" || k.contains("md.obsidian") {
        return Some(preset("Obsidian", Category::Productivity, "research", "#7C3AED"));
    }
    if exe == "notion.exe" || k.contains("notion.id") {
        return Some(preset("Notion", Category::Productivity, "research", "#1F2937"));
    }
    if exe == "excel.exe" {
        return Some(preset("Microsoft Excel", Category::Productivity, "work", "#217346"));
    }
    if exe == "winword.exe" {
        return Some(preset("Microsoft Word", Category::Productivity, "work", "#2B579A"));
    }
    if exe == "powerpnt.exe" {
        return Some(preset("Microsoft PowerPoint", Category::Productivity, "work", "#D24726"));
    }
    if k == "android:com.google.android.apps.docs" {
        return Some(preset("Google ドキュメント", Category::Productivity, "work", "#4285F4"));
    }
    if k == "android:com.google.android.calendar" {
        return Some(preset("Google カレンダー", Category::Productivity, "work", "#1A73E8"));
    }
    if exe == "slack.exe" || k == "android:com.slack" {
        return Some(preset("Slack", Category::Social, "social", "#611F69"));
    }
    if exe == "chatwork.exe" || k == "android:jp.co.ecstudio.chatworkandroid" {
        return Some(preset("Chatwork", Category::Social, "social", "#E53935"));
    }
    if exe == "ms-teams.exe" || exe == "teams.exe" || k == "android:com.microsoft.teams"
    {
        return Some(preset("Microsoft Teams", Category::Social, "social", "#6264A7"));
    }
    if exe == "zoom.exe" || k == "android:us.zoom.videomeetings" {
        return Some(preset("Zoom", Category::Social, "social", "#2D8CFF"));
    }
    if exe == "discord.exe" || k == "android:com.discord" {
        return Some(preset("Discord", Category::Social, "social", "#5865F2"));
    }
    if exe == "outlook.exe" || k == "android:com.google.android.gm" {
        return Some(preset("メール", Category::Social, "social", "#0078D4"));
    }
    if k == "android:jp.naver.line.android" || exe == "line.exe" {
        return Some(preset("LINE", Category::Social, "social", "#06C755"));
    }
    if k == "android:com.instagram.android" {
        return Some(preset("Instagram", Category::Social, "social", "#E1306C"));
    }
    if k == "android:com.google.android.youtube" {
        return Some(preset("YouTube", Category::Entertainment, "entertainment", "#FF0033"));
    }
    if k == "android:com.twitter.android" {
        return Some(preset("X", Category::Entertainment, "entertainment", "#111827"));
    }
    if k == "android:jp.nicovideo.android" {
        return Some(preset("ニコニコ動画", Category::Entertainment, "entertainment", "#252525"));
    }
    if k == "android:jp.pxv.android" {
        return Some(preset("pixiv", Category::Entertainment, "entertainment", "#0096FA"));
    }
    if k == "android:tv.abema" {
        return Some(preset("ABEMA", Category::Entertainment, "entertainment", "#111827"));
    }
    if k == "android:jp.hamitv.hamiand1" {
        return Some(preset("TVer", Category::Entertainment, "entertainment", "#00B4ED"));
    }
    if k == "android:jp.co.yahoo.android.yjtop" {
        return Some(preset("Yahoo! JAPAN", Category::Entertainment, "entertainment", "#FF0033"));
    }
    if k == "android:com.amazon.mshop.android.shopping" {
        return Some(preset("Amazon ショッピング", Category::Entertainment, "entertainment", "#FF9900"));
    }
    if k == "android:jp.co.rakuten.android" {
        return Some(preset("楽天市場", Category::Entertainment, "entertainment", "#BF0000"));
    }
    if k == "android:com.kouzoh.mercari" {
        return Some(preset("メルカリ", Category::Entertainment, "entertainment", "#FF0211"));
    }
    if exe == "spotify.exe" || k == "android:com.spotify.music" {
        return Some(preset("Spotify", Category::Entertainment, "entertainment", "#1DB954"));
    }
    if k == "android:jp.ne.paypay.android.app" {
        return Some(preset("PayPay", Category::Other, "other", "#FF0033"));
    }
    if exe == "msedge.exe" || k == "android:com.microsoft.emmx" {
        return Some(preset("Microsoft Edge", Category::Other, "other", "#0078D7"));
    }
    if exe == "chrome.exe" || k == "android:com.android.chrome" {
        return Some(preset("Google Chrome", Category::Other, "other", "#4285F4"));
    }
    if exe == "firefox.exe" || k == "android:org.mozilla.firefox" {
        return Some(preset("Firefox", Category::Other, "other", "#FF7139"));
    }
    if exe == "brave.exe" || k == "android:com.brave.browser" {
        return Some(preset("Brave", Category::Other, "other", "#FB542B"));
    }
    if exe == "vivaldi.exe" || k == "android:com.vivaldi.browser" {
        return Some(preset("Vivaldi", Category::Other, "other", "#EF3939"));
    }
    if exe == "opera.exe" || k == "android:com.opera.browser" {
        return Some(preset("Opera", Category::Other, "other", "#FF1B2D"));
    }
    if exe == "arc.exe" {
        return Some(preset("Arc", Category::Other, "other", "#4F46E5"));
    }
    if exe == "zen.exe" {
        return Some(preset("Zen Browser", Category::Other, "other", "#334155"));
    }
    None
}

/// ブランドカラー未設定時の決定論的アクセントカラー。
pub fn deterministic_brand_color(key: &str) -> String {
    const PALETTE: &[&str] = &[
        "#2563EB", "#4F46E5", "#0EA5E9", "#0D9488", "#059669", "#D97706", "#E11D48", "#7C3AED",
    ];
    let mut hash: u32 = 2166136261;
    for b in key.as_bytes() {
        hash ^= *b as u32;
        hash = hash.wrapping_mul(16777619);
    }
    PALETTE[(hash as usize) % PALETTE.len()].to_string()
}

pub fn detect_browser_family(app_key: &str) -> Option<&'static str> {
    let k = app_key.to_ascii_lowercase();
    let exe = exe_file_name(&k);
    if let Some(fam) = k.strip_prefix("browser:") {
        return match fam {
            "edge" => Some("edge"),
            "chrome" => Some("chrome"),
            "firefox" => Some("firefox"),
            "brave" => Some("brave"),
            "vivaldi" => Some("vivaldi"),
            "opera" => Some("opera"),
            "arc" => Some("arc"),
            "zen" => Some("zen"),
            _ => None,
        };
    }
    if exe == "msedge.exe" || k == "android:com.microsoft.emmx" {
        Some("edge")
    } else if exe == "chrome.exe" || k == "android:com.android.chrome" {
        Some("chrome")
    } else if exe == "brave.exe" || k == "android:com.brave.browser" {
        Some("brave")
    } else if exe == "firefox.exe" || k == "android:org.mozilla.firefox" {
        Some("firefox")
    } else if exe == "vivaldi.exe" || k == "android:com.vivaldi.browser" {
        Some("vivaldi")
    } else if exe == "opera.exe" || k == "android:com.opera.browser" {
        Some("opera")
    } else if exe == "arc.exe" {
        Some("arc")
    } else if exe == "zen.exe" {
        Some("zen")
    } else {
        None
    }
}

/// ブラウザファミリ識別子から既定表示名・ブランドカラーを解決する。
pub fn browser_family_preset(family: &str) -> EntityPreset {
    match family.to_ascii_lowercase().as_str() {
        "edge" => preset("Microsoft Edge", Category::Other, "other", "#0078D7"),
        "chrome" => preset("Google Chrome", Category::Other, "other", "#4285F4"),
        "firefox" => preset("Firefox", Category::Other, "other", "#FF7139"),
        "brave" => preset("Brave", Category::Other, "other", "#FB542B"),
        "vivaldi" => preset("Vivaldi", Category::Other, "other", "#EF3939"),
        "opera" => preset("Opera", Category::Other, "other", "#FF1B2D"),
        "arc" => preset("Arc", Category::Other, "other", "#4F46E5"),
        "zen" => preset("Zen Browser", Category::Other, "other", "#334155"),
        _ => preset("ブラウザ", Category::Other, "other", "#4154B3"),
    }
}

pub fn synthetic_browser_key(family: &str) -> String {
    format!("browser:{}", family.to_ascii_lowercase())
}
