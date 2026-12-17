# 個人用ライフログシステム 基本設計書

**基本設計書 v0.4（省リソース Rust 共通コア ＆ 日本向け最適化版） ｜ 2026年12月10日 ｜ 個人利用・検証開発用**

作成者自身の **Windows PC・PCブラウザ・Android OS 17 スマートフォン** の利用履歴を、普段の操作に一切影響を与えない極限の省リソース設計で継続収集し、ローカル即時表示とクラウド長期保存を両立させる。Windows 版（**Tauri v2 + React + TypeScript + WebView2 + Rust**）および Android 17 版（**Android ネイティブ + Kotlin + Jetpack Compose + Rust**）の双方で共通の Rust コアエンジン（`pastracker-core`）を共有し、日本向けに最適化した洗練された日本語 UI で活動の振り返り、集中作業（Deep Work）の把握、閲覧した Web ページの再発見を行う。

初期クラウド構成は Cloudflare Workers + D1 の単一データベースとする。日常の画面表示（Today / Week 等）はローカル Rust SQLite からネットワーク通信ゼロ・1.5ms 以下で即時描画し、クラウド通信は低頻度のバッチ Push と差分 Pull に限定する。実利用のデータ量・負荷・検索性能を測定したうえで、D1 継続、R2 アーカイブ、AWS、Azure のいずれを長期採用するか判断する。

---

## 1. 利用目的とスコープ

作成者が自分のデジタル活動を把握するための個人用ライフログ基盤とする。従業員監視、他者端末の監視、リアルタイムの外部追跡を目的としない。

| ID | 利用目的 | 実現する機能 |
|---|---|---|
| U01 | ある日時に何をしていたか振り返る | 24h 円形クロックダイヤル、時間帯別バー＋60分マイクロタイムライン、論理日境界（既定 04:00） |
| U02 | 何にどれだけ時間を使ったか知る | カテゴリ別内訳、Deep Work（25分以上の連続集中）、アプリ・ドメイン別の利用時間と日・週・月・年集計 |
| U03 | 以前開いたページを再発見する | URL・タイトル・ドメイン・訪問日時での横断検索（`Web History` 画面＋ドメイン別最近訪問ページ） |
| U04 | PCとスマホを一緒に分析する | 全端末統合 / Windows PC / Android 17 のスコープ切替、同時利用（ながら重複）控除と統合稼働時間 |
| U05 | 長期間の傾向を調べる | 過去30日間の推移グラフ、14日スパークライン、自己完結型の暗号化エクスポート |
| U06 | ローカル容量の増加を抑える | 未送信キュー（ACK後即時削除）＋直近30日ホットキャッシュのみ保持し、古いキャッシュは自動パージ |

### 1.1 確定技術選定（Windows 版 ／ Android 17 版 ／ 周辺基盤）

パフォーマンス最大化と省リソース稼働（常駐メモリ・CPU・電池消費の極小化）および集計・サニタイズロジックの完全一致を実現するため、以下の技術構成を採用する。

| 項目 | Windows 版（Windows 10 / 11 x64） | Android 版（Android OS 17 / API Level 37） | PC ブラウザ拡張 ／ クラウド基盤 |
|---|---|---|---|
| **アプリの形式** | 単一 `.exe` で Win32 常駐、Tauri v2 UI、自動同期を別プロセスとして実行 | **Android ネイティブ APK**（WorkManager 収集＋UI） | **Manifest V3 拡張**（手動導入専用・自動登録禁止） |
| **UI** | **React 19 + TypeScript**（**`pnpm` 専用**） | **Kotlin 2.x + Jetpack Compose** | 拡張 Popup：素の TS/HTML（**`pnpm` 専用**） |
| **UI 描画エンジン** | **WebView2**（**ウィンドウ閉鎖時は完全 Destroy ＝ 常駐 0B**） | **Compose**（`Canvas` / `DrawScope` GPU 直接描画） | — |
| **バックエンド** | **Rust**（`crates/pastracker-core` 静的リンク） | **Rust**（`pastracker-core` NDK `.so`、16KB ページアライン） | **Cloudflare Workers + D1**（将来 R2 Parquet/Iceberg） |
| **ローカル DB** | **Rust `rusqlite`**（WAL 上限 1MB・30日キャッシュ） | **Rust `rusqlite`**（CE 暗号化領域・Room 不使用で一元化） | 拡張：`IndexedDB`（送信確認後削除の一時キュー） |
| **HTTPS / TLS** | OS 標準 `WinHTTP` / Schannel（Rust Sans-I/O 委譲） | Kotlin `OkHttp` + Android 17 標準 TLS（ECH / CT 対応） | `fetch`（TLS 1.3） |

---

## 2. 要件と優先順位

| ID | 要件 | 優先度 |
|---|---|---|
| F01 | アプリの利用開始・終了・識別情報・表示名・カテゴリを記録する | 必須 |
| F02 | ブラウザの訪問履歴（`web_visits`）と最前面の表示区間（`web_sessions`）を分離記録する | 必須（対応環境） |
| F03 | 稼働・スリープ・画面点灯/消灯・ロック・離席状態を独立軸で区別する | 必須（取得可能な情報） |
| F04 | 収集停止・権限喪失・履歴期限切れ・データ欠損を自動検出し斜線ハッチで誠実に可視化する | 必須 |
| F05 | 一括送信・差分 Pull・冪等重複排除・保存確認後削除・不正ログ隔離を実装する | 必須 |
| F06 | ローカル SQLite 即時集計とクラウド D1 横断検索をシームレスに統合する | 必須 |
| F07 | 時間指定一時停止（自動再開付き）、3段階除外・サニタイズ設定、暗号化エクスポートを提供する | 必須 |
| F08 | クラウドを変更しても端末の収集方式と決定論的/安定ログ ID を維持する | 必須 |
| F09 | 詳細なウィンドウタイトルの取得（ブラウザの OS 側タイトルはシークレット保護のため原則省略し拡張側に一本化） | 推奨（切替時のみ、除外可能） |
| F10 | モバイルブラウザの URL 履歴（PCブラウザ同期経由のタグ付き間接回収＋Android 共有インテント補助） | 推奨（ゼロ負荷範囲） |

### 2.1 非機能要件：極限の省リソースとハイパフォーマンス

最優先は普段の端末利用を一切妨げないこと。固定周期の状態ポーリング、キーボード/マウス入力フック、画面キャプチャ、コンテンツスクリプト注入、ローカル HTTP サーバー、重量チャートライブラリをすべて排除する。

- **Windows Tauri v2 の「常駐時 WebView2 ゼロメモリ」原則**：稼働時間の 99% 以上を占めるバックグラウンド収集時は `WebViewWindow` を **生成しない／閉じたら完全破棄（Destroy）** する。単なる `hide()` は `msedgewebview2.exe` 子プロセス群（100〜180MB）が残存するため禁止する。常駐時は純粋な Rust プロセス＋Win32 イベント待機＋ネイティブトレイのみで稼働させる。
- **Android 17 の「バックグラウンド UI 非ロード・ゼロ GC」原則**：3時間周期の `WorkManager` 回収時は Jetpack Compose や Activity クラスを一切 JVM にロードせず、Direct `ByteBuffer` ストリーミング JNI で直接 Rust コアの状態機械へイベントを流し込む。
- **外部重量チャート・フォント通信の完全排除**：Windows 版は PC にインストール済みのフォントだけを使い、フォントの同梱や外部からのダウンロードは行わない。Chart.js / Recharts / Vico / `html2canvas` 等の重量ライブラリを禁止し、インライン SVG・単一 Canvas 2D・Compose `DrawScope` で 60/120fps 描画を行う。

| 指標 | 目標値（暫定、実機検証対象） | 達成メカニズムと測定方法 |
|---|---|---|
| Windows 常駐収集時の平均 CPU | 全論理 CPU 基準 **0.1%以下**（期待値 **0.02%以下**） | `GetMessageW` 完全ブロッキング待機、ポーリング 0回 |
| Windows 常駐収集時のメモリ | ワーキングセット **20MB以下**（期待値 **8〜12MB**） | UI閉鎖時の `WebViewWindow` 完全 Destroy（`msedgewebview2.exe` 0個） |
| Windows UI 起動レイテンシ | トレイクリックから初回描画 **250ms以下**（期待値 **〜180ms**） | プリコンパイル内蔵アセット＋Rust 事前集計 JSON の `initialization_script` 同期注入 |
| Android 17 追加電池消費 | **0.5パーセントポイント/日以下** | 常駐 FGS 不使用、3h ローカル回収と 6h 通信バッチの分離 |
| Android 17 背景回収ピーク RAM | ヒープ増分 **15MB以下**（期待値 **4〜8MB**） | Compose UI 非ロード＋単一 `Event` 再利用＋64KB Direct `ByteBuffer` JNI |
| ローカル DB 実容量 | 通常時 **5〜10MB以下** | 未送信分＋直近30日ホットキャッシュのみ保持、WAL 上限 1MB 制限 |
| 通信量 | 端末あたり **1MB/日以下** | 6h バッチ Push ＋最小 ACK（約200B）＋`batch_seq` 差分 Pull |
| ローカル UI 集計・切替応答 | Today / Week 描画データ生成 **5ms以下**（期待値 **< 1.5ms**） | ローカル Rust SQLite シーク＋オンメモリ $O(N \log N)$ 走査線演算（通信 0B） |
| クラウド全期間検索応答 | p95 **2秒以下** | D1 `WITHOUT ROWID` クラスタリング PK 狭窓シーク |

