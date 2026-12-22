# Pastracker

## Windows と同じ PC のブラウザで使う

1. Windows インストーラーの最初の画面で **「ブラウザ連携を有効にする」** にチェックを入れてインストールします。後から Windows 版の「設定」→「ブラウザ連携」でも有効にできます。
2. Chrome では `chrome://extensions`、Edge では `edge://extensions` を開き、開発者モードを有効にします。「パッケージ化されていない拡張機能を読み込む」で、インストール先の **`browser-extension`** フォルダーを選びます。既定の場所は `%LOCALAPPDATA%\Programs\Pastracker\browser-extension` です。Windows 版の「ブラウザ連携」からパスをコピーできます。

拡張機能はプロファイルごとに追加してください。初回はこの PC の過去 24 時間分の閲覧履歴を取り込み、以降は自動で反映します。拡張機能 ID、URL、トークン、暗号化キーの入力は不要です。拡張のポップアップで「Windows 連携中」、Windows 版の「ブラウザ連携」で最終反映時刻と累計件数を確認できます。

接続できない間はブラウザに履歴を保留し、復旧後に再送します。すぐに試すには拡張の「今すぐローカル反映」を押します。Windows 版の「送信待ち」はクラウドへの送信待ち件数です。ほかの端末とも同期したい場合は Windows 版でクラウド同期を設定してください。

Windows 版を更新すると同梱ファイルも更新されます。ブラウザの拡張機能画面で再読み込みしてください。以前に別の開発用フォルダーを読み込んだ場合、そのフォルダーはインストーラーの更新対象外です。

### 1日の区切りとアプリの利用時間

Windows・Android ともに、1日の区切りは初期設定で **00:00** です。設定で変更した時刻は更新後も引き継ぎます。区切りをまたいで使ったアプリの利用時間は、区切りの前後に分けて日別に集計します。

「アプリ・サイト」の「アプリ単位」では、PC での閲覧時間を、そのサイトを開いていたブラウザにまとめます。Android の「すべて」には同期した PC のアプリも含まれます。スマートフォンの利用分だけを見たい場合は「Android」を選びます。

### Web履歴の数え方

同じブラウザプロファイルで、整理後のURLが同じ訪問が別ページを挟まず15分以内の間隔で続くと、拡張機能は最初の訪問を記録します。メモリセーバーによるタブ復帰やリロード（`transition: "reload"`）も、同じ論理日で30分以内に訪問済みのページであれば重複記録しません。別ページ・一時停止・日付の区切りを挟んだ通常遷移による再訪や、間隔を超えてから開いた場合は別の訪問として残ります。iframe の自動読み込みや直後のリダイレクト／SPA 書き換えによる通過 URL も除外します。PCの訪問と同期モバイルの訪問は区別します。閲覧時間は最前面に表示した区間から集計します。

- Amazon（`/dp/`・`/gp/product/`・言語プレフィックス付き商品ページ・検索結果）、Google 検索、Bing 検索、YouTube（`youtu.be` 短縮URL含む）、X / Twitter 投稿、楽天市場・Yahoo! ショッピングなどの参照・計測パラメーターとホスト表記揺れ（`www.` やモバイル版等）を記録前に正規化します。検索語・商品ID・販売条件・検索モードなどの意味のある条件は保持します。対象のサイトとパラメーターは[共通ルール](contracts/web-history-rules.json)で確認できます。
- 「Web履歴」では検索条件と基本タイトルが同じ連続したページ送り（10分以内、タイトル内の「2ページ目」「Page 2」等の表記差分も許容）を1行にまとめます。「開く」は最後に見たページに移動します。ページ数のボタンを押すと、各ページを開いたりURLをコピーしたりできます。ページ番号は検索・エクスポート用に保存します。タイムラインの訪問一覧やサイト詳細のページ別集計でも同じ重複排除・URL単位集約を適用します。
- 拡張機能の再インストールで連携元IDが変わっても、Windows と Worker が同じ訪問の再取り込みを照合します。更新は Windows 版をインストールしてから、拡張機能画面で既存の拡張機能を再読み込みしてください。D1 の追加マイグレーションはありません。

## クラウド同期のタイミング

クラウドを設定すると、Windows 版は画面を開いたとき、トレイから再表示したとき、最小化から復元したときに同期します。Android 版は起動時とバックグラウンドから戻ったときに同期します。先に端末内の履歴を表示し、受信後に画面を更新します。

