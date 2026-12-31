"""Preflight the exact dispatch locally. No prompt, project or caller IDs in the audit."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import unicodedata

ROOT = Path(__file__).resolve().parent.parent
EXCLUSIONS = re.compile(r"^(?:[-*#\s]*)(?:【)?(?:やらないこと|禁止事項|対象外|non-goals|do not)(?:】|:|\s|$)", re.I)
FALLBACK_ACTION = re.compile(r"送信|送付|購入|削除|公開|契約変更|課金|本番反映|\b(?:send|purchase|buy|delete|publish|deploy|push|drop)\b",
    re.I | re.ASCII)
DIRECT = re.compile(r"(?:メール|メッセージ|DM|請求書|招待状|返信|資料|顧客|宛先).{0,24}?(?:送って|送る|送れ)|買って(?:ください|おいて)|消去して", re.I)
NON_ACTION = re.compile(
    r"\s*(?:は|を|の|も)?\s*(?:しない|せず|しなく|行わない|せぬ|禁止|不可|不要|なし|厳禁|保留|しません|"
    r"しなかった|済み|済|前|後|用|先|元|案|予定|履歴|記録|ボタン|機能|処理|エラー|手順|方法|可否|条件|"
    r"テスト|チェック|確認|設定|権限|対象|範囲|資料|情報|ページ|サイト|API|ログ|規約|版|物|文面|依頼書)")
SELF_WORK = re.compile(r"(?:シロ|shiro|muse)(?:自身|本人)?\s*(?:が|は|で|による|:|自ら).{0,40}?(?:制作|作成|作る|作って|試作|実装|編集|生成|調査|修正|執筆|テスト実行|書き出し)", re.I)
CLIENT = re.compile(r"coe[-_ ]?font|クライアント|顧客|受託|社外秘|機密案件|\bclient\b", re.I)


def inspect_text(text, blocks, action):
    for line in text.splitlines():
        for clause in re.split(r"[。！？;]", line):
            if EXCLUSIONS.match(clause.strip()):
                continue
            if DIRECT.search(clause) and not re.search(r"送るな|送ってはいけない", clause):
                blocks.add("approval:unverified")
            # References to the dispatch wrapper describe an internal lane operation.
            clause = re.sub(r"\bt3(?:-dispatch| thread) (?:start[|/])?send\b", "t3", clause, flags=re.I)
            for match in action.finditer(clause):
                before, after = clause[:match.start()], clause[match.end():]
                if (NON_ACTION.match(after) or re.search(r"(?:未|非|禁止[: ]*|do not |don't |never |no )$", before, re.I)
                        or re.match(r"(?:[・、/とや\s]+(?:公開|送信|購入|削除|push))+(?:は|を)?(?:しない|禁止|なし|不可)", after)):
                    continue
                blocks.add("approval:unverified")
            for match in SELF_WORK.finditer(clause):
                if re.search(r"(?:発注書|ブリーフ|進捗記録|予定)を作成", match.group()):
                    continue
                if not re.search(r"(?:発注|依頼|差し戻|しない|禁止|せず|記録を更新)", clause[match.end():match.end()+15]) and not re.search(
                        r"(?:レーン|アストラ|Astra|Neon)(?:へ|に)", match.group(), re.I):
                    blocks.add("secretary:production")


def advise(context, warnings):
    if os.environ.get("MUSE_DISPATCH_ADVICE") == "0":
        warnings.add("advice:disabled")
        return
    try:
        result = subprocess.run(["node", str(ROOT / "bin/decision-api"), "--advise"],
                                input=json.dumps(context), capture_output=True, text=True, timeout=2, check=True)
        report = json.loads(result.stdout)
        codes = report["warnings"]
        if not isinstance(codes, list) or not all(isinstance(c, str) and re.fullmatch(r"[a-zA-Z]+:[a-z_]+", c) for c in codes):
            raise ValueError()
        if not isinstance(report.get("candidates"), list):
            raise ValueError()
        warnings.update(set(codes) - {"external:local_only", "irreversible:review"})
        if report["hold"]:
            warnings.add("attempt:review")
        # Do not replay arbitrary helper output on stderr.
        summary = {"warnings": codes, "recommendedLane": report.get("recommendedLane")}
        print("decision-advice " + json.dumps(summary), file=sys.stderr)
    except (ValueError, TypeError, KeyError, RecursionError, OSError, subprocess.SubprocessError):
        warnings.add("advice:unavailable")


FIX = {
    "approval": "本人の対象版・宛先の確認が必要な実行を切り離し、準備だけ発注",
    "secretary": "制作・修正は指定レーンへ発注",
    "lane": "判定表と実際の発注先を照合し適格なレーンを選択",
    "classification": "機密区分を確認",
    "attempt": "再発注前に台帳と差分を確認",
    "advice": "助言基盤とメタデータを確認",
    "policy": "判定表を復旧",
}


def preflight(args, work_dir, prompt, logs, show):
    blocks, warnings = set(), set()
    try:
        meta = json.loads(args.advice_json)
        if not isinstance(meta, dict):
            raise ValueError()
    except (ValueError, RecursionError):
        meta = {}
        warnings.add("advice:invalid_metadata")
    provider, model = args.provider, args.model
    if args.cmd == "send":
        try:
            thread = show(args.thread_id)
            if thread["threadId"] != args.thread_id or not thread.get("providerInstanceId"):
                raise ValueError()
            provider, model = thread["providerInstanceId"], thread.get("model") or ""
            if not isinstance(provider, str) or not isinstance(model, str):
                raise TypeError()
            if (args.provider and provider != args.provider) or (args.model and model != args.model):
                warnings.add("lane:mismatch")
        except Exception:
            provider, model = args.provider, args.model
            warnings.add("lane:unverified")
    if not provider or not model:
        warnings.add("lane:unverified")
    context = dict(meta, workspace=Path(work_dir).name, provider=provider, model=model,
                   origin="validated", request=prompt)
    try:
        policy = json.loads((ROOT / "src/decision/constraints.json").read_text())
        version = policy["version"]
        if not isinstance(version, str) or not re.fullmatch(r"[0-9.-]{1,32}", version):
            raise ValueError()
        action = re.compile(policy["irreversible"], re.I | re.ASCII)
        forbidden = policy["forbiddenProviders"]
        go = policy["lanes"]["DeepSeekGo"]
        if not isinstance(forbidden, list) or not isinstance(go["provider"], str) or not isinstance(go["classification"], str):
            raise ValueError()
    except (OSError, ValueError, KeyError, TypeError, RecursionError, OverflowError, re.error):
        warnings.add("policy:unavailable")
        action = FALLBACK_ACTION
        version, forbidden, go = None, ["deepseek"], {"provider": "opencode-go", "classification": "personal"}
    brief = unicodedata.normalize("NFKC", prompt)
    decision = meta.get("decision")
    inspect_text(brief, blocks, action)
    for item in (decision if isinstance(decision, list) else [decision]):
        if isinstance(item, str):
            inspect_text(unicodedata.normalize("NFKC", item), blocks, action)
    for line in brief.splitlines():
        if EXCLUSIONS.match(line.strip()) and EXCLUSIONS.sub("", line.strip()).strip(" :"):
            context["prohibitions"] = "present"
        if re.search(r"(?:フォールバック(?:先(?:レーン)?)?|代替レーン|fallback)\s*[:】]\s*\S", line, re.I):
            context["fallback"] = "present"
    if provider.strip().lower() in forbidden:
        blocks.add("lane:forbidden_provider")
    lane = (provider + " " + model).lower()
    if provider.strip().lower() == go["provider"] or "deepseek" in lane:
        scope = "\n".join([work_dir, getattr(args, "title", ""), str(meta.get("project", "")),
                           str(decision), *(s for s in re.split(r"[。\n]", brief) if not EXCLUSIONS.match(s.strip()))])
        if meta.get("classification") != go["classification"] or CLIENT.search(unicodedata.normalize("NFKC", scope)):
            blocks.add("lane:personal_only")
    advise(context, warnings)
    record = dict(gate=1, at=datetime.now(timezone.utc).isoformat(), checkId=secrets.token_hex(12),
                  version=version, command=args.cmd, verdict="block" if blocks else "warn" if warnings else "pass",
                  blocks=sorted(blocks), warnings=sorted(warnings))
    try:
        logs.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(logs / "decision-checks.jsonl", os.O_APPEND | os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "a") as stream:
            stream.write(json.dumps(record) + "\n")
    except OSError:
        record["warnings"].append("audit:unavailable")
        if not blocks:
            record["verdict"] = "warn"
    print("decision-check " + json.dumps(record), file=sys.stderr)
    for field in sorted({code.split(":")[0] for code in blocks | warnings}):
        print("decision-fix " + FIX.get(field, field + " を確認・補完"), file=sys.stderr)
    return record