### 2.2 非収集対象

キーボード入力内容、マウス座標・クリック詳細、スクリーンショット、Web ページ本文・DOM、Cookie、パスワード、認証トークン、クリップボード、メール・チャット・通知本文、プロセス全一覧、常時 CPU/GPU/メモリ履歴は一切取得・保存しない。シークレットモード（InPrivate / Incognito）およびローカルファイル URL（`file://`）は対象外とする。

---

## 3. システム全体構成と共通 Rust コア設計

```mermaid
flowchart TD
  subgraph WIN["Windows PC (Tauri v2 単一バイナリ)"]
    WEV["Win32 イベントフック + 電源/セッション通知"] --> WC["pastracker-win-collector (Rust)"]
    WC --> W_CORE["pastracker-core (共通Rustコア: サニタイズ / 走査線 / 集計演算)"]
    W_CORE <--> W_DB[("ローカル SQLite (pending + 30日キャッシュ)")]
    W_TRAY["Win32 ネイティブトレイ / CLI"] -->|開く時のみ起動| W_WV["UI 子プロセス (Tauri v2 / React / WebView2)"]
    W_WV <-->|匿名パイプで進行中の記録を取得| WC
    W_WV <-->|履歴と設定| W_DB
    WC -->|同期時のみ起動| W_SYNC["同期子プロセス (Rust / WinHTTP)"]
    W_SYNC <--> W_DB
  end

  subgraph EXT["PC ブラウザ (Edge / Chrome / Brave / Vivaldi)"]
    BEV["tabs / history / idle イベント"] --> MV3["MV3 拡張 (TS / pnpm, 固定鍵ID, 手動導入)"]
    MV3 --> IDB[("IndexedDB 一時キュー")]
    IDB -->|"同一PC優先: Native Messaging (stdio)"| NMH["pastracker-nmhost.exe (常駐0B・オンデマンド)"]
  end

  subgraph AND["Android OS 17 (API 37 ネイティブ)"]
    AEV["UsageStatsManager.queryEvents"] --> A_WM["WorkManager (3h周期 / Compose UI非ロード)"]
    A_WM -->|Direct ByteBuffer 薄層JNI| A_CORE["libpastracker_ffi.so (pastracker-core / 16KB aligned)"]
    A_CORE <--> A_DB[("ローカル SQLite (CE暗号化領域)")]
    A_UI["Jetpack Compose UI (Canvas直接描画)"] <-->|UniFFI @Immutable ViewModel| A_CORE
  end

  subgraph CF["Cloudflare エッジ基盤"]
    ING["Workers: Ingest API (書込専用 pst_ing_*)"]
    SYNC["Workers: Sync & App API (CF Access Service Token + pst_app_*)"]
    CRON["Workers Cron (死活・クロスソース矛盾検査)"]
    D1[("Cloudflare D1 単一DB")]
    ING -->|db.batch 冪等保存| D1
    SYNC <-->|batch_seq 時間窓ピンポイント差分Pull| D1
    CRON --> D1
  end

  NMH -->|"直接書込 (WAL) & 一時停止/除外連動"| W_DB
  W_CORE -->|"WinHTTP 一本化バッチ Push (PC + ローカル拡張代理)"| ING
  IDB -.->|"拡張単体でクラウド送信する場合のみ"| ING
  A_CORE -->|OkHttp (ECH/CT) 6hバッチ Push| ING
  W_CORE <-->|"他端末差分 Pull (自PC・ローカル拡張除外) & メタ同期"| SYNC
  A_CORE <-->|オンデマンド差分 Pull & メタ同期| SYNC
```

### 3.1 共通 Rust コア（`crates/pastracker-core`）による一元化と Sans-I/O 設計

Windows（Tauri v2 直接リンク）と Android 17（Rust NDK `.so`）が同一の `pastracker-core` クレートを共有することで、プラットフォーム間の集計不一致と重複実装を排除する。

1. **`pastracker-core` に集約する共通責務**：
   - **4段階 URL / タイトルサニタイズエンジン**：Android 側も Rust コアを呼ぶため、サニタイズ実装は「Rust コア」と「TypeScript 共通パッケージ（ブラウザ拡張・Workers 共有）」の **2実装のみ** に集約される（共通テストベクタで CI 完全一致を保証）。
   - **ローカル SQLite 管理（`rusqlite` bundled）**：未送信キュー（`pending_logs`）、進行中状態（`active_states`）、30日ホットキャッシュ（`local_sessions` / `remote_cache`）、スキーママイグレーションを単一実装で管理し、Android 側の Room 二重定義を排除する。
   - **$O(N \log N)$ 走査線集計・活動指標・Bento 座標・日本語要約生成**：Windows の React と Android 17 の Jetpack Compose に同一構造の計算済み ViewModel を供給する。
2. **Sans-I/O による OS ネイティブ TLS / HTTP 委譲（バイナリ最小化）**：
   - `pastracker-core` には `reqwest` / `rustls` / `OpenSSL` を一切リンクせず、送受信バイト列とハッシュを扱う **Sans-I/O 状態機械** として実装する。
   - 実通信は Windows では OS 標準 **`WinHTTP`（Schannel TLS 1.3）**、Android 17 では Kotlin **`OkHttp`（プラットフォーム標準 Conscrypt / BoringSSL）** に委譲する。これによりバイナリサイズを 3〜4MB 削減しつつ、Android 17 標準の **ECH（Encrypted Client Hello）** と **CT（Certificate Transparency）** に 100% 自動適合する。

### 3.2 Windows の常駐プロセスと UI・自動同期の分離

```mermaid
stateDiagram-v2
  [*] --> HeadlessResident : "ログオン起動 (--background)"
  HeadlessResident --> SpawningUI : "トレイまたは通常起動"
  SpawningUI --> ActiveUI : "UI 子プロセスを起動して当日の集計を表示"
  ActiveUI --> ActiveUI : "再度の起動で同じ画面を前面に戻す"
  ActiveUI --> HeadlessResident : "閉じる操作で UI 子プロセス終了"
  ActiveUI --> GracefulShutdown : "トレイで終了またはログオフ"
  HeadlessResident --> GracefulShutdown : "トレイ[終了] または WM_ENDSESSION"
  GracefulShutdown --> [*] : "開区間をSQLite確定保存してプロセス終了"
```

- **常駐**　SQLite を開く前に DB ごとのファイルロックを取得する。二重起動時は既存の常駐プロセスに画面表示を依頼する。重複した `--background` は画面を開かずに終了する。起動タスクの実行ファイルと引数は従来どおり。
- **画面**　同じ実行ファイルを `--ui-child` で起動する。SQLite の履歴と、継承した匿名パイプで取得した進行中の区間から当日集計を作り、`initialization_script` で React に渡す。応答が遅い場合は履歴だけで描画できる。画面を閉じると Tauri、WebView2、アプリ登録一覧、アイコンのメモリキャッシュを解放する。最小化中は画面をメモリに保持し、非表示の間はタイムラインとアプリ一覧の 30 秒更新タイマーを解除する。再表示時に最新の記録を読み込む。常駐側が終了するとパイプ切断を受けて画面も終了する。
- **同期**　接続先が設定され、記録が一時停止中でない場合に限り、15 分ごとに未送信のログとメタデータが合計 200 件以上あるか確認する。しきい値に達した場合、または 1 時間ごとに `--sync-child` で自動同期を行う。手動同期と自動同期は DB ごとのファイルロックで排他する。認証情報は引数に含めない。
- **一時停止**　UI とブラウザの Native Messaging Host は SQLite に状態を書き込んで常駐側に通知する。トレイ操作は直接ワーカーに渡す。期限付きの停止中は期限に合わせて待機を解除し、手動再開の通知でも待機を解除する。

---

## 4. プラットフォーム別収集設計

### 4.1 Windows：Win32 イベント駆動収集

