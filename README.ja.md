# muse-notify-relay

[English](./README.md) | [日本語](./README.ja.md) | [使い方ガイド (EN/JA)](./USAGE.md)

T3 Code などのコーディングエージェント実行レーン（Codex / Claude / Antigravity / OpenCode 等）が **完了・停止・失敗** したことを独立照合したうえで、[Meta Muse Gadget SDK](https://github.com/meta/muse-gadget-sdk) 経由で Muse の専用サイドチャットへプッシュ通知する、macOS 向けの単体リレーツールです。

---

## 解決する問題（なぜ作ったか）

**「Muse → Codex（等の実行レーン）へ作業を投げることはできるのに、逆向きの通知経路がないため、終わったタスクを放置しがちになる」** —— この非対称性を埋めるのが `muse-notify-relay` の目的です。

エージェントへ依頼を出したあと、完了・停止・失敗を Muse 側へ自動で戻す仕組みがないと、人間が手動で見に行くまで完了済みタスクが放置されてしまいます。本ツールは、**「レーン終了 → 公開 `t3` CLI と成果物の独立照合 → Muse Gadget SDK 経由で Muse へ定型プッシュ通知」** という逆向きの安全な戻り経路を提供します。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/problem-solution-ja-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/problem-solution-ja-light.svg" />
    <img alt="導入前と導入後の比較図：片方向発注のみでは完了タスクが放置されがちだが、muse-notify-relay 導入後は独立照合つきの定型プッシュ通知で安全に Muse へ戻る" src="./docs/assets/problem-solution-ja-light.svg" width="100%" />
  </picture>
</p>

- **clone してすぐ使える同梱構成**：レーン用スキル（`skills/lane-completion-notify`）、発注・待機ラッパー、macOS Keychain ヘルパー、CoreBluetooth ペアリング補助、LaunchAgent 導入スクリプト、設定・環境変数サンプルをすべて同梱しています。利用者が別途用意するのは **Muse Gadget SDK トークンの発行** と **初回 BLE ペアリング** だけです。
- **独立照合＆定型通知のみ**：実行レーンには SDK トークンも自由文送信手段も渡しません。`t3 thread show --json` と `PROGRESS.md`／成果物を独立照合し、**T3 スレッドの真の終端状態**（`completed` / `failed` / `errored` / `cancelled` / `interrupted` / `stopped`。`running`・`waiting` 等の非終端状態では発火せず保留）に達したイベントだけを、`[MUSE-RELAY-EVENT] ref=<id> status=<完了|証拠未確認|停止|失敗>` を先頭行とする定型文で**発注時に台帳登録した発注元サイドチャット（`originSessionId`）へ直接配達**します（未登録時は設定済みの固定 UUID サイドチャットへフォールバック）。
- **BLE は初回登録のみ、通常は WSS で Muse VM へ直結**：初回ペアリング（`MG-mac`／`macOS-Network`）が終わると BLE 待受は終了し、以降は Mac 上の常駐サービスがインターネット経由（WSS 上の Noise 接続）で Muse VM へ直接接続します。実機での初回 BLE ペアリング・外向き WSS 接続・直接配達／フォールバック配達は実証済みです（※外出先携帯回線・画面ロック中のプッシュ通知および長時間放置後の再接続は「[検証状況・未検証事項](#検証状況未検証事項)」を参照）。

---

## 仕組み（アーキテクチャと通信の流れ）

### 1. 初回登録（1 回のみ・BLE）

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/initial-ble-ja-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/initial-ble-ja-light.svg" />
    <img alt="初回登録フロー：Mac と Muse アプリ間で 1 回だけ CoreBluetooth GATT ペアリングを行い pairing.json をローカル保存したのち、BLE 待受を終了して外向き WSS 直結へ切り替える" src="./docs/assets/initial-ble-ja-light.svg" width="100%" />
  </picture>
</p>

### 2. 通常運用（Mac → 外向き WSS → Muse VM）

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/normal-wss-ja-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/normal-wss-ja-light.svg" />
    <img alt="通常運用フロー：鍵なしの T3 実行レーンがメタデータを独立照合レイヤーへ提出し、検証済み eventRefId のみを限定 Unix ソケット経由で Keychain ヘルパー・HealthOnlyExecutor 付きの常駐サービスへ渡し、外向き WSS で Muse VM へ定型通知する" src="./docs/assets/normal-wss-ja-light.svg" width="100%" />
  </picture>
</p>

---

## 同梱物

| コンポーネント | パス | 役割 |
|---|---|---|
| 統合 CLI | [`bin/muse-relay`](./bin/muse-relay) | `setup` / `status` / `token` / `pair` / `test-ble` / `verify` / `install` / `uninstall` 等 |
| レーン専用 CLI | [`bin/lane-notify`](./bin/lane-notify) | 実行レーンに公開する `submit` 専用インターフェース |
| 照合・復旧 CLI | [`bin/t3-lane-relay`](./bin/t3-lane-relay) | `show` / `list-pending` / `reconcile` / `mark-inspected` / `confirm-undelivered` |
| 発注・待機ラッパー | [`scripts/t3-dispatch.sh`](./scripts/t3-dispatch.sh), [`bin/t3-dispatch-watch`](./bin/t3-dispatch-watch) | 標準発注ラッパー（`t3 thread start\|send` → `register-dispatch` → 単発デタッチウォッチャー起動を一括実行） |
| レーン共通スキル | [`skills/lane-completion-notify/SKILL.md`](./skills/lane-completion-notify/SKILL.md) | 完了・停止・失敗時の `PROGRESS.md` 確定→`lane-notify submit` 手順 |
| Keychain ヘルパー | [`swift/MuseRelayKeychainHelper.swift`](./swift/MuseRelayKeychainHelper.swift) | 自己専用 ACL 付き Keychain 保管＆匿名パイプ FD 起動（値ダンプ系コマンドなし） |
| BLE ペアリング補助 | [`swift/MuseBLEBridge.swift`](./swift/MuseBLEBridge.swift) | macOS CoreBluetooth GATT ペリフェラル実装（初回登録用） |
| 導入・常駐スクリプト | [`scripts/install.sh`](./scripts/install.sh), [`scripts/install-launchd.sh`](./scripts/install-launchd.sh), [`scripts/install-reconcile-launchd.sh`](./scripts/install-reconcile-launchd.sh), [`scripts/uninstall-launchd.sh`](./scripts/uninstall-launchd.sh) | `.venv` 構築、Swift アプリビルド、CLI／スキルリンク、常駐リレー＆定期 `reconcile` LaunchAgent 登録・解除 |
| 設定・env サンプル | [`config.example.json`](./config.example.json), [`examples/muse.env.example`](./examples/muse.env.example) | 非秘密設定の既定値と任意環境変数上書きのテンプレート |

---

## 前提条件

- **macOS**（Apple Silicon / Intel、Bluetooth LE・Keychain・`launchd` 利用。`xcode-select --install` で `swiftc` が使えること）
- **Node.js 22 以上**（外部 npm 依存ゼロ、標準ライブラリのみ使用）
- **`uv`**（[Astral uv](https://docs.astral.sh/uv/)、`meta/muse-gadget-sdk` 用の `.venv` 構築に使用）
- **T3 Code（公開 `t3` CLI）**（`PATH` に通っているか、`T3_BIN` または `notifyRelay.t3Bin` で指定）
- **Muse アカウント** と **Muse Gadget SDK トークン**（`mgst_...`、48 文字）
- **初回ペアリング用の Muse アプリ端末**（iPhone 等。公式 SDK 手順は iOS / Android 対応。iPad 版での動作は未検証）

---

## クイックスタート

### 1. リポジトリを取得

```bash
git clone https://github.com/nyanko3141592/muse-notify-relay.git
cd muse-notify-relay
```

### 2. インストール＋初回セットアップ（まとめて実行する場合）

```bash
bash scripts/install.sh --setup
```

または、インストールと対話セットアップを分けて実行することもできます：

```bash
# 2a. インストール（.venv 構築・Swift アプリビルド・CLI/スキルリンク・LaunchAgent 起動）
bash scripts/install.sh

# ~/.local/bin が PATH に未登録の場合は追加（または ./bin/muse-relay を使用）
export PATH="$HOME/.local/bin:$PATH"

# 2b. 初回セットアップ（トークン登録 → LaunchAgent 反映 → BLE ペアリング → 疎通検証）
muse-relay setup
```

> 専用サイドチャットの UUID を自動生成せず既存の Muse サイドチャット UUID 等を指定したい場合（`~/.muse-relay/config.json` に永続保存）：
> ```bash
> muse-relay setup --notify-session "<side-chat-uuid>"
> ```
> ペアリングのみ先に行い、テスト送信を行わない場合：
> ```bash
> muse-relay setup --skip-verify
> ```

### 3. 対話セットアップ中に行う 2 つのユーザー操作

1. **SDK トークンの登録（1 回のみ）**
   - `https://gadgets.muse.ai/settings/sdk-tokens` で `mgst_...` トークンを発行し、非表示プロンプトへ貼り付けます。
   - 既定で macOS Keychain（`local.muse-notify-relay.sdk-token`、自己専用 ACL）へ永続保存されます。既に登録済みなら自動スキップされます。
2. **初回 BLE ペアリング（1 回のみ）**
   - macOS の Bluetooth 許可ダイアログ（`MuseBLEPair`）が出たら **許可** をクリックします（出ない場合は *システム設定 > プライバシーとセキュリティ > Bluetooth* で `MuseBLEPair` を有効化）。
   - Muse アプリで **設定 (Settings) > デバイス (Devices) > デベロッパーモード (Developer mode) > コミュニティデバイスを許可 (Allow community devices) → デバイスを追加 (Add Device)** を開き、**`MG-mac`** を選択します。
   - [Meta 公式 SDK の macOS 向け実装](https://github.com/meta/muse-gadget-sdk/pull/702)では、サービス UUID と名前を BLE 広告の上限 31 バイトに収めるため、この短い名前を使います。
   - 接続中のまま進まない場合は、競合する BLE スキャナアプリ（nRF Connect 等）を完全終了し、iPhone の Bluetooth を **OFF → ON** にしてから再度 `MG-mac` を選択する手順で停滞が解消した観測例があります（※2026-12-29 の実機ペアリング時に観測された順序であり、因果関係は未断定です）。
   - Wi-Fi 選択画面では **`macOS-Network`** を選択します。パスワード欄はダミー入力で通過できます（パスワード検証は行われず、Mac 本体のネットワーク接続を使用します）。
   - ペアリング完了と同時に BLE 待受が終了し、LaunchAgent が再読込されて Muse VM へ外向き WSS 接続します。

### 4. 動作確認

```bash
# 稼働状態・Keychain トークン・ペアリング・接続状態を確認
muse-relay status

# ペアリング前でも実行できる 7 項目の前段チェック
muse-relay verify

# ペアリング完了後のライブ疎通チェック（本番台帳に検証記録を残し、定型通知を 1 件送信・重複抑止・reconcile を確認）
muse-relay verify --live
```

---

## Decision API

`t3-dispatch` は新規・追加発注の直前にローカルで照合します。シロによる制作、DeepSeek 系への顧客案件の混入、本人確認を照合できない送信・購入・削除・公開指示は `decision_blocked` で停止します。代替先や禁止事項の不足、助言障害は警告して続行します。`checkId` で `~/.muse-relay/logs/decision-checks.jsonl` を照合できます。[判定範囲と対処](./docs/decision-advice.md)

発注前にシロが依頼要旨と決定した方針を渡すと、独立した Node.js CLI が todo を JSON で返します。リポジトリ直下で `bin/decision-api --stdin < examples/decision-request.json` を実行できます。インストール後のコマンド名は `decision-api` です。シロが内容を確認してから `t3-dispatch` で選択したレーンに発注します。[使い方と履歴](./USAGE.md#decision-api-発注前の手順)

送信可能な区分と明示許可がある SSH 以外の実行時のみ、入力の2項目を `~/.local/bin/gemini-api` 経由で Gemini に送信します。待受ポートは開きません。許可のない入力は保存せず、生成に失敗した場合はテンプレートを使用した理由を返します。破損した履歴は `list` で警告し、他の履歴は表示します。

## 日常の使い方

> 運用全体の詳細（カバレッジ制約・状態分類ルール・発注元サイドチャット直接配達・トラブル対応）は **[`USAGE.md`](./USAGE.md)** を参照してください。

### 1. オーケストレーター側：標準発注ラッパー（必須）＋単発ウォッチャー起動

発注時は `--origin-session-id` に依頼元チャットの UUID を渡します。定期発注では予約時にその UUID を保存するか、`--origin-from-run-id "<依頼元のrun_id>"` で指定した台帳の1件から引き継ぎます。プロジェクト名や直近のチャットからは推測しません。未指定・形式不正・固定フォールバック UUID は T3 起動前に拒否します。手動の `register-dispatch` は依頼元 UUID が必須です。合成ラン `verify-live` は `fallback_session` 専用です。

作業フォルダ外の証拠は `--progress` または `--artifact` に絶対パスで登録します。登録時の正規化済みパスだけが対象で、同じフォルダの別ファイルやリンク先の差し替えは認めません。更新時刻は発注から T3 終了まで（前後1秒の許容、終了時刻が取得できる場合に上限を適用）です。T3 が完了しても証拠不足なら `証拠未確認` として再照合を続け、検証済みの完了には数えません。更新後は中継サービスを再起動してください。

**発注・復旧時の注意点**

- 新規発注は依頼元 UUID が必須です。固定宛先は検証プローブと依頼元のない旧台帳用です。run ID の重複登録や古い ordinal への巻き戻しを拒否します。T3 の識別情報が欠落・矛盾した場合は照合を保留します。
- 証拠の相対パスは作業フォルダ基準です。進捗ファイルは登録先を優先します。候補として提出した成果物を含め、作業フォルダ内にも外部と同じ更新時刻の条件を適用します。完了確定時に未送信の「証拠未確認」は `superseded_evidence` になり、以後のファイル削除で完了を取り消しません。
- サービスは送信直前に台帳に送信中の記録を残します。応答不明なら履歴を確認してください。ソケット不通・未接続・キュー満杯は `deferrals` に数え、送信枠を消費しません。復旧後はウォッチャーまたは定期巡回が期限到来分を順次配達します。
- 通常検証では通知しません。事前検査が失敗するとライブ送信も止まります。`--live` 成功時は識別表示付きのプローブ1件が台帳に残ります。定期巡回ではプローブを再送しません。

**すべての通知は台帳登録が前提**です。生の `t3 thread start|send` で未登録のまま起動したスレッドは `reconcile` の巡回対象外となり、`lane-notify submit` でも拒否されます。発注時は必ず [`scripts/t3-dispatch.sh`](./scripts/t3-dispatch.sh)（`~/.local/bin/t3-dispatch`）経由で `run_id`・`--origin`・`--origin-session-id`（発注元サイドチャットの UUID。起動前に必須チェック）・`--progress`・`--artifact` の台帳登録とウォッチャー起動を一括実行します：

```bash
t3-dispatch start \
  --project "/path/to/workspace" \
  --prompt "実装内容..." \
  --provider "claudeAgent" \
  --origin "side-chat:<元の依頼先チャット名>" \
  --origin-session-id "<発注元サイドチャットのUUID>" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/REPORT.md" \
  --revision "r1"
```

単発ウォッチャーと `reconcile` は、追跡中の同一スレッドで T3 の run ordinal が増えると、担当プロバイダー・モデルを照合し、旧 run を superseded にします。発注日時・証拠条件・宛先は引き継ぎます。別の後続登録や終端イベントがある場合、またはレーンの自己申告だけでは切り替えません。後続の ordinal が登録済みなら、旧世代の配達履歴と再送対象を保持したまま、定期巡回での旧世代への T3 照会を省きます。`t3-lane-relay show <eventRefId>` の `dispatchSnapshot` で `threadId`・`runId`・`continuedFrom`・`originChannel` を確認できます。

サービスは台帳にない参照や照合不一致を `unverified_ledger_event` で拒否します。固定セッションを使えるのは発注元 UUID のない照合済みの旧登録やライブ検証などに限ります。`verify --live` は合成スレッドを使い、`originChannel=verify-live` として台帳に記録します。検証用ファイルは一時保存です。他の案件を送信しないよう巡回確認は dry-run で行います。

- 既存スレッドへの追加発注は `t3-dispatch send --thread-id "<id>" --work-dir "/path/to/workspace" --origin-session-id "<uuid>" --prompt "..."` を使用します。
- 単発ウォッチャーは `running`・`waiting` 等の非終端状態をそのまま継続待機し、対象ランが真の終端状態（`completed` / `failed` / `cancelled` 等）に達した時点（または新版へ置き換えられた時点）で終了します。取りこぼしや 4 時間超のランは **10 分間隔の定期 `reconcile` LaunchAgent**（`local.muse-notify-relay.reconcile`、`scripts/install-reconcile-launchd.sh`）が回収します。
- 定期ジョブは `t3-lane-relay reconcile --ensure-service` を実行します。登録済みサービスの終了時は `KeepAlive=true` で再起動します。巡回時には配達前に GUI ドメインとソケットの `status` 応答を確認し、未ロードなら `bootstrap`、無応答が続けば `kickstart -k` で復旧します。`~/.muse-relay/logs/reconcile.log` の `serviceHealth.state` と台帳の `serviceRecoveries`（復旧・失敗の直近100件）で結果を確認できます。

### 2. 実行レーン側：完了・停止・失敗の候補提出

インストール時にエージェントのスキルディレクトリへリンクされた [`skills/lane-completion-notify/SKILL.md`](./skills/lane-completion-notify/SKILL.md) に従い、`PROGRESS.md` を確定したあとで 1 回だけ実行します。

```bash
lane-notify submit \
  --task-id "task-001" \
  --thread-id "mcp:..." \
  --run-id "run:..." \
  --status completed \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/REPORT.md" \
  --revision "r1"
```

### 3. 受信側（Muse アシスタント）：検証済み証跡の照会と検収

受信側は従来どおり先頭行を解析できます。2行目にタスクIDと元の終了時刻（UTC）を表示します。終了から600秒以上経過した通知の例です。

```text
[MUSE-RELAY-EVENT] ref=evt-20261229010000-123456789abc status=完了
task=phase-2 completedAt=2026-12-29T01:00:00Z 【遅延配達】
```

CLI が終了時刻を返さない場合、ローカル T3 の `$T3CODE_HOME/userdata/statev2.sqlite`（既定のホームは `~/.t3`）からスレッドIDと実行IDが一致する `completed_at` だけを読み取り専用で参照します。取得できなければ台帳での初回確認時刻を `observedAt` として示し、そこからの経過時間で遅延を判定します。時刻は配達可否の判定には使いません。`【検証プローブ】 provider=verify-probe` は疎通確認です。プローブと復旧通知は検収不要です。

自動復旧に成功すると固定セッションに `[MUSE-RELAY-RECOVERY]` が1件届きます。`reason` は未ロード（unloaded）または無応答（socket_unresponsive）、`actions` は復旧手段、`recoveredAt` は復旧時刻です。同時巡回の復旧処理は直列化します。復旧用ソケット要求は `op=send_recovery` と台帳で送信待ちの `recoveryId` だけを受け付けます。未接続なら次回巡回へ持ち越し、送信結果不明（`send_unknown`）なら自動再送しません。配達状態は `serviceRecoveries[].notice` で確認できます。

発注元サイドチャット（`originSessionId` 未登録時は固定フォールバックセッション）に `[MUSE-RELAY-EVENT] ref=evt-... status=完了` が届いたら、参照 ID で証跡を確認し検収を記録します。

```bash
t3-lane-relay show evt-20261225...
t3-lane-relay mark-inspected evt-20261225... --note "verified"
```

### 4. 定期監視（Watchdog）による取りこぼし回収

```bash
# 未完了ランの再照合と期限到来・上限未満イベントの再送
t3-lane-relay reconcile

# 状態を変更せず点検のみ行う
t3-lane-relay reconcile --dry-run
```

> 再送回数上限に達したイベント（`pending_watchdog_recovery`）や応答タイムアウトによる受理不明イベント（`send_unknown`）は自動再送されません。`t3-lane-relay list-pending` で一覧を確認し、どちらも未着と確認できた場合のみ `t3-lane-relay confirm-undelivered <eventRefId>` で 1 回だけ再送を許可します。

---

## 設定リファレンス

設定ファイルはリポジトリ外の `~/.muse-relay/config.json` に置くと、再インストールや再起動でも保持されます。読み込み・マージ優先順位は次のとおりです：

1. [`config.example.json`](./config.example.json)（既定値）
2. `~/.muse-relay/config.json`（永続ユーザー設定・推奨）
3. `config.local.json`（任意のリポジトリ内ローカル上書き・`.gitignore` 対象）
4. `MUSE_RELAY_CONFIG` で指定した JSON ファイル
5. 下表の環境変数

| 設定キー | 環境変数 | 既定値 | 説明 |
|---|---|---|---|
| `displayName` | `MUSE_RELAY_DISPLAY_NAME` | `MuseRelay-Mac` | Muse 側へ表示するホスト名 |
| `stateDir` | `MUSE_RELAY_STATE_DIR` | `~/.muse-relay/state` | `identity.json` / `pairing.json` 保管先（`0700`） |
| `socketPath` | `MUSE_RELAY_SOCKET` | `~/.muse-relay/notify-relay.sock` | 限定通知中継用 Unix ソケット（`0600`） |
| `ledgerPath` | `MUSE_RELAY_LEDGER` | `~/.muse-relay/relay-ledger.json` | 発注・重複排除台帳（`0600`、`flock` 保護） |
| `logsDir` | `MUSE_RELAY_LOGS_DIR` | `~/.muse-relay/logs` | LaunchAgent・ウォッチャーログ出力先（`0700`） |
| `keychainService` | `MUSE_RELAY_KEYCHAIN_SERVICE` | `local.muse-notify-relay.sdk-token` | macOS Keychain サービス名（既定のトークン保管先） |
| `sdkTokenEnvFile` | `MUSE_RELAY_ENV_FILE` | `""`（無効） | 任意オプトイン `0600` env ファイルのパス |
| `notifyRelay.sessionId` | `MUSE_RELAY_SESSION_ID` | `""`（初回 install/setup 時に UUIDv4 を自動生成） | `originSessionId` 未登録時に使う固定フォールバック兼監査サイドチャット UUID（Muse VM は UUID 形式を要求。未設定・不正形式は fail-closed で拒否） |
| `notifyRelay.t3Bin` | `T3_BIN` | `t3` | 公開 `t3` CLI のパス |
| `notifyRelay.maxRetryAttempts` | — | `3` | 初回を含む送信試行の上限回数 |
| `notifyRelay.retryBaseSec` | — | `5` | 指数バックオフの基準秒数（5s → 10s） |
| `notifyRelay.watchMaxSec` | — | `14400` | 単発ウォッチャーの最大待機秒数（4 時間） |
| — | `MUSE_RELAY_CODESIGN_IDENTITY` | 自動検出 (`Apple Development`) | Swift 補助アプリ署名用証明書 ID（未検出時は ad-hoc 署名） |
| — | `MUSE_RELAY_LAUNCHD_LABEL` | `local.muse-notify-relay` | LaunchAgent ラベル |

### SDK トークンの解決優先順位（Keychain 既定＋任意上書き）

**既定の保管先は macOS Keychain（`local.muse-notify-relay.sdk-token`）** です。テスト等で一時的に差し替えたい場合のみ、以下の優先順位で上書きできます（どの経路から読んだ場合も、起動時に匿名パイプ FD でのみサービスへ渡し、環境変数は即座に消去します）：

1. 環境変数 `MUSE_RELAY_SDK_TOKEN`（または `MUSEGADGET_SDK_TOKEN`）
2. 明示指定した `0600` の通常ファイル `MUSE_RELAY_ENV_FILE`（または `sdkTokenEnvFile`、テンプレートは [`examples/muse.env.example`](./examples/muse.env.example)）
3. **既定：macOS Keychain**（`muse-relay setup` / `muse-relay token` で登録）

---

## セキュリティ設計

- **キーの Keychain 集中管理・レーン非配布**：SDK トークンは署名済み `MuseRelayKeychainHelper.app` が自己専用 `SecAccess` ACL 付きで macOS Keychain に保管し、サービス起動時のみ匿名パイプ FD（`--sdk-token-fd`）で渡して環境変数を消去します。値を取り出すコマンド（`get` / `dump` / `export`）は実装しておらず、実行レーン（`lane-notify` やスキル）には一切の認証情報を渡しません。
- **旧平文トークンの安全移行**：万一 `stateDir/sdk_token` が残っている場合は、Keychain への書き込みと `SecItemCopyMatching` による読戻し一致を確認した後にのみ旧ファイルを削除します。
- **任意本文・任意宛先の遮断**：`notify-relay.sock`（`0600`）は `send_verified_event`（`eventRefId`・`category`・`dedupKey` の厳格バリデーション）・台帳に基づく `send_recovery`・状態照会のみを受け付けます。任意メッセージ本文、ペイロードでの `session_id`／`originSessionId` 上書き、`subscribe_chat` などは拒否し、配達先はローカル `0600` 台帳の発注側登録値（または設定の固定フォールバック）のみを使用します。宛先未設定時は fail-closed で遮断します。
- **リモート実行コマンドの全遮断**：`HealthOnlyExecutor` により、Muse Gadget SDK 側の `system.run` / `file.read` / `file.write` をすべて無効化し、読み取り専用の `device.health` のみを公開します。
- **同一 OS ユーザー実行時の制約**：通常運用（`LaunchAgent`）はログインユーザー権限で動作するため、同一 UID 上で自由なシェルを持つ他プロセスから POSIX 権限（`0600`/`0700`）だけで `~/.muse-relay/state/pairing.json` 等への直接アクセスを完全に遮断することは OS 仕様上できません。厳格なプロセス隔離が必要な場合は、専用サービスアカウントと `/Library/LaunchDaemons/` へ分離し、`notify-relay.sock` のみ限定グループ権限（`0660`）で公開してください。

---

## 検証状況・未検証事項

誇張を避けるため、実機で確認済みの範囲、自動テスト済みの範囲、および残る未検証範囲を明記します。

### 実機で検証済み（2026-12-29）
- macOS（`ble=MG-mac`）と iPhone 版 Muse アプリ間の初回 BLE ペアリング完了（Wi-Fi 画面は `macOS-Network` を選択し、ダミーパスワードで通過）
- ペアリング完了後の常駐 LaunchAgent による Muse VM への外向き WSS/Noise 接続確認（`muse-relay status` で `Paired: yes` / `State: connected` / SDK トークン `keychain_fd` 読込を確認、`muse-relay verify --live` の `live_connection` は OK）
- 定型通知（`[MUSE-RELAY-EVENT] ref=evt-... status=完了`）の実機配達完了（2 経路とも HTTP 200・受理 `messageId` を確認）：
  - 固定フォールバック UUID セッション宛て（`muse-relay verify --live`、`routing=fallback_session`、`outcome=sent_acked`、`dupSuppressed=true`、`showOk=true`、`reconcileOk=true`）
  - 発注元サイドチャットへの直接配達（台帳登録 `--origin-session-id`、`routing=origin_session`、`t3-lane-relay show` / `mark-inspected` 確認済み）
- 標準発注ラッパー（`scripts/t3-dispatch.sh`／`~/.local/bin/t3-dispatch`）と 10 分間隔の定期 `reconcile` LaunchAgent（`local.muse-notify-relay.reconcile`）の稼働確認

### 自動テスト・前段チェックで検証済み
- 署名済み `MuseRelayKeychainHelper.app` の Keychain 自己専用 ACL、読戻し検証、旧平文の安全移行、再ビルド時の ACL 維持、任意 env 上書き、`0644` env ファイル拒否
- 実 OS プロセスでの `exec-service` 起動（`--sdk-token-fd` 受け渡し、`ps`・ログ・ステータスへのトークン非漏出）
- `HealthOnlyExecutor` による `system.run` / `file.read` / `file.write` 遮断と、`notify-relay.sock` の任意本文・`session_id`／`originSessionId` 上書き拒否、台帳ベース `originSessionId` 直接配達＋フォールバック、UUID 検証および fail-closed 挙動
- `t3 thread show --json` とローカル成果物の独立照合、`running` / `waiting` / `needs_input` 等の非終端状態の保留（`waiting` → `completed` で完了イベント 1 件のみ発火し、既存の誤判定 `waiting` イベントがあっても後続の `completed` を潰さないこと）、虚偽完了の上書き、証拠未確認の通知、重複排除、`send_unknown` 非自動再送、恒久 4xx の即時 `rejected_permanent` 化、一時障害の回数上限付き再送、`scripts/t3-dispatch.sh` ラッパー、`reconcile --dry-run`
- 隔離新規ホーム環境での `install.sh` / `setup --dry-run`、模擬ペアリング完了からの `--wait-for-pairing` → `--live` 自動検証、および `audit:dist` 配布監査

### 未検証（残る手順 4 の実機検証項目）
- ペアリング端末を自宅に置いたまま／スリープ・電源オフにした状態での外出先（携帯回線・Bluetooth オフ・画面ロック中）の受信・プッシュ通知到達・端末間同期
- 長時間放置後やネットワーク断復帰後の自動再接続挙動（なお現行仕様では、接続復帰を契機に未送信分を一括即時再送する処理はなく、単発ウォッチャーの再試行または 10 分間隔の定期 `reconcile` による回収となります）
- iPad 版 Muse アプリでの初回登録 UI・Developer mode 対応・再起動後の許可保持

---

## テスト・配布前監査

```bash
# 全自動テスト（Keychain・実プロセス・隔離・独立照合・新規環境・模擬 Step4）
npm test

# 前段チェック（ペアリング前でも実行可能）
npm run verify

# 配布前プライバシー・秘密情報・ローカル状態除外監査
npm run audit:dist
```

---

## ライセンスと配布ポリシー

- **本リポジトリ**：**Apache License 2.0**（[`LICENSE`](./LICENSE)）
- **依存 SDK**：[`meta/muse-gadget-sdk`](https://github.com/meta/muse-gadget-sdk)（Apache License 2.0）
- **配布ポリシー**：本リポジトリが配布するのはローカル実行用のアダプタコード・スキル・ドキュメントのみです。SDK トークン、ペアリング済み状態（`pairing.json` 等）、およびホスト型クラウド中継サービスは一切配布しません。各利用者は自身のローカル環境で、自身の Muse アカウントおよび SDK トークンを用いて利用してください。
- **SDK 利用規約**：Muse Gadget SDK トークンの利用には Meta の [Gadget SDK Token Terms of Use](https://gadgets.muse.ai/sdk-terms)（個人・非商用利用前提等）が適用されます。ソースコードの Apache-2.0 ライセンスだけでなく、SDK 利用規約もあわせて確認してください。