- 同じ端末で直近 5 分以内に同期が成功していれば、開き直しても通信しません。手動・定期同期の成功も含みます。失敗後は自動での再試行を 1 分間控えます。「今すぐ同期」はこの待ち時間を省略できます。
- Windows 版は PC ロック時に未送信の履歴を送ります。スリープ直前にも残りがあれば、直近の送信から 5 分以内でも 1 回だけ送信を試みます。対象は PC の利用履歴と、すでに PC に取り込んだブラウザ履歴です。スリープを遅らせないため、送信が間に合わない場合があります。復帰から約 15 秒後に未送信分の送信と差分取得を行い、オフラインなら接続の回復を待ちます。
- 定期同期は Windows 版が 1 時間ごと（未送信が 200 件以上なら 15 分ごとの確認時にも実行）、Android 版が 6 時間ごとです。Android の実行時刻は通信状態やバッテリー残量、OS の省電力制御によって変わります。

## アプリのアイコンを同期する

Windows 版と Android 版の両方を更新し、各端末で「今すぐ同期」を実行します。最後に最初の端末でもう一度同期すると、相手側が送信した画像を受信できます。アプリ数が多い場合は複数回に分けて処理します。アプリごとに最新の画像を共有するので、過去の履歴やタイムラインにも同じ画像が反映されます。履歴の再送信は不要です。

Windows はアプリの登録情報や実行ファイル、Android は端末から参照できる起動用アイコンやアプリ本体の画像を使います。配布元にかかわらず取得を試み、プライバシー設定の除外対象は送信しません。最大 64 × 64 ピクセル、16 KiB 以内の PNG を端末で暗号化し、変更があった画像だけを送ります。取得できた画像は原則 7 日後、失敗した画像は 1 時間後から再確認の対象になります。

アプリ詳細（Windows では「技術情報」内）で取得・同期状態を確認できます。

- 記録した端末では「アイコンを再取得」を押し、続けて「今すぐ同期」を実行します。失敗した場合は理由を表示し、前回の画像を保持します。
- 相手側の端末では「アイコンを再同期」を押すと、通常の同期に加えて暗号化されたアプリ情報を再受信します。
- アンインストール済みで画像が残っていない場合や Android が参照を許可しない場合は、代替ロゴや頭文字を表示します。

## 履歴検索の時刻と利用時間

Windows・Android ともに、履歴検索の「今日」は設定した1日の区切りから始まります。「7日」「30日」「90日」は今日を含めて数えます。たとえば区切りが 04:00 の場合、12月10日 03:59 の「今日」は12月9日 04:00 から、12月10日 04:00 になると12月10日 04:00 からです。期間の開始をまたぐアプリの利用時間は、期間内の分だけを表示します。「全期間」には開始日の制限がありません。

Windows 版で履歴検索に失敗した場合は、「再試行」を押すと同じ条件でもう一度検索できます。

Windows・Android ともに、同じ端末で同じアプリを使った記録は、前回の終了から次の開始までが15分以内なら1行にまとめます（最初の開始から最長12時間まで）。Windows ではウィンドウタイトルも同じ場合に限ります。

たとえば、12:11:00から30秒、12:17:30から30秒使った場合、一覧には「12:11–12:18」「利用計 1分」と表示します。行を開くと、合計から除いた6分も確認できます。開始と終了が同じ分に収まる場合、時刻は1つだけ表示します。

Web の時刻はページを訪問した時点を示します。複数ページをまとめた行では、最初と最後の訪問時刻と、各ページを最前面に表示した時間の合計（閲覧計）を表示します。

## フォルダ構成

| フォルダ | 内容 |
|---|---|
| [apps/windows/](apps/windows/) | Windows アプリ。画面は [ui/](apps/windows/ui/)、Tauri ホストは [src-tauri/](apps/windows/src-tauri/) |
| [apps/android/](apps/android/) | Android アプリと Gradle プロジェクト |
| [apps/browser-extension/](apps/browser-extension/) | Chrome・Edge 向け拡張機能。編集するファイルは [src/](apps/browser-extension/src/) |
| [services/api/](services/api/) | Cloudflare Workers の API と [D1 マイグレーション](services/api/migrations/) |
| [crates/](crates/) | Rust の共通処理、OS 連携、Native Messaging ホスト |
| [packages/](packages/) | 拡張機能と API が共有する TypeScript ライブラリ |
| [contracts/](contracts/) | JSON Schema、プライバシールール、Rust と TypeScript 共通のテストデータ |
| [assets/logo/](assets/logo/) | ロゴの元画像 |
| [docs/](docs/) | [設計書](docs/personal-activity-logger-design-v0.1.md) |