1. **メッセージ処理と記録の分離**（OS が生成するスレッドは別途存在する）
   - **Win32 Pump Thread**：`WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` の非表示トップレベル HWND（`HWND_MESSAGE` は `WM_ENDSESSION` や `TaskbarCreated` が届かないため禁止）でフックと電源通知を受け、`mpsc::channel` へ軽量構造体を送出して `GetMessageW` で完全ブロッキング待機する。
   - **Core Worker Thread**　PID とプロセス生成時刻で最大 512 件を LRU キャッシュし、サニタイズ規則を再利用する。常駐中の SQLite 接続は 1 本で、ページキャッシュの目安を 512 KiB とする。進行中の区間は最初の途中保存または終了までメモリに保持する。500 ms 未満の切り替えは書き込まない。異常終了時は最後の途中保存以降の未確定分を失う可能性がある。通常終了時は記録ワーカーの保存完了を待つ。
2. **UIPI（管理者権限ウィンドウ切替欠落）対策**：
   - 推奨既定としてタスクスケジューラ `LogonTrigger` ＋ `InteractiveToken` ＋ **`RunLevel = HighestAvailable`**（`ExecutionTimeLimit = PT0S` 無制限）でログオン時に UAC ダイアログなしで昇格起動し、管理者ターミナルやインストーラへの切替も完全捕捉する。Medium IL の `explorer.exe` からトレイ操作と `TaskbarCreated` を受け取るため `ChangeWindowMessageFilterEx(..., MSGFLT_ALLOW)` を適用する。
   - 非管理者環境の標準権限モードでは、`EVENT_SYSTEM_DESKTOPSWITCH`・最小化イベント・途中保存機会での `GetForegroundWindow()` 照合により昇格ウィンドウ遷移時に直前区間を `quality = 1` で即座に閉じ、`uipi_elevated_unobservable` の `collection_gaps` を記録して滞在時間の水増しを防止する。
3. **UWP / パッケージアプリ識別と Modern Standby (S0) 対応**：
   - `ApplicationFrameHost.exe` 配下の `CoreWindow` 子プロセス探索および `GetApplicationUserModelId` により UWP アプリを `windows:aumid:<AUMID>` として個別識別し、一般 Win32 アプリはユーザー名と Squirrel バージョン番号を正規化した `windows:exe:<normalized_path>` とする。
   - 名前とアイコンは共通の `InstalledApps` を通じて Windows の `AppsFolder` から取得する。AUMID または正規化した起動先が一致する登録を用いる。アプリに同梱されたランタイムの場合のみ、専用ディレクトリ直下に一意の起動項目があれば採用する。タイトルやコマンドラインは照合に使わない。登録が確定できない場合は実行ファイルの情報を用いる。
   - 登録一覧は UI プロセス内で必要なときに読み込み、除外対象を除く自端末の利用履歴と進行中の記録から表示名を再解決する。登録名は `app_metadata_cache.name_source = 3` とし、ファイル情報（2）や同期元の観測値（1）より優先する。手動名、カテゴリ、記録キー、送信中のバッチは変更しない。アイコンは取得元別に端末内で PNG としてキャッシュし、一時的な取得失敗は再試行する。
   - スリープは `PowerRegisterSuspendResumeNotification`、`GUID_SESSION_DISPLAY_STATUS`、`WM_WTSSESSION_CHANGE` で検出する。離席は `GUID_SESSION_USER_PRESENCE` と、記録中のみ約 5 分ごとに行う途中保存時の `GetLastInputInfo()` で判定する。15 分以上無入力のときだけ `ES_DISPLAY_REQUIRED` を確認する。途中保存、同期判定、自動再開のうち最も近い期限までワーカーをブロックし、期限がなければ通知が届くまで待機する。

---

### 4.2 PCブラウザ：Manifest V3 拡張（開発者モード＆パッケージ両対応・手動導入専用・Native Messaging ローカル優先）

Edge / Chrome / Brave / Vivaldi 向けに TypeScript（**`pnpm` 専用**）で実装し、`<all_urls>` ホスト権限やコンテンツスクリプトを一切要求しない最小権限（`history`, `tabs`, `storage`, `alarms`, `idle`, `nativeMessaging`）とする。

1. **開発者モード（unpacked）＆パッケージ（`.zip` / `.crx`）両対応ビルドと拡張 ID 固定**：
   - 初回生成した RSA-2048 鍵（`apps/browser-extension/.keys/extension.pem`、Git 管理外）の公開鍵を `manifest.json` の `"key"` に固定埋め込みする。`apps/browser-extension/` で実行する `pnpm build:unpacked`（`dist/unpacked/`）、`pnpm build:zip`（`.zip`）、`pnpm build:crx`（署名済み CRX3）の**全形態で同一の 32 文字拡張機能 ID が維持**され、更新や読込方式の切替でも `IndexedDB` キュー・`source_id`・Native Messaging の `allowed_origins` が維持される。
2. **拡張の強制自動登録禁止と Native Messaging ローカル優先直結**：
   - グループポリシー（`ExtensionInstallForcelist`）やブラウザの `External Extensions` / `User Data` への拡張機能自動インストールは一切実装せず、拡張の導入・更新は必ずユーザー自身が手動実施する。
   - 同じ PC ではインストーラーか Windows 版の設定で「ブラウザ連携を有効にする」を選ぶ。Windows 版は同梱拡張の ID だけを `allowed_origins` に指定し、`HKCU\Software\...\NativeMessagingHosts\dev.pastracker.nmhost` にホストを登録する。ブラウザが必要なときだけ `pastracker-nmhost.exe` を起動する。ローカル HTTP サーバーは使用しない。
   - 新規プロファイルは `local_only` で開始する。拡張機能の追加時とブラウザの起動時に自動接続し、閲覧区間・訪問履歴・現在のタブをローカル SQLite に反映する。Windows 側は連携済みプロファイルをクラウドからの差分取得対象から除外するため、拡張は接続を失ってもクラウドに送信しない。未反映の記録は IndexedDB に保留し、通常の送信に加えて `chrome.alarms` で再試行する。
   - 拡張単体での直接送信は `cloud_only` で選択できる。旧 `auto` のうち、クラウド接続情報が揃い、Windows と接続した実績のないプロファイルのみ、初回の接続成功まで従来の送信設定を維持する。Windows から応答があれば `local_only` に固定する。
3. **フォーカス漏れ・`Win+L` ロック・SPA 旧タイトル・履歴切り捨て対策**：
   - `chrome.idle.onStateChanged`（`locked` 即時クローズ、`idle` 時の `getLastFocused` 確認）＋開区間中のみの5分 `chrome.alarms` チェックポイント＋分析時の **OS 側ブラウザ `app_sessions` との時間積集合クリップ** により、フォーカスイベント取りこぼしによる過大計上を完全に防ぐ。
   - SPA 遷移時は URL 変化直後の旧タイトルを保留し、`changeInfo.title` 更新イベントで確定させる。`history.search` は5秒の確定猶予（`now - 5000ms`）を置き、`maxResults: 500` の `endTime` 逆方向ページング＋ `getVisits` 範囲フィルタ＋ `UUIDv5` 決定的 `record_id` で取りこぼしゼロを実現する（初回バックフィル既定は過去24時間）。
   - `VisitItem.isLocal === false`（Android 版 Chrome 等からの同期訪問）は既定で除外（`exclude`）とし、オプションで `origin_kind = 1 (synced_remote)` タグ付き記録（`record_tagged`：スマホ電池消費ゼロでの Web 再発見補完）を選択可能とする。
