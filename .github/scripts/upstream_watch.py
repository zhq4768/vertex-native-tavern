"""Compare two public reference projects without checking out or executing their code."""
import json
import os
import re
import sys
import urllib.error
import urllib.request

HOME = "zhq4768/vertex-native-tavern"
ISSUES = f"/repos/{HOME}/issues"
BOT = "github-actions[bot]"
# Notification starting points, not promises that upstream code was incorporated.
SOURCES = (
    ("express", "快速 V", "bad-woman/vertex2openai", "45d999a8766b80786a67f73a7c1e105096837810"),
    ("native", "原生 V 参考插件", "ken050210/vertex-streaming-anti-truncation",
     "0578fc07715c8da3532d0ed3e927bfc24b58b4ea"),
)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None  # Never forward authorization or issue writes to another location.


def api(path, method="GET", data=None):
    if method != "GET" and not re.fullmatch(ISSUES + r"(?:/[1-9][0-9]*)?", path):
        raise ValueError("Only local tracking issues can be changed")
    request = urllib.request.Request(
        "https://api.github.com" + path, method=method,
        data=json.dumps(data).encode() if data is not None else None,
        headers={"Authorization": "Bearer " + os.environ["GITHUB_TOKEN"],
                 "Accept": "application/vnd.github+json", "Content-Type": "application/json"},
    )
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=25) as response:
        return json.load(response)


def sha(value):
    if not re.fullmatch("[0-9a-f]{40}", value):
        raise ValueError("Invalid commit ID")
    return value


def tracking_issues():
    items = []
    page = 1
    while True:
        rows = api(f"{ISSUES}?state=all&per_page=100&page={page}")
        items.extend(i for i in rows if "pull_request" not in i
                     and i["user"]["login"] == BOT and i["user"]["type"] == "Bot")
        if len(rows) < 100:
            return items
        page += 1


def changes(repo, old, head):
    try:
        comparison = api(f"/repos/{repo}/compare/{old}...{head}")
    except urllib.error.HTTPError as exc:
        if exc.code != 404:
            raise
        return "无法比较旧提交，请检查上游历史是否已重写。"
    if comparison["status"] != "ahead":
        return "上游历史已分叉或回退，请手动检查差异。"
    lines = [f"新增 {comparison['total_commits']} 个提交，以下最多列出最近 5 项。"]
    for item in reversed(comparison["commits"][-5:]):
        commit = sha(item["sha"])
        # Untrusted subject lines must never turn into mentions, markup or commands.
        subject = item["commit"]["message"].partition("\n")[0][:130]
        label = re.sub(r"[^\w .，。：()（）+-]", " ", subject).strip()
        lines.append(f"- [`{commit[:8]}`](https://github.com/{repo}/commit/{commit}) `{label or '查看提交'}`")
    return "\n".join(lines)


def check(source, issues):
    key, name, repo, initial = source
    title = f"[上游更新] {name} · {repo}"
    prefix = f"<!-- upstream-watch:{key} "
    matches = [i for i in issues if i["title"] == title or (i["body"] or "").startswith(prefix)]
    if len(matches) > 1:
        raise ValueError("Duplicate tracking issues")
    issue = matches[0] if matches else None
    old = initial
    if issue:
        marker = re.fullmatch(re.escape(prefix) + r"([a-f0-9]{40}) -->", (issue["body"] or "").partition("\n")[0])
        if not marker:
            raise ValueError("Missing tracking marker")
        old = marker[1]
    head = sha(api(f"/repos/{repo}/commits/main")["sha"])
    url = f"https://github.com/{repo}"
    if head == old:
        return f"### {name}\n\n未发现新提交。[{head[:8]}]({url}/commit/{head})"
    detail = changes(repo, old, head)
    text = (f"### {name}\n\n[{repo} 的 main]({url}/tree/main) 有变动。"
            f"[比较 {old[:8]} → {head[:8]}]({url}/compare/{old}...{head})\n\n{detail}\n\n"
            "这里只记录上游变动，比较起点仅供参考。没有自动合并或发布。"
            "可关闭这条提醒，下次检测到新提交时会重新打开。")
    body = f"{prefix}{head} -->\n{text}"
    if issue:
        result = api(f"{ISSUES}/{issue['number']}", "PATCH", {"body": body, "state": "open"})
    else:
        result = api(ISSUES, "POST", {"title": title, "body": body})
    return text + f"\n\n[查看提醒](https://github.com/{HOME}/issues/{result['number']})"


def main():
    if os.environ.get("GITHUB_REPOSITORY") != HOME or os.environ.get("GITHUB_REF") != "refs/heads/main":
        raise SystemExit("Only the maintenance repository's main branch may run this job.")
    issues = tracking_issues()
    failed = False
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
        for source in SOURCES:
            try:
                print(check(source, issues), file=summary, end="\n\n")
            except Exception as exc:
                failed = True
                error = f"{source[1]} 检查失败，{type(exc).__name__} {getattr(exc, 'code', '')}"
                print(error, file=summary)
                print(error, file=sys.stderr)
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