## 開発の準備

以下のコマンドはリポジトリ直下から実行します。Windows 版の UI、拡張機能、API の依存関係は `pnpm install --frozen-lockfile` でまとめてインストールできます。フォルダ構成の変更を取り込んだときも再実行してください。

### ブラウザ拡張機能

既存の拡張機能 ID を引き継ぐ場合は、ビルド前に従来の署名鍵が `apps/browser-extension/.keys/extension.pem` にあることを確認してください。鍵は Git 管理外で、存在しない場合はビルド時に新規生成されます。

Windows では Node.js と pnpm を用意し、[apps/browser-extension/](apps/browser-extension/) にある BAT ファイルをダブルクリックします。初回ビルド時に依存関係が未導入なら pnpm でインストールし、ビルド完了後にエクスプローラーで `dist/` を開きます。

| BAT ファイル | 動作 |
|---|---|
| [package.bat](apps/browser-extension/package.bat) | 署名済みの CRX、配布用の ZIP、展開版の `dist/unpacked/` をまとめて作成 |
| [unpacked.bat](apps/browser-extension/unpacked.bat) | 展開版だけを作成。既存の CRX と ZIP は更新しません |
| [install.bat](apps/browser-extension/install.bat) | 作成済みの展開版の場所、拡張機能 ID、手動での導入手順を表示 |

コマンドラインからは `pnpm build:browser` で全形式、`pnpm --filter @pastracker/browser-extension build:unpacked` で展開版だけを作成できます。BAT ファイルに `--no-ui` を付けると、エクスプローラーを開かず、キー入力も待ちません。

Chrome・Edge ではローカルの CRX を直接インストールできない場合があります。展開版は次の手順で読み込めます。

1. `chrome://extensions` または `edge://extensions` で開発者モードを有効にします。
2. 「パッケージ化されていない拡張機能を読み込む」で **`apps/browser-extension/dist/unpacked/`** を指定します。読み込み後もこのフォルダは残してください。

同梱版と異なる署名鍵の拡張を使う場合は、Windows 版の「設定」→「ブラウザ連携」→「詳細設定」で `apps/browser-extension/dist/extension-id.txt` の ID を登録します。

### Windows アプリ

初回は Rust と Tauri v2 のビルド環境を用意し、リポジトリ直下で `pnpm install --frozen-lockfile` を実行します。

次のコマンドで拡張機能、UI、Windows アプリ本体、ブラウザ連携用ホストをビルドし、日本語の NSIS インストーラーを作成します。拡張の公開鍵から求めた ID を本体に埋め込むため、更新版でも同じ `apps/browser-extension/.keys/extension.pem` を使ってください。署名用の秘密鍵は同梱されません。

```powershell
pnpm build:windows
```

完了時にインストーラーの絶対パスが表示されます。配布するファイルは `Pastracker_<バージョン>_<アーキテクチャ>-setup.exe` の 1 本です。

出力先は Cargo のターゲットディレクトリ内の `release\bundle\nsis` です。`CARGO_TARGET_DIR` や Cargo の `build.target-dir` を設定している場合はその設定を使い、未設定の場合はリポジトリ直下の `target\release\bundle\nsis` に出力します。

インストール先の既定値は `%LOCALAPPDATA%\Programs\Pastracker` です。Windows 起動時の自動起動は初回既定でオンになっており、インストーラーの最初の画面やアプリの設定画面（外観・基本設定 / 常駐・自動起動）からいつでもオン・オフを切り替えられます。ブラウザ連携は初回はオフで、更新時には以前の選択を引き継ぎ、有効なら同梱版の ID で再登録します。アンインストール後も利用履歴は `%LOCALAPPDATA%\Pastracker` に残ります。

### API のローカル開発

1. [services/api/wrangler.toml.example](services/api/wrangler.toml.example) と [services/api/.dev.vars.example](services/api/.dev.vars.example) を同じフォルダ内の `wrangler.toml` と `.dev.vars` にそれぞれコピーし、設定値を入力します。既存の設定を移す場合は、`wrangler.toml` の D1 設定を `migrations_dir = "migrations"` に更新します。
2. `pnpm --filter @pastracker/api migrate:local` でローカルの D1 に SQL を適用します。
3. `pnpm --filter @pastracker/api dev` で Worker を起動します。