4. **連続訪問と再取り込みの抑制**：
   - 拡張機能は `[前回の確定時刻, 現在時刻 − 5 秒)` の訪問から `auto_subframe` を除外して時刻順に並べ、`referringVisitId` で繋がる 0 秒リダイレクトや直後の SPA ルート書き換え（ページ送り遷移は除く）を整理する。その上で、正規化後の URL と `origin_kind` が同じ訪問が別ページを挟まず 15 分以内の間隔で続いた場合は最初の訪問だけをキューに入れる。さらに `transition === "reload"`（F5 やメモリセーバー復帰）は同一論理日・一時停止なしの範囲で 30 分以内に記録済みの URL であれば別タブ経由でも重複記録しない。別ページ・一時停止・日付境界を挟んだ通常遷移の再訪は別件とし、日付の区切りは既定で現地時刻の4時（連携後は Windows が返す設定）を使う。
   - 訪問と前面表示区間の両方に、暗号化前に宣言的な `contracts/web-history-rules.json` を適用する。Amazon 商品・検索、Google 検索、Bing 検索、YouTube（`youtu.be` 含む）、X / Twitter 投稿、楽天市場・Yahoo! ショッピングのホスト表記揺れや計測パラメーターを整理し、主要パラメーター順で安定ソートする（未定義キーの値表記・繰り返し順は保持）。既存の長い URL にも比較時に同じ規則を適用する。
   - 直近の観測時刻と記録元・取得区分・URLから計算したハッシュ（直前1件＋直近30分の最大32件）をカーソル、送信待ち行と同じ IndexedDB トランザクションで更新する。拡張機能の休止や送信完了をまたいでも判定でき、次の取り込みで有効期間を過ぎていれば破棄する。
   - Windows 連携では `idx_cached_visits_time` を使い、同一PC・同じブラウザ種別で訪問時刻、正規化URL（ホストエイリアス含む）、取得区分、ブラウザの訪問IDが一致する再取り込みを除く。重複分にも受信確認を返し、SQLite のキャッシュと送信待ちには追加しない。
   - 拡張機能の保存領域が初期化されると、新規の記録元で既定24時間の取り込みが始まる。更新前の連携プログラムが受け取った重複分は送信前にも確認し、旧記録元に同等の訪問が残る未割り当ての行だけ整理する。送信中のバッチの内容は固定する。
   - Worker は同一端末・ブラウザの `url_tag`、ミリ秒時刻、取得区分、数値の訪問IDを照合する。初回の遡及分は辞書更新前に除外し、書き込み時にも `idx_web_visits_page_time` で確認する。再取り込み分も受信確認に含め、クライアントの再送を止める。
   - ページ送りは保存し、一覧で展開できるようにする。同一 `(source_id, origin_kind)` ストリーム上で10分以内、タイトルのページ番号表記差分を除いて一致し、パス（`/page/N` 含む）とクエリ順序非依存の検索条件が同じでページ送りパラメーター（`page`/`offset`/`paged`/`pg`/Google `start`/Bing `first`/楽天 `p`/Yahoo `b`/サンワ `paramSort`/`actRows` 等）だけが変わった場合にまとめる。検索時は一致したページだけを返す。
   - 既存の履歴は、ローカルとクラウドの候補を時系列で統合し `(source_id, origin_kind)` ストリーム別にまとめてから表示件数の上限を適用する（他ブラウザや同期モバイルの割り込みでチェーンが分断されない）。タイムラインの訪問一覧も同一の重複排除ロジックを通し、サイト詳細のページ別集計は正規化 URL 単位で集約して未読バッジの無い実タイトルを優先表示する。D1・R2 の検索結果は保存済みの `origin_visit_id` を返す。クラウドの絞り込みで途中の訪問が省かれる可能性がある場合、同じ記録元の訪問は訪問IDが連番の場合だけまとめる。訪問IDを取得できない場合は異なる記録元を同一訪問とみなさない。保存済みレコードの削除やアーカイブの書き換えは行わない。

---

### 4.3 Android（Android OS 17 / API Level 37）：Kotlin + Jetpack Compose + Rust NDK

対象スマートフォンは **Android OS 17（`compileSdk = 37` / `targetSdk = 37`）** とする。常駐 Foreground Service、`AccessibilityService`、`NotificationListenerService`、ローカル VPN、正確なアラームは一切使用しない。

1. **Android 17 必須の 16KB ページサイズ対応とゼロ GC ストリーミング FFI**：
   - Rust NDK ビルド（`aarch64-linux-android`）に `-C link-arg=-Wl,-z,max-page-size=16384` と Gradle `useLegacyPackaging = false` を設定し、Android 15〜17 の 16KB メモリページアライメント要件に完全適合させる（CI で `llvm-readelf` 自動検証）。
   - **Android 17 `MemoryLimiter` 対策**：`Application.onCreate()` では Compose UI を初期化しない。3時間周期の `UsageCollectWorker` は単一の `UsageEvents.Event()` インスタンスを再利用しながら 64KB の `ByteBuffer.allocateDirect` にイベントを詰め、薄層 JNI 経由で Rust ステートマシンへゼロコピー供給し、250確定レコードごとにローカル SQLite へ小口コミットする。万一 `ApplicationExitInfo` で `REASON_MEMORY_LIMITER`（または `"MemoryLimiter:AnonSwap"`）を検知した場合は、スライス窓を `12h → 2h → 30m` に自動縮小して突破する。
   - ユーザーが Android アプリ画面を開いた瞬間は、前回回収カーソルから現在時刻までの未回収イベント（最大3時間分）を Rust コアが 5〜15ms で即時差分回収し、その場までのリアルタイムな「今日」の活動状況を表示する。
2. **`UsageEvents` 区間再構成ステートマシン**：
   - `(packageName, className)` 単位で `ACTIVITY_RESUMED` / `PAUSED` / `STOPPED` を追跡し、同一パッケージ内の **1,000ms 以内** の画面遷移ギャップは単一セッションへ結合する。`SCREEN_NON_INTERACTIVE`（画面消灯）・`KEYGUARD_SHOWN`・`DEVICE_SHUTDOWN` で開区間を強制クローズし、分割画面（Multi-Resume）は `quality = 1`、PiP 背景側は非加算とする。パッケージ表示名とアイコン代表色は `<queries>`（`ACTION_MAIN` / `ACTION_VIEW`、`QUERY_ALL_PACKAGES` 不使用）と7日更新キャッシュで解決する。
3. **Android 17 新機能・保護機能・Direct Boot 対応**：
   - **API 37 `JobScheduler` 診断**：`getPendingJobReasonStats()` / `getPendingJobReasonsHistory()` で遅延原因を特定し、`collection_gaps.reason` とヘルス画面に反映する。
   - **Dynamic Signal Monitoring & 高度な保護機能（AAPM）適合**：ランチャーアイコン非表示等のステルス挙動を一切行わず、通常のアプリUIと **Quick Settings Tile**（1タップ時間指定一時停止）を提供する。導入は固定署名リリース APK の USB `adb install -r`（または本人限定 Google Play 内部テストトラック / 手動導入）とし、`QUERY_ADVANCED_PROTECTION_MODE` で状態に応じた更新案内を出す。
   - **Direct Boot & App Hibernation 対策**：全 DB・Keystore 鍵を **Credential Encrypted (CE) 領域**（`directBootAware="false"`、`allowBackup="false"`）に置き、`UserManager.isUserUnlocked` 確認後のみアクセスする。ステータス画面で①利用状況アクセス、②未使用アプリ休止除外（`isAutoRevokeWhitelisted`）、③バッテリー「制限なし」、④バックグラウンド制限なしの4項目を常時セルフチェックする。
   - **Share インテント補助（F10）**：ブラウザから「共有 → Pastracker」で送られた URL をサニタイズし、通信なしでローカル `pending_logs` に `web_visit` を1行追記して 220ms ミニトースト表示後に即終了する。

---

## 5. データモデル設計（Cloudflare D1 ＆ ローカル Rust SQLite）

時刻は **UTC Unix ミリ秒（INTEGER）** で保存し、区間は半開区間 `[start_at, end_at)` とする。アプリとサイトのカテゴリやブランド色は `apps` と `domains` の暗号化メタデータに保存し、履歴行への重複記録を避ける。

### 5.1 D1 物理スキーマ一覧（`WITHOUT ROWID` ＆ 24h 最大区間制約）

全区間テーブルに **`CHECK (end_at > start_at AND end_at - start_at <= 86400000)`（最大24時間分割制約、`is_continued = 1` フラグ付き）** を課すことで、区間交差検索を `start_at > (:from - 86400000) AND start_at < :to AND end_at > :from` の狭窓クラスタリング PK シークに限定する。

