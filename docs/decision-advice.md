# Decision API の発注前チェック

mini の標準経路では、`t3-dispatch start`（省略形を含む）と `send` が発注元・台帳の検査後、T3 の起動・追加依頼前に [ローカル判定](../src/dispatch_gate.py) を必ず呼ぶ。入力は読み込み済みの実プロンプト、任意の決定とブリーフ欄、作業先、レーン情報。発注前の判定に Gemini は使わない。既存の [判定表](../src/decision/constraints.json) とローカルの文言検査を併用する。ブリーフの自動書換え、再送、担当変更は行わない。

| 結果 | 条件と動作 |
|---|---|
| block（fail-closed） | シロ本人による制作・試作・修正の明示、禁止 provider、DeepSeek 系で personal 以外（未分類含む）または CoeFont・顧客案件の兆候、本人確認を照合できない送信・購入・削除・公開等の実行指示。終了値1、標準出力に decision_blocked。T3 へ発注せず、登録・監視もしない |
| warn（fail-open） | 必須欄不足、候補外、残枠や期限による除外、再試行の照合要、担当不明・不一致。stderr の decision-fix を確認する。既に発注は進むため、同じ依頼を再送しない |
| warn（障害） | メタデータ不正、Node 不在・異常・2秒超過、判定表読取失敗、追加先照会失敗。ローカルの重大違反判定は継続し、それ以外は警告して発注する。判定表が読めない場合は組み込みの最低限の操作語とレーン制約を使う |
| pass | 上記の指摘なし。受付や検収、操作の承認を証明するものではない |

本人の承認記録と宛先・対象版を独立照合する機能はこのラッパーにはない。「本人承認済み」やメタデータのフラグだけで解除しない。例えば「動画を公開して」は保留し、「動画の下書きを作成。公開はしない」に分ける。実行は既存の本人確認手順で扱う。「シロが試作」は担当を指定レーンに戻す。発注元 UUID 不備など従来の必須検査は従来どおり停止する。

判定は日本語中心のパターン照合。禁止欄や否定表現を区別するが、引用や複合指示、言い換えで誤検出・見逃しがあり得る。参照ファイルの中身、発注後の行動、ラッパー外の直接作業は監視しない。COUNTERMEASURES.md の VM 側の実行直前強制は対象外。start は明示した provider/model、send は thread show の観測値を優先し、取得失敗時は申告値で判定する。未指定や未確認の実レーンは保証できない。

## 発注時の入力と履歴

`--advice-json '{"classification":"personal","role":"oneShot"}'` のように非機密の補足だけを渡す。decision、acceptanceCriteria、evidence、prohibitions、fallback も指定可能。本文の「やらないこと：外部送信」「フォールバック先レーン：Neon」も認識する。秘密は引数にも本文にも含めない。client、restricted、unknown では DeepSeek 系へ渡さない。personal は個人開発のみ。

標準出力の checkId と以下の1行を照合する。既定のログ先は MUSE_RELAY_LOGS_DIR または relay の logsDir で変更可能。監査には日時、ランダムな照合 ID、版、start/send、結果、理由コードだけを残す。本文、宛先、UUID、案件名、例外本文は書かない。ログ作成時は 0600。書込失敗時は stderr の decision-check に audit:unavailable と判定を残す。ログは発注前の判断なので起動成否は台帳で確認する。

```sh
tail -n 10 ~/.muse-relay/logs/decision-checks.jsonl
```

`MUSE_DISPATCH_ADVICE=0` は Node の候補助言だけを省略し、advice:disabled を記録する。重大違反判定と監査は有効。更新の切戻しはコードだけを対象とし、台帳や履歴は保持する。

## 単体 CLI の助言と todo 生成

次の例は通信も履歴保存も行わない。値を直したら同じコマンドで再判定する。

```sh
bin/decision-api --advise <<'JSON'
{
  "request":"メモを検索したい", "decision":"検索のテストを追加",
  "project":"notes", "classification":"personal", "externalAllowed":false,
  "role":"oneShot", "provider":"codex", "model":"gpt-6.3-astra",
  "origin":"依頼元確認済み", "prohibitions":"対象外変更", "fallback":"手動で再検討",
  "acceptanceCriteria":["検索結果が一致"], "evidence":"テスト結果"
}
JSON
```

- `--stdin` では同じ入力から todo も返す。生成に必要なのは request と decision。従来の2項目だけならローカル生成、保存なしで ID は返さない。外部生成と平文保存は public または personal かつ externalAllowed が真の時だけ。SSH 環境変数を検出した場合は許可済みでもテンプレートを使い、許可済み履歴は残る。非 GUI で確実に無保存にするには --advise を使う。旧履歴は list / show で読める。
- 単体 CLI は機密区分や役割を本文から推定しない。personal は個人開発のみ。顧客は client、社内限定は restricted、未確認は unknown。externalEligible は Gemini に渡せるかを示す。候補リストは役割上の適格性だけを表し、外部送信を許可しない。不可逆操作の語は否定文にも反応するため原文を確認する。missing は該当欄を原文から補う。生成物にもキーワード検査を行う。
- 既定は Neon。Astra を使える単発は oneShot、視覚系は visual と明示する。継続実装は implementation。専用案件の例外を優先する。Go の場合は items（当該スレッドの項目数）、compressedBrief と progress（圧縮と書き戻しの確認）も照合する。
- 直前の起動結果を再評価する場合は `"attempt":{"lane":"Astra","status":"failedToStart"}` のように確定した結果だけを渡す。成否不明は unknown、実行中は running、途中失敗は partial。hold があれば再発注前に台帳や差分を確認する。候補なしの no_dispatch は発注しないよう促す助言。自動再送はない。

## 観測と期限の扱い

現在の Codex セッションの直近の token_count イベントのみをローカルで読む。対象は今日・昨日のセッションの末尾 1 MiB、同じ枠の新しい標本に限る。利用率100%でリセット前なら当該候補を外す。リセット後・古い標本・セッション外は unknown。リセット予定は利用再開の保証ではない。復帰時は人が1件だけ確認する。利用率から絶対件数や確定エラーを推定しない。クォータの入力欄や手動更新ファイルは設けない。

Go Plus は日付だけが判明しているため、1月11日を含む JST 日付で試算した。実際の失効時刻は要確認。設定、契約、後継選定には連動しない。期限後も PM と継続実装には Neon、単発・視覚系には Astra と Neon が残る。moomoo Bot は Astra のみとなり、不可なら発注見送り。公式 DeepSeek や未契約の代替先へ広げない。

Neon の5時間枠は連続した7日で 168 ÷ 5 = 33.6 枠相当。Astra の週枠は均等配分で1日約14.3%。これは時間配分の目安で、両者の容量は合算できない。1枠の絶対量と仕事ごとの消費量が未確認のため、Go の処理量すべてを吸収できるかは未確定。