### 同期 API の更新

Windows は PC 本体とブラウザのログをまとめて `/v2/ingest` に送信し、Android は `/v1/ingest` に送信します。どちらも `/v1/sync/pull` で受信します。Worker の更新後は、アプリに設定したベース URL の `/health` で `service` が `pastracker-api`、`version` が `3.5` 以降（`bounded_sync: true`, `quota_guard: true`, `pairing: true`, `pairing_two_step: true`）であることを確認してください。

### 無料枠とアーカイブの更新手順

1. 既存の `services/api/wrangler.toml` の `[triggers]` を `crons = ["*/5 * * * *"]` に変更します。毎時00分は Analytics、6時間ごとの05分は端末の稼働確認、10分は退避開始の判定に使います。退避が残っていれば空いた回に1ファイルずつ進めます。待機中は原則として台帳の読み取りだけです。
2. 下記の既存 D1 の更新手順に従い、[0005_quota_guard.sql](services/api/migrations/0005_quota_guard.sql)、[0006_cpu_and_segments.sql](services/api/migrations/0006_cpu_and_segments.sql) まで適用してから Worker をデプロイします。旧バージョンの Worker にも既存テーブルはそのまま使えます。
3. 必要に応じて、Worker に `CF_ACCOUNT_ID` と、対象アカウントの Analytics 読み取り権限だけを付けた `CF_ANALYTICS_TOKEN` をシークレットとして設定します。トークンはリポジトリに保存しません。端末で登録したトークンは Worker に送られません。

```powershell
pnpm --filter @pastracker/api exec wrangler secret put CF_ACCOUNT_ID
pnpm --filter @pastracker/api exec wrangler secret put CF_ANALYTICS_TOKEN
```

4. 更新した端末で「今すぐ同期」を実行します。右上の無料枠表示から、同期時の容量、退避待ちの日数、最終退避と失敗理由を確認できます。アカウント全体の書き込み行数を表示するには、端末の「Cloudflare 無料枠」で Analytics を設定します。DB が複数ある場合は対象の D1 Database ID も指定します。

#### 表示と保護の基準

- Windows は容量と日次書き込み、Android は通常は容量を表示します。警告時には読み取り、R2、Workers や退避失敗も対象です。端末では同期時と詳細表示時にキャッシュを利用します。2時間以上前の測定値やリセット前の書き込みは現在値として扱いません。時刻は日本時間です。
- D1 の保持期間は通常90日です。直近の日次増加量から2日先を見積もり、400 / 425 / 450 / 465 / 480 MB でそれぞれ60 / 30 / 14 / 7 / 3日に短縮します。退避の開始判定は通常6時間ごと、400 MB から3時間ごと、450 MB から毎時です。R2 への保存後に SHA-256 を照合し、同時更新があれば D1 の削除を取り消します。
- 日次書き込みは、同期や退避の前に予算を確保し、実行後の D1 メタデータで補正します。7万行から一部の時刻更新を省略、8.5万行から設定・アイコンの送信と通常の保守を保留、9.5万行から履歴送信の間隔を延ばします。予約が9.9万行を超える場合は管理用の余裕を残して HTTP 429 を返します。端末は未確認の履歴を残し、保留期限後の次回同期で再送します。日次リセットは午前9時です。
- Worker の Analytics 設定がある場合、毎時アカウント全体の利用量で補正します。R2 は既定で 9 GB、月90万回の Class A、月900万回の Class B で新しい退避を保留します。設定後に初回の取得ができない場合や、最後の取得から8時間を超えた場合も退避を保留します。
- 退避は同じ日を複数ファイルに分けられます。1回の定期実行では原則64件・約48 KiBまでの新規データを処理し、定期実行のCPU時間のP99が8.5 ms以上なら24件・約24 KiB、CPU超過エラーがあれば5件・約8 KiBに縮小します。既存ファイルとの統合や単独の大きなレコードは目安を超える場合があります。処理中の日付はUTCで表示します。
- Worker のシークレットを両方省略した場合、サーバー側はこの Worker の見積もりとアーカイブ台帳の容量・PUT 回数だけを利用します。他のアプリの利用、集計の遅延、急な増加を完全には反映できません。保護機能は無料枠内での動作や無課金を保証しません。