| テーブル | 主キー・構成 | 主なカラムと役割 |
|---|---|---|
| `devices` | `device_id TEXT PK` | `name`, `os` (`windows`/`android`), `os_version`, `device_type`, `registered_at`, `last_seen_at` |
| `sources` | `source_no INTEGER PK` | `source_id TEXT UNIQUE`, `device_id FK`, `source_type`, `name`, `profile_id`, `browser_family`, `host_app_key`, `snoozed_until`, `archived_at`, `last_covered_at` |
| `api_credentials` | `token_id TEXT PK` (`WITHOUT ROWID`) | `scope` (`ingest` / `app_sync`), `source_no NULL`, `secret_hash` (HMAC-SHA256、平文非保存), `created_at`, `last_used_at`, `revoked_at` |
| `apps` | `app_id INTEGER PK` | `app_tag UNIQUE`, `browser_tag`, `enc_ingest_meta`, `name_priority`, `enc_name_meta`, `name_updated_at`, `enc_user_meta`, `category_source`, `updated_at`, `meta_seq` |
| `domains` | `domain_tag BLOB PK` (`WITHOUT ROWID`) | `enc_user_meta`, `category_source`, `updated_at`, `meta_seq`。未登録ドメインには Rust 内蔵のプリセットを適用する |
| `web_pages` | `page_id INTEGER PK` | `url TEXT UNIQUE` (サニタイズ済), `domain` (索引あり), `last_title` (非NULL変化時のみ更新) |
| `app_sessions` | `PK(source_no, start_at, record_id)` `WITHOUT ROWID` | `end_at`, `app_id FK`, `window_title`, `quality` (`0`/`1`/`2`), `is_continued` (`0`/`1`) |
| `web_sessions` | `PK(source_no, start_at, record_id)` `WITHOUT ROWID` | `end_at`, `page_id FK`, `title`, `quality`, `is_continued` |
| `web_visits` | `PK(source_no, visited_at, record_id)` `WITHOUT ROWID` | `page_id FK`, `title`, `origin_kind` (`0`=local, `1`=synced_remote, `2`=unknown), `origin_visit_id` ＋ `INDEX(page_id, visited_at)` |
| `device_states` | `PK(source_no, start_at, record_id)` `WITHOUT ROWID` | `end_at`, `state_kind` (`power`/`display`/`lock`/`presence`), `state` (`awake`/`sleep`/`off`/`on`/`dimmed`/`unlocked`/`locked`/`active`/`away`), `quality`, `is_continued` |
| `collection_gaps` | `PK(source_no, start_at, record_id)` `WITHOUT ROWID` | `end_at`, `stream_kind`, `reason` (`user_paused`/`unexpected_shutdown`/`os_history_expired:*`/`uipi_elevated_unobservable` 等), `quality`, `is_continued` |
| `ingest_batches` | `batch_seq INTEGER PK AUTOINCREMENT` | `batch_id UNIQUE`, `source_no FK`, **`min_ts`**, **`max_ts`**, `payload_hash`, `committed_at`, `accepted_count`, `rejected_count`（履歴表へ追加索引を貼らずに他端末差分 Pull するための時間窓台帳） |
| `source_coverage` | `PK(source_no, stream_kind)` `WITHOUT ROWID` | `through_at` (単調増加), `updated_at`, `status` |
| `privacy_configs` | `rules_version INTEGER PK` | `rules_json TEXT`, `updated_at` |
| `categories` | `category_id TEXT PK` (`WITHOUT ROWID`) | `enc_meta`, `is_deleted`, `updated_at`, `meta_seq` |

---

## 6. ローカルファースト差分同期・障害回復

### 6.1 ローカル即時読取 ＋ `batch_seq` 時間窓ピンポイント差分 Pull

- Windows は画面の初回表示・トレイからの再表示・最小化からの復元、Android は `MainActivity.onStart` で自動同期を判定する。タブ移動や Windows のフォーカス変更では判定しない。ローカル表示は同期完了を待たない。
- 自動同期は同一端末の成功後 5 分間、失敗後 1 分間は抑制する。手動同期は待ち時間を適用せず、結果は自動同期と共有する。Windows は SQLite の `sync_state` と DB ごとのファイルロック、Android は端末内の SharedPreferences とプロセス内の排他ロックを使う。
- Windows のロック時は未送信ログだけを送る。スリープ時には送信成功後 5 分以内でも、未送信ログがあれば短いタイムアウトで `/v2/ingest` に最大 1 回送る。確認できなかったバッチは同じ ID で再送する。これらの送信は受信の待ち時間を更新しない。復帰時は約 15 秒後に通常同期を行う。オフラインの間は 1 分ごとに OS の接続状態を確認し、復帰時の同期自体が失敗した場合は 1 分後に 1 回再試行する。

```mermaid
sequenceDiagram
  participant UI as "UI (React / Compose)"
  participant CORE as "Rust pastracker-core"
  participant LDB as "ローカル SQLite (pending + 30日キャッシュ)"
  participant API as "Workers Ingest / Sync API"
  participant D1 as "Cloudflare D1"

  UI->>CORE: "今日 / 週間 表示要求 (day_cutoff=04:00)"
  CORE->>LDB: "active_states(現在まで延長) + 自端末履歴 + 他端末remote_cache 範囲読取"
  LDB-->>CORE: "< 0.5ms"
  CORE-->>UI: "計算済 ViewModel 返却 (合計 < 1.5ms / ネットワーク通信 0B)"

  opt "画面表示、定期同期、PC ロック・スリープ・復帰、手動同期"
    CORE->>API: "POST /v2/ingest (Windows) または /v1/ingest (Android・旧サーバー)"
    API->>D1: "db.batch 冪等コミット (辞書条件UPSERT + マルチバリューINSERT + batch_seq採番)"
    API-->>CORE: "200 OK (batch_id, rejected[], latest_rules_version)"
    CORE->>LDB: "pending_logs削除 (30日ローカル閲覧キャッシュへ昇格)"
  end

  opt "画面表示、定期同期、PC 復帰、手動同期での差分取得"
    CORE->>API: "GET /v1/sync/pull?since_batch_seq=1042&since_meta_seq=18"
    API->>D1: "ingest_batches (batch_seq > 1042, 他source) の (source_no, min_ts, max_ts) をPKシーク"
    D1-->>API: "新規バッチ差分行 + カテゴリ・アプリ・サイトの設定変更 + ヘルスアラート"
    API-->>CORE: "DeltaPayload (数KB)"
    CORE->>LDB: "remote_cache 冪等反映 & 30日超キャッシュ自動パージ"
    CORE-->>UI: "他端末更新時のみ差分再描画"
  end
```

- **D1 `rows_read` 95% 削減**：同じ日を何度開いてもローカル SQLite から応答するため D1 クエリが発生しない。差分 Pull 時も履歴表へのセカンダリインデックス追加なしで `ingest_batches` の `(source_no, min_ts, max_ts)` からクラスタリング PK をピンポイント読取する。31日以上前の過去日や全期間 URL 検索時のみオンデマンドで Workers API を呼び出す。
- **サイレント収集停止（無音欠損）検知**：Workers Cron（6〜12時間周期）が① Android 17 の 36時間未同期（OS履歴揮発前の救出警告）、②**同一 PC 内のクロスソース矛盾**（Windows OS 側でブラウザ `app_sessions` が 15分以上あるのに当該ブラウザ拡張の `source_coverage` が 24時間未更新＝休日 PC 未起動時の誤報ゼロ）、③ Windows 72時間停滞を検知し、UI 上部ヘルスバナーとクールダウン付き通知で警告する。

---

## 7. 集計数理モデルと日本向け UI/UX デザインシステム仕様

静謐な計測器としての見やすさと日本語タイポグラフィの読みやすさを両立しつつ、Windows PC ＋ Android 17 横断分析・Web ページ再発見（U03）・3段階プライバシー制御を融合する。

### 7.1 活動指標の厳密数理定義（`pastracker-core::analytics`）

論理日付境界 `day_cutoff_hour`（既定 **`4` ＝ 午前 04:00 区切り**、`00:00`〜`06:00` で変更可）に基づく1論理日 $[T_{\text{start}}, T_{\text{end}})$ において、非稼働状態 $U_{\text{inactive}}(d)$（`power IN ('sleep','off')` $\cup$ `lock='locked'` $\cup$ `display='off'`）と離席状態 $U_{\text{away}}(d)$（`presence='away'`）を除いた有効稼働区間和集合を $S_{\text{active}} = \{[s_1, e_1), \dots, [s_m, e_m)\}$ とする。

1. **ブラウザ内訳の階層カテゴリ解決**：
   - 実効 Web 区間 $\text{EffectiveWeb}(s_{\text{web}}) = W(s_{\text{web}}) \cap B(d, s_{\text{web}}) \cap (C_{\text{os}}(d) \setminus U_{\text{inactive}}(d))$ が重なる時間帯は、ブラウザアプリではなく **個別 Web ドメインの `domains` メタデータ（`category`, `brand_color`）で優先分類** する。これにより「同じブラウザ内の GitHub（仕事・開発）と YouTube（エンタメ）」が正確に分離され、VS Code ⇔ GitHub 間の往復も途切れず集中作業として連結される。
2. **活動時間の保存則（恒等式）**：
   - **開始時刻 ($t_{\text{in}}$)**：開始後5分窓内に累計30秒以上の稼働がある最初の区間開始時刻 $s_{k_0}$（通知一瞬点灯のノイズを除外）。
   - **最終時刻 ($t_{\text{eff\_out}}$)**：過去日は最終終了時刻 $e_m$。当日は開区間ありまたは最終活動から15分以内なら現在時刻 $t_{\text{now}}$（記録中）、15分以上静止中は $e_m$（再稼働時に自動延長）。
   - **稼働時間帯（総スパン）**、**スクリーンタイム（純稼働時間）**、**離席・休憩**：
     $$T_{\text{span}} = t_{\text{eff\_out}} - t_{\text{in}}, \quad T_{\text{screen}} = \sum_{k=k_0}^{m} (e_k - s_k), \quad T_{\text{away}} = T_{\text{span}} - T_{\text{screen}}$$
     これにより UI 上で **`稼働時間帯 - 離席・休憩 = スクリーンタイム`** が 1ミリ秒の狂いもなく常に一致する。PC と Android 17 の同時操作（ながら利用）重複時間は $\text{Overlap} = (\sum_d |\text{DeviceActive}(d)|) - T_{\text{screen}}$ として算出する。
