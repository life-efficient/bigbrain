"""Audit the Personal Brain's completed-meeting contract. Exit 1 on any finding."""
import argparse
import json
import re
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import yaml


def check(root, now):
    issues = []
    checked = 0
    for page in sorted((root / "meetings").glob("*.md")):
        if page.name in {"README.md", "FILING.md", "index.md"}:
            continue
        reasons = []
        raw = page.read_text()
        match = re.match(r"^---\n(.*?)\n---\n", raw, re.S)
        try:
            meta = yaml.safe_load(match[1]) or {} if match else {}
            if not isinstance(meta, dict):
                raise ValueError("invalid frontmatter")
        except (ValueError, yaml.YAMLError):
            issues.append([page.name, ["invalid frontmatter"]])
            continue
        status = str(meta.get("status", "")).lower()
        if status in {"cancelled", "canceled", "no-show", "no_show", "planned", "scheduled"}:
            continue
        stamp = meta.get("meeting_at") or meta.get("meeting_date") or meta.get("date")
        try:
            value = str(stamp)
            if len(value) == 10:
                if date.fromisoformat(value) > now.date():
                    continue
            else:
                when = datetime.fromisoformat(value.replace("Z", "+00:00").replace(" Asia/Riyadh", "+03:00"))
                if when.tzinfo is None:
                    raise ValueError()
                if when > now:
                    continue
        except ValueError:
            reasons.append("verify meeting date from source")
        body = raw[match.end():] if match else raw
        body = re.split(r"(?m)^## Timeline\s*$", body)[0]
        sections = re.split(r"(?m)^## ([^\n]+)\s*$", body)
        parts = dict(zip(sections[1::2], sections[2::2]))
        if not meta.get("meeting_at") and not meta.get("meeting_date"):
            reasons.append("missing meeting_at or evidenced meeting_date")
        for section in ("Follow-up", "Follow-ons"):
            bullets = re.findall(r"(?m)^\s*[-*] (.+)$", parts.get(section, ""))
            if not bullets:
                reasons.append("missing " + section + " list")
            for bullet in bullets:
                label = bullet.replace("*", "").strip()
                if section == "Follow-ons" and re.match(r"^(Theirs|Suggestion)\b|^None agreed\.?$", label):
                    continue
                if section == "Follow-ons" and not re.match(r"^Ours\b", label):
                    reasons.append("unclassified follow-on")
                targets = re.findall(r"\[[^\]]+\]\(([^)]+)\)", bullet)
                if not any((p := (page.parent / t).resolve()).parent == root / "tasks" and p.suffix == ".md" and p.is_file() for t in targets):
                    reasons.append(section + " missing linked task")
        checked += 1
        if reasons:
            issues.append([page.name, sorted(set(reasons))])
    return {"checked": checked, "errors": issues}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("brain", type=Path)
    args = parser.parse_args()
    root = args.brain.resolve()
    if not (root / "meetings/FILING.md").is_file():
        parser.error("expected Brain meetings collection")
    result = check(root, datetime.now(ZoneInfo("Asia/Riyadh")))
    print(json.dumps(result))
    raise SystemExit(bool(result["errors"]))