#### Worker のCPU時間と同期件数

- Windows・Androidの右上の無料枠表示を開くと、過去24時間のHTTPと定期実行のCPU時間（P50・P95・P99）、CPU超過エラー数、推奨送信件数を確認できます。更新直後の集計には旧版も含まれます。標準のWorker名を変更した場合は `CF_WORKER_SCRIPT_NAME` を実際の名前に合わせてください。
- Windows、Android、拡張機能の直接送信は、初回と5分以上間が空いた直後に最大5件で始めます。Windowsは上限が10件以下なら送信元ごとにリクエストを分けます。スリープ直前は送信機会が1回に限られるため、複数の送信元をまとめます。2回目以降はWorkerの推奨値（通常20件、軽負荷で40件、HTTPのP95が8 ms以上またはP99が10 ms以上で10件、高負荷継続時やCPU超過エラー発生時は5件）を使います。過去分の一括送信は最大10件、暗号化した履歴は1回約32 KiBを目安にします。アイコンは1回3個・約30 KiBまでです。
- 履歴送信でエラー1102を受けた場合、書き込み用の認証で `/v1/ingest/check` に問い合わせます。未登録と確認できた分だけ小分けにして再送し、1時間は最大5件に抑えます。確認できない場合は元のバッチIDを保ちます。
- 新版のアプリは `paged=1` で受信し、履歴は1回最大20件（容量情報を含む回は最大5件）、設定類は最大4件に分けます。受信結果と再開位置は同じトランザクションで保存します。旧アプリは従来の方式で動作するため、分割を有効にするには各端末を更新してください。

本番で経路ごとのCPU時間を2分間調べる場合は、Wranglerのログ閲覧権限がある環境で次を実行します。出力はUTC時刻、既知の経路名、実行結果、CPU時間だけです。リアルタイムのログには取りこぼしがあり得るため、集計にはAnalyticsを使います。

```powershell
pnpm --filter @pastracker/api cpu:watch 120
```

`pnpm --filter @pastracker/api test:worker` で、ローカルのWorker・D1・R2を使って同一時刻のレコードの分割受信、再送、暗号文の一致、分割退避を検証できます。

### 新しい端末の追加・ペアリング（二段階承認・QRコード / 1行コード）

1 台目の端末をクラウド同期に接続したあとは、設定画面の **「クラウド同期」** からトークンや E2EE マスターキーを手入力せずに新しい端末を追加できます。いずれの方式でも **表示側または登録済み端末で「端末名＋6桁の確認番号」を照合して「承認」を押すまで、トークンも E2EE マスターキーも一切発行・送信されません**（承認後に X25519 で端末間直接暗号化して受け渡します）。

- **登録済み Windows PC → 新規 Android スマホ**: Windows 側で「新しい端末を追加（QR / コード発行）」を開き、Android 側の「QRコードをスキャンして連携」で読み取ります。Windows 側に端末名と 6 桁確認番号が表示されるので、スマホ画面の番号と一致することを確認して「承認して同期を開始」を押します。
- **登録済み Android スマホ → カメラなし Windows PC**:
  - 共有手段（Quick Share やチャット等）がある場合：Android 側で「新端末を追加（QR表示）」→「共有… / コピー」で 1 行コードを送り、Windows 側の「ペアリングコードを貼り付け」でリクエスト送信 → Android 側で確認番号を照合して承認します（文字入力不要）。
  - 共有手段がない場合：Windows 側で「PC に QR を表示（カメラなし PC 向け）」を開いて Workers API URL のみを入力し、登録済み Android 側の「PC画面のQRをスキャン承認」で読み取って確認番号を照合・承認します。
- **登録済み Android スマホ → Web カメラ付き PC / 別 Android・PC → PC**: QR スキャン、QR スクリーンショット画像の貼付・ドロップ、または 1 行ペアリングコードの貼付後に、表示元端末で 6 桁確認番号を承認して連携します。
- **端末ごとの連携解除**: ペアリングされた端末ごとに専用の `pst_ing_*` / `pst_app_*` を発行するため、設定画面の「登録済み端末一覧・連携解除」から紛失・買い替え端末のトークンのみを即座に失効できます（過去の履歴データは保持されます）。