3. **集中作業（Deep Work）＆ 最長連続時間**：
   - 仕事・開発カテゴリの区間列において、**2分（120秒）以内** の短い割り込みギャップをブリッジ連結（非仕事時間自体は加算せず純仕事時間 $\text{Net}(R)$ のみ合算）し、**$\text{Net}(R) \ge 25\text{分}$** を満たす集中ランの合計を集中作業時間、最大単一ランを最長連続時間とする。
4. **アプリ切替回数とオンデバイス要約**：
   - `is_continued = 0` の実効アプリ／ドメイン切替回数（同一ドメイン内遷移や15分以上の休憩明け初手を除く）と1時間あたり頻度を算出する。
   - オンデバイス要約は LLM 不使用（RAM 0B・実行 < 0.05ms）の Rust 決定論テンプレートにより、稼働時間・上位3項目・最繁忙時間帯・集中作業・切替回数から自然な日本語サマリーを生成する。

---

### 7.2 デザイントークン定義（端末のフォントとカラーシステム）

#### 1. タイポグラフィ（外部通信ゼロ・日本語最適化）
- **Windows 版**では、本文、見出し、時刻・数値、URL、コードに共通の書体設定（`--font-sans`）を使う。英数字は `Inter` → `Segoe UI Variable`、日本語は `Noto Sans JP` → `Yu Gothic UI` の順で常に自動選択する。`Inter Variable`、`Inter Variable Text`、`Segoe UI Variable Text` の登録名にも対応する。候補がない場合はシステム標準の書体を使う。
  - 本文はウェイト 400、見出し・カテゴリ名・利用時間などの強調表示はウェイト 500（`--font-weight-emphasis`）を使う。選択中のボタンは背景色、枠線、文字色で区別する。
  - **必須規約**：すべての時間・時刻・件数・パーセンテージに **`font-variant-numeric: tabular-nums`**（`tnum`, `zero`）を強制適用する。
- **Android 版**の日本語はシステム標準の `Noto Sans JP` を使う。

#### 2. カラーパレット（ライト標準 ＋ ダークモード対応）

| トークン役割 | ライトモード（標準） | ダークモード | 適用ルール |
|---|---|---|---|
| **Canvas 背景 / サイドバー** | `#F5F5F7` | `#000000` | 上部中央に淡いコバルト放射光（`rgba(31,63,224,0.06)`）を重畳 |
| **カード面 (`--bg-card`)** | `#FFFFFF` | `#111113` | 外周 `0 0 0 1px #E2E2E8, 0 2px 6px rgba(0,0,0,0.04)`（ダーク枠 `#2A2A30`） |
| **凹みウェル / 非選択ピル** | `#EBEBEF` | `#1C1C20` | 検索欄、セグメント外枠、トラック背景 |
| **テキスト（主 / 補助）** | `#0B0B0D` / `#5E5E67` | `#F4F4F6` / `#A3A3AD` | — |
| **プライマリコバルト (`--stamp`)** | **`#1F3FE0`**（ソフト `#E9EDFF`） | **`#3A5BFF`**（ソフト `#0F1A4D`） | アクティブピル、選択 `1.5px` リング、現在時刻発光ドット |
| **カテゴリ: 仕事・開発** | **`#1F3FE0`**（濃淡青グラデ） | **`#8AA0FF`** | コーディング・デザイン・執筆・資料作成 |
| **カテゴリ: コミュニケーション** | **`#7088FF`** | **`#3550E0`** | チャット・メール・オンライン会議 |
| **カテゴリ: エンタメ** | **`#C3CBEF`** | **`#262C4D`** | 動画・音楽・SNS・ニュース閲覧 |
| **カテゴリ: 離席・休憩 / 欠損** | **`#B9B9C2`**（**45度斜線ハッチ**） | **`#3A3A42`**（**45度斜線ハッチ**） | 離席・休憩および `collection_gaps` |
| **マルチデバイス対比色** | PC **`#1F3FE0`** / Android **`#F99C00`** | PC **`#3A5BFF`** / Android **`#FCBB00`** | デバイス別モードおよびモバイル割り込みオーバーレイ |

- **ブランドアンビエント発光カード**：各アプリ/ドメインの `brand_color` を用い、カード左上アイコン（`34×34px`, 角丸 `10px`）背後に淡いパステル発光を敷く。

---

### 7.3 ナビゲーション構造と全5画面コンポーネント仕様

#### 全体レイアウト（Windows 2〜3ペイン ／ Android 17 Edge-to-Edge 適応）
- **Windows（Tauri v2）**：
  - **左サイドバー（`220px`）**：ブランドヘッダー、5画面ナビ（`今日`, `週間`, `アプリ・サイト`, `Web履歴`, `設定`）、および最下部に常時固定の **ライブ記録ステータスカード**（青発光ドット＋今日のスクリーンタイム＋開始時刻＋右上 `||` 時間指定一時停止ボタン）。
  - **上部バー**：画面タイトル・和暦/西暦日本語日付（例：`2026年12月10日（木）`）、**デバイス切替ピル**（`すべて` / `Windows PC` / `Android 17`）、期間ナビゲータ（`< >` `今日` `昨日` / `今週`）。
  - **中央メイン ＋ 右詳細ペイン**：タイムライン、アプリ・サイト、Web履歴では右側に詳細欄を常時表示し、幅は画面ごとに保存する。「選択解除」または Esc を押すと一覧の幅を保ったまま、詳細欄に選択方法を表示する。
- **Android 17（Jetpack Compose）**：
  - 縦画面スマホでは上部コンパクト記録ピル＋デバイス切替、下部5タブ `NavigationBar`（`今日` / `週間` / `アプリ` / `Web履歴` / `設定`）を提供する。

#### 画面別仕様
1. **「今日」画面**：
   - **オンデバイス要約バナー**：時計アイコン＋オンデバイス生成の日本語サマリー。
   - **時間の内訳ヒーロー分割カード**：左に **24時間円形クロックダイヤル**（`00/06/12/18` 刻印、カテゴリ濃度アーク、現在時刻発光ドット、中央にスクリーンタイムと開始→終了ピル）、右に4カテゴリ（仕事・開発、コミュニケーション、エンタメ、離席・休憩）の時間・占有率リスト。
   - **4枚 KPI カード**：稼働時間帯、集中作業（最長連続・達成率リング）、アプリ切替（回数・1時間あたり）、離席・休憩（割合）。
   - **時間帯別の推移（24時間積み上げ棒グラフ）**：カテゴリ別 / デバイス別切替、クリックで **60分タイムライン明細** を展開。
   - **よく使ったアプリ・サイト**：上位6件のブランド発光カード。
2. **「週間」画面**：
   - オンデバイス要約、週間合計＋前週比トレンドピル、1日平均、集中作業カード。
   - **日別の推移（7日間比較積み上げ棒グラフ）**：月〜日各曜日の今週バー左隣に先週の破線ゴーストバーを並列描画し、週間平均ラインを重ねる。
   - 下段に今週よく使ったアプリ・サイト（5列）と、最も集中した日・最も長かった日・最も軽かった日の3枚ハイライトカード。
3. **「アプリ・サイト」画面 ＋ 右詳細インスペクタ**：
   - 上部検索バー＋期間切替（今日 / 今週 / 過去30日間）。
   - 利用時間のランキングには、プライバシールールを適用したすべてのアプリとサイトを集計する。
   - カテゴリ絞り込みピル＋ **過去14日間スパークライン付きランキング表**。
   - 右の詳細パネルには利用時間と利用回数、過去30日間の推移、カテゴリの選択欄、最近の訪問ページを表示する。
4. **「Web履歴」画面（U03 横断再発見ビュー）**：
   - URL・ページタイトル・ドメインのインクリメンタル横断検索、期間フィルタ（今日 / 7日間 / 30日間）、収集元フィルタ（すべて / PC ブラウザ / 同期モバイル）、論理日グループ別の時系列リスト。
   - Windows 版では履歴の行を選ぶと、右欄にタイトル、URL、訪問日時、取得元を表示する。サイトアイコンでの絞り込みと URL コピーは行の選択を変えない。今日を含む過去30日間（設定した日付の区切りを適用）に同じドメインの有効な閲覧記録がローカルに1件でもあれば、サイト全体の利用状況も表示する。他画面のデバイス絞り込みは適用しない。
5. **「設定」画面（2列 Bento 設定）**：
   - 1日の区切り時刻（`00:00`〜`06:00`）とカラーテーマ（ライト / ダーク）、4段階サニタイズ動作テスト、クラウド同期とローカル DB 状態、Windows ゼロ WebView 常駐起動（タスクスケジューラ登録）。

---

### 7.4 極限省リソース描画ガイドライン（React WebView2 ＆ Jetpack Compose）

- **Windows（React + TypeScript）**：
  - 24時間ダイヤル・集中作業リング・先週ゴーストバー・14日スパークラインは単一インライン `<svg>` プリミティブで描画し、45度斜線ハッチはグローバル `<defs><pattern>` 1個を再利用する。常駐 `requestAnimationFrame` ループは一切回さない。
- **Android 17（Kotlin + Jetpack Compose）**：
  - Kotlin 2.x Compose Strong Skipping Mode を有効化し、全チャートは子 Composable を乱立させず、単一 `Spacer` の **`Modifier.drawWithCache`** 内で描画キャッシュし、フレーム中のヒープ割り当て **0 byte/frame** で描画する。

---

## 8. セキュリティ・プライバシー・3層スコープ分離認証

### 8.1 再発見（U03）を壊さないローカル保存前の4段階サニタイズ
すべての収集元はローカル DB（SQLite / IndexedDB）へ書き込む前に同一仕様のサニタイズを実行する。
1. **Step 0（基本浄化）**：Web は `https:` / `http:` のみ許可（`file:`, `chrome:`, `edge:`, `data:` 等は破棄）。`user:pass@` と `#fragment` を除去。Windows OS 側のブラウザプロセスタイトルはシークレット混入防止のため原則 `NULL` 省略とする。
2. **Step 1（3段階記録レベル：`drop` > `masked` > `full`）**：
   - `drop`：レコード非生成（パスワード管理、2FA、シークレット等）。
   - `masked`：URL を `https://{domain}/` に丸めパス・クエリ・タイトルを `NULL` 破棄（Webメール、チャット、金融・行政、IdPログイン、`localhost` 等。利用時間は正確に集計）。
   - `full`：Step 2・3 通過後の URL・タイトルを記録。
3. **Step 2（追跡パラメータ除去）**：`utm_*`, `fbclid`, `gclid`, `msclkid`, `_ga*`, `si` 等の広告・追跡キーのみをブラックリスト除去し、検索語 `?q=` や動画 ID `?v=` 等の有用な識別子は保持する。
4. **Step 3（認証・署名 URL・高エントロピー秘密値マスク）**：AWS/GCS/Azure 署名付き URL のクエリ一括破棄、`token`, `code`, `state`, `session*`, `password`, `api_key` 等および `/oauth/callback/*` パスのマスク、JWT・既知 API キー・メールアドレス・高エントロピー乱数文字列（32文字以上の16進数、または24文字以上・3文字種混在・シャノンエントロピー $H \ge 4.0$。標準 UUID や日本語検索語は保持）を `[REDACTED]` 置換する。

### 8.2 ネイティブアプリ対応のゼロトラスト3層認証

| 認証層 | 保持場所と保護機構 | 許可スコープ | セキュリティ効果 |
|---|---|---|---|
| **① 書込専用トークン**<br/>`pst_ing_<id>.<secret>` | ブラウザ拡張：`chrome.storage.local`（`sync` 禁止）<br/>Win：DPAPI / Android：Keystore | `POST /v1/ingest`<br/>`GET /v1/config/privacy-rules` | 単一 `source_id` 拘束。漏洩しても**過去ログの閲覧・検索は一切不可** |
| **② アプリ同期・閲覧資格情報**<br/>CF Access Service Token ＋ `pst_app_*` | Win Tauri：Credential Manager (DPAPI)<br/>Android 17：Hardware Keystore（拡張には非配布） | Cloudflare Access エッジ通過＋差分 Pull・過去検索・メタ更新・エクスポート | 未認証アクセスをエッジ遮断。端末紛失時は個別トークン失効可能 |
| **③ ソース管理時の追加認証** | Windows Hello / Android `BiometricPrompt` (Class 3) | 新規 Source 発行・失効 | ロック解除済み端末でも本人確認を行う |

---

## 9. クラウド選定・実測計画・将来の R2 アーカイブ

- **2〜4週間の実測計画**：普段どおり Windows Tauri アプリ・手動導入ブラウザ拡張・Android 17 アプリを運用し、① Windows 常駐 RAM（目標 8〜12MB）と UI 起動時間、② Android 17 追加電池消費と `MemoryLimiter` 終了ゼロ、③ D1 日次増加量と `rows_read` / `rows_written` を計測する。
- **長期保存の判定**：実測増加量が 0.1〜0.5 MB/日（10年 0.36〜1.8GB）なら D1 Free/Paid 継続、数 MB/日を超える場合は **R2 Parquet / Apache Iceberg アーカイブ**（最大24h区間制約による月初無分割格納、辞書非正規化書き出し＋孤立 `web_pages` GC、Basin SQL または DuckDB HTTP Range 読取）や AWS / Azure と比較決定する。

---

## 10. 実装ロードマップ・リポジトリ構成・手動導入規約

### 10.1 モノレポ構成とパッケージ管理規約（厳守）

- **Node.js / TypeScript**：**`pnpm` ワークスペース専用**（`npm` / `yarn` / `bun` 使用禁止）。
- **Python**（補助検証スクリプト等を作る場合）：**`uv` 専用**（`pip` / `poetry` / `conda` 使用禁止）。
- **ディレクトリ構成**：
  - `apps/windows/`：Tauri v2 ホスト（`src-tauri`）＋ React 19 / TypeScript 日本語 UI（`ui`）
  - `apps/android/`：Kotlin + Jetpack Compose + WorkManager + OkHttp。ビルド時の SDK 設定は [gradle.properties](../apps/android/gradle.properties) を参照。
  - `apps/browser-extension/`：Edge / Chrome MV3 拡張（ソースは `src/`、ビルド出力は `dist/`）
  - `services/api/`：Cloudflare Workers の API。D1 の SQL は `services/api/migrations/` に置き、Wrangler と API テストで共有する。
  - `crates/pastracker-core/`：OS 非依存 Rust コア（サニタイズ、SQLite、走査線集計、活動指標、Sans-I/O 同期）
  - `crates/pastracker-win-collector/`：Win32 イベントフック、UIPI、AUMID、Modern Standby、ネイティブトレイ
  - `crates/pastracker-nmhost/`：ブラウザ拡張と Windows 版をつなぐ Native Messaging ホスト
  - `crates/pastracker-android-ffi/`：UniFFI ＋ Direct `ByteBuffer` JNI バインディング（16KB ページアライン設定）
  - `packages/privacy-engine/`：TypeScript 版共通サニタイズエンジン（拡張・Workers 共有）
  - `contracts/`：JSON Schema および Rust / TS 共通サニタイズテストベクタ
  - `assets/logo/`：各アプリのアイコンに使うロゴの元画像
  - `docs/`：設計書と測定手順

### 10.2 段階的実装手順

| 段階 | 実装内容 | 完了条件 |
|---|---|---|
| **Phase 0** 共通契約・Rust コア | `pastracker-core`（サニタイズ・SQLite・走査線演算）＋ TS サニタイズ共通テスト | Rust / TS で全テストベクタ一致、1日分集計ベンチマーク < 1.5ms |
| **Phase 1** Cloudflare D1 基盤 | Workers（Ingest / Sync 分離）、D1 `WITHOUT ROWID` DDL、`batch_seq` 差分 Pull | 冪等 Ingest・差分 Pullが単体テスト通過 |
| **Phase 2** Windows Tauri v2 版 | Win32 収集＋ヘッドレス常駐（UI 閉鎖時 WebView2 Destroy）＋ React 全5画面 | 常駐時 `msedgewebview2.exe` 0個・RAM 20MB以下、UI 起動 〜200ms |
| **Phase 3** PC ブラウザ拡張 | 固定鍵 `"key"`、`pnpm` による unpacked + `.zip`/`.crx` 生成、履歴ページング回収、SPA 対策 | 自動登録機構ゼロ、ユーザー手動導入で表示時間と訪問履歴を分離記録 |
| **Phase 4** Android 17 ネイティブ版 | `targetSdk = 37`、16KB アライン Rust `.so`、ゼロ GC WorkManager 回収、Compose UI | 背景回収時の Compose 非ロード確認、Direct Boot / Hibernation 対策完了 |
| **Phase 5** 実測検証（2〜4週間） | PC＋ブラウザ＋Android 17 実運用計測、ActivityWatch との同一環境リソース比較 | 電池・CPU・RAM・D1 行数データが揃い長期クラウド構成を確定 |

### 10.3 各端末への手動導入・更新規約