旧プレリリース版と現行版で `0001_init.sql` の内容が異なります。D1 の適用履歴はファイル名で管理されるため、旧版では追加の移行が一度だけ必要です。次のコマンドで対象データベースを判定できます。

```powershell
pnpm --filter @pastracker/api exec wrangler d1 execute pastracker-db --remote --command "SELECT name FROM sqlite_master WHERE name IN ('ingest_batches', 'cloud_storage_state')"
```

- `cloud_storage_state` があれば現行形式です。新規作成時と同様に通常のマイグレーションだけで更新できます。
- `ingest_batches` だけがあれば旧形式です。復元用ブックマークを控えてから、[旧版専用 SQL](services/api/upgrades/legacy-0001.sql) を一括適用してください。旧 R2 アーカイブがある場合や ID が小文字の UUID 形式でない場合は、移行を中止して元の状態に戻します。

```powershell
# 旧形式の場合だけ実行
pnpm --filter @pastracker/api exec wrangler d1 time-travel info pastracker-db
pnpm --filter @pastracker/api exec wrangler d1 execute pastracker-db --remote --file=upgrades/legacy-0001.sql
```

通常の更新では、D1 の変更を適用してから Worker をデプロイします。各コマンドの成功を確認して次に進んでください。

```powershell
pnpm --filter @pastracker/api exec wrangler d1 migrations apply pastracker-db --remote
pnpm --filter @pastracker/api exec wrangler deploy --keep-vars
```

更新後に Windows → Android → Windows の順で同期し、両端末の「最終受信」と「送信待ち」を確認します。受信件数は前回からの差分です。端末に表示するデバイスの絞り込みは「すべて」にしてください。

## Android APK のビルド

### GitHub Actions でビルド

GitHub の **Actions → Build Android APK → Run workflow** で対象ブランチと **APK build type** を選んで実行します。このワークフローは手動でのみ起動します。

- **`debug`** は実行結果の **Artifacts → pastracker-android-debug** にデバッグ署名済みの `app-debug.apk` を格納します。
- **`release`** は GitHub の **Releases** に `android-v<バージョン名>` タグで公開します。**Assets** の `pastracker-android-v<バージョン名>.apk` は配布用の鍵で署名済みです。ダウンロードした APK を端末で開いてインストールできます。既存のデバッグ版には署名が異なるため上書きできません。

リリース APK のバージョン名は `0.1.<ワークフローの実行番号>`、内部バージョン番号（`versionCode`）は実行番号に 1 を足した値です。実行番号はデバッグビルドでも進み、同じ実行を再実行すると同じ番号を使います。

配布用の鍵は GitHub Actions のシークレット（**Settings → Secrets and variables → Actions**）で管理します。

- `ANDROID_RELEASE_KEYSTORE_BASE64`: エイリアス `pastracker-release` を含む PKCS#12 キーストアの Base64 表現
- `ANDROID_RELEASE_KEYSTORE_PASSWORD`: キーストアと鍵に共通のパスワード

リリース版を上書き更新できるよう、同じ鍵を使い続けます。初回のみローカルでキーストアを作成し、Base64 文字列をシークレットへ登録します（`.p12` ファイル自体はリポジトリへコミットしません）。

```powershell
keytool -genkeypair -v `
  -storetype PKCS12 `
  -keystore pastracker-release.p12 `
  -alias pastracker-release `
  -keyalg RSA -keysize 4096 -validity 10000

[Convert]::ToBase64String([IO.File]::ReadAllBytes('pastracker-release.p12')) | Set-Clipboard
```

### Windows でローカルビルド

Windows 上でビルドするには、Rust (`aarch64-linux-android` ターゲット追加済み)、JDK 17、Android SDK Platform 35、Android SDK Build-Tools 36.0.0、Android NDK `28.2.13676358` を用意し、`ANDROID_HOME` と `JAVA_HOME` を設定します。

```powershell
rustup target add aarch64-linux-android

# Rust ネイティブライブラリ (libpastracker_ffi.so) をビルドして jniLibs へ配置
.\apps\android\scripts\build-rust-jni.ps1

# Gradle Wrapper でデバッグ APK をビルド
Push-Location apps\android
try {
    .\gradlew.bat --no-daemon :app:assembleDebug
} finally {
    Pop-Location
}
```

APK の出力先は `apps/android/app/build/outputs/apk/debug/app-debug.apk` です。