- **Windows 版（Tauri v2）**　`pnpm build:windows` で拡張をビルドし、公開鍵に対応する ID を本体に埋め込む。NSIS は本体、Native Messaging ホスト、展開版拡張を既定で `%LOCALAPPDATA%\Programs\Pastracker` に配置する。Windows 起動時の自動起動は初回既定でオンとし、ファイル配置後に `--set-startup=on`（`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`）で登録する。チェックを外した場合は `--set-startup=off` で明示的無効を保存し、更新時は以前の選択を引き継ぐ。UIPI 対応の最上位特権タスクはアプリの設定画面から切り替えられる。初回のブラウザ連携はオフで、選択した場合に限り、ファイル配置後に `--register-browser` で登録する。更新時は以前のホストの登録先を確認し、有効なら同梱版の ID と新しい配置先で再登録する。アンインストール時はこのインストール先を参照するスタートアップ・タスク・ブラウザ連携の登録を解除し、利用履歴は保持する。
- **PC ブラウザ拡張**：リポジトリ直下で `pnpm build:browser` を実行し、開発者モード用ディレクトリ（`apps/browser-extension/dist/unpacked/`）とパッケージ（`.zip` / `.crx`）を出力する。**インストールおよび更新は必ずユーザーが手動でブラウザ上から実施する（レジストリやポリシーによる自動登録は一切行わない）**。
- **Android 17 版**：固定署名鍵で署名した 16KB アライン済みリリース APK を USB `adb install -r`（または本人限定 Google Play 内部テストトラック／手動導入）でインストールし、アプリ内ヘルスチェック画面から4つの OS 設定（利用状況アクセス・自動休止除外・バッテリー制限なし・バックグラウンド許可）を有効化する。

---

## 11. 検証項目一覧

| 検証領域 | 合格条件 |
|---|---|
| **Windows 省リソース常駐** | ウィンドウ閉鎖後に `msedgewebview2.exe` が完全に0プロセスとなり、常駐 RAM 20MB以下・平均 CPU 0.1%以下を維持すること |
| **Windows UI 高速起動・描画** | トレイクリックから約200ms前後で「今日」画面が初期描画され、`稼働時間帯 = スクリーンタイム + 離席・休憩` が 1ms 単位で一致すること |
| **Windows UIPI・UWP・S0 電源** | 管理者ウィンドウ切替で直前アプリの時間が伸びず、UWP アプリが個別識別され、Modern Standby 睡眠中が加算されないこと |
| **ブラウザ拡張（手動導入・両対応）** | unpacked と `.zip`/`.crx` で同一拡張 ID が維持され、自動登録コードが存在せず、`Win+L` ロックや SPA 遷移で区間・タイトルが正確なこと |
| **Android 17 `MemoryLimiter`・16KB** | `libpastracker_ffi.so` が 16KB アラインを満たし、WorkManager 実行時に Compose 非ロードかつ制限メモリ下で数日分回収が完走すること |
| **Android 17 保護機能・Direct Boot** | Play Protect（Dynamic Signal Monitoring）警告ゼロ、ECH/CT 標準通信成功、再起動直後の未ロック解除状態でクラッシュしないこと |
| **UI 忠実度・両OS一貫性** | Windows (React) と Android 17 (Compose) で日本語最適化タイポグラフィ（`tabular-nums`）、コバルト階層色、24hダイヤル、先週ゴーストバー、Bentoツリーマップ、14日スパークラインが統一デザインで動作すること |
| **プライバシー** | 一時停止中の履歴を再開後に遡って収集しないこと。記録対象外のアプリやサイトがサマリーに含まれないこと |

### 11.1 Windows 常駐時の測定

2026-12-13 に同一の Windows PC（16 論理 CPU）でリリースビルドを比較した。各回の計測には新しい一時プロファイルを使用し、クラウド接続先は未設定とした。起動または画面を閉じてから 5 秒待ち、続く 30 秒間の CPU 時間の差分と、その期間の終了時点の常駐プロセスの値を記録した。

| 状態 | ワーキングセット | プライベートバイト | スレッド数 | CPU 時間の差分 |
|---|---:|---:|---:|---:|
| 変更前のバックグラウンド起動 | 27.68 MiB | 5.36 MiB | 28 | 0 ms |
| 変更後のバックグラウンド起動 | 15.86 MiB | 2.42 MiB | 4 | 0 ms |
| 変更後の画面を閉じた後 | 16.45 MiB | 2.36 MiB | 2 | 0 ms |

画面を閉じた後にテスト用の UI と WebView2 のプロセスが残っていないことを確認した。別途 315 秒間測定したところ、5 分経過後のテスト用 DB に `win_foreground` の途中保存が 1 件あり、測定終了時のワーキングセットは 16.21 MiB、プライベートバイトは 2.45 MiB、スレッドは 5 本、CPU 時間の差分は 0 ms だった。

ワーキングセットは 20 MB 以下の目標を満たした。8〜12 MB の期待値には届いていない。CPU 時間の差分は計測の分解能に依存し、実際の処理時間がゼロとは限らない。実際のクラウド通信、長時間の操作を含む平均負荷は未測定。

再測定にはリポジトリ直下から PowerShell 7 で次を実行する。`-TestWindow` は実際に画面を開き、再起動時の重複防止、画面を閉じた後のプロセス解放、再表示、常駐側の終了に伴う画面終了を確認する。省略するとバックグラウンド起動だけを測定する。

```powershell
pnpm build:windows
./apps/windows/scripts/measure-resident.ps1 -TestWindow -Seconds 30
./apps/windows/scripts/measure-resident.ps1 -Seconds 315
```

---

## 15. プレリリース徹底最適化・拡張仕様（D1 + R2 二層保管・HLC 競合解決・Upsert-Supersede）

### 15.1 Cloudflare D1 ホット層 × R2 コールド層ハイブリッドアーキテクチャ
- **D1 ホット層（直近 `HOT_RETENTION_DAYS = 90` 日）**: `WITHOUT ROWID` クラスタ化主キー `(source_no, start_at, record_id)` によりセカンダリインデックスゼロで高速な範囲走査・増分プル・集計を提供する。`ingest_batches(min_ts, max_ts)` には各バッチの正確な主キー境界 `[min_start_at, max_start_at]` を記録し、`/v1/sync/pull` 時の冗長な過去 24 時間再走査を排除する。
- **R2 コールド層（90 日超の超長期保管）**: Cron および `/v1/admin/archive/run` により、月次パーティション単位で `v2/{stream_kind}/{YYYY-MM}/{manifest_id}.ndjson.gz`（Web Streams `CompressionStream("gzip")` + SHA-256 マニフェスト検証）へ移管する。遅延バックフィル到着時は既存 R2 オブジェクトとレコード ID 単位で Upsert-Supersede 統合し、1 パーティションあたり常に単一のアクティブマニフェストを維持したうえで、R2 `head()` 検証完了後にのみ D1 ホット行および孤立 `web_pages` 辞書をパージする。
- **透過的ハイブリッド検索・エクスポート**: `GET /v1/visits`（`source_no IN (...)` クラスタ化主キースキップシーク + R2 月次パーティション並列展開）および `POST /v1/export` により、ローカル 30 日キャッシュを超えた数年前の閲覧ページもシームレスに再発見できる。

### 15.2 セッション断片化を防ぐ Upsert-Supersede とクラッシュ復旧
- **開始時刻アンカー決定論的 ID**: セッションの `record_id` を終了時刻を含まない `UUIDv5(source_id, "session:{kind}:{entity_key}:{start_at}")` に統一。Windows 5 分タイマー、ブラウザ拡張 MV3 5 分アラーム、Android 17 64KB Direct `ByteBuffer` / 3 時間 WorkManager 境界では同一 `record_id` に対して `end_at = MAX(existing.end_at, excluded.end_at)`、`quality = MIN(existing.quality, excluded.quality)` で in-place 更新（Upsert-Supersede）を行う。
- **クラッシュ復旧 (`active_states`)**: Windows (`win_foreground`) および Android (`android_foreground`) の進行中セッションを軽量チェックポイント保存し、BSOD や電源断後の再起動時に `last_checkpoint_at` までの稼働（`quality = 1`）と再起動までの `unexpected_shutdown` `collection_gap`（`quality = 2`）を自動復元する。

### 15.3 マルチデバイス競合解決プロトコル（Priority Lattice × HLC）
- **メタデータ双方向同期 (`POST /v1/sync/push-meta` & `GET /v1/sync/pull`)**:
  - ローカル SQLite v9 の `pending_mutations` でオフライン編集を追跡する。カテゴリは `apps_meta` の `category_source`（手動 1、自動 0）と `updated_at` で競合を解決する。名前の編集と解除は `app_custom_names` の `name_updated_at` で独立して同期し、解除後も時刻を残す。
  - 共通 Rust コアの `AppNameResolver` が手動名、プリセット、端末で取得した名前、同期・履歴から復元した名前、短いファイル名等、「不明なアプリ」の順で解決する。`app_metadata_cache` は取得元と取得時刻を保持し、未取得の名前や内部キーで上書きしない。自動取得の暗号化データは `name_priority` が 1（取得済み）または 0（未取得）となる。表示用の代替名は保存しない。
  - 活動記録は `batch_seq`、メタデータは `meta_seq` を使って差分を取得する。どちらもサーバーが採番する。
