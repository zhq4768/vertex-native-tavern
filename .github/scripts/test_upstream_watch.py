"""Offline simulation of GitHub responses. No real credentials, issues or network."""
import os
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import upstream_watch as watch


class WatchTests(unittest.TestCase):
    def setUp(self):
        self.issues = []
        self.writes = []
        self.heads = {repo: base for _, _, repo, base in watch.SOURCES}
        self.first, self.second = watch.SOURCES
        self.comparison = {"status": "ahead", "total_commits": 1, "commits": [
            {"sha": "c" * 40, "commit": {"message": "@someone <script> (bug #123) `foo`\n::error::"}}]}
        self.page2 = []

    def request(self, path, method="GET", data=None):
        if method == "GET":
            if path.startswith(watch.ISSUES + "?"):
                self.assertIn("state=all", path)
                return self.page2 if path.endswith("page=2") else self.issues
            _, _, owner, name, resource, target = path.split("/")
            repo = f"{owner}/{name}"
            if resource == "commits":
                self.assertEqual(target, "main")
                return {"sha": self.heads[repo]}
            self.assertEqual(resource, "compare")
            self.assertTrue(target.endswith("..." + self.heads[repo]))
            return self.comparison
        self.writes.append((method, path))
        if method == "POST":
            self.assertEqual(path, watch.ISSUES)
            self.issues.append({"user": {"login": watch.BOT, "type": "Bot"}, "state": "open",
                                "number": len(self.issues) + 1, **data})
            return self.issues[-1]
        self.assertEqual(method, "PATCH")
        issue = next(i for i in self.issues if path == f"{watch.ISSUES}/{i['number']}")
        issue.update(data)
        return issue

    def run_check(self, source):
        with patch.object(watch, "api", side_effect=self.request):
            return watch.check(source, watch.tracking_issues())

    def test_deduplicate_reopen_and_separate(self):
        self.run_check(self.first)
        self.assertFalse(self.writes)
        self.heads[self.second[2]] = "b" * 40
        output = self.run_check(self.second)
        for unsafe in ("@someone", "<script>", "#123", "`foo`", "::error::"):
            self.assertNotIn(unsafe, output)
        self.assertIn(self.second[3] + "..." + "b" * 40, output)
        self.issues[0]["state"] = "closed"
        self.run_check(self.second)
        self.assertEqual(self.issues[0]["state"], "closed")
        self.heads[self.first[2]] = self.heads[self.second[2]] = "d" * 40
        self.run_check(self.first)
        self.assertIn("b" * 40 + "..." + "d" * 40, self.run_check(self.second))
        self.assertEqual(self.issues[0]["state"], "open")
        self.assertEqual(self.writes, [("POST", watch.ISSUES), ("POST", watch.ISSUES),
                                       ("PATCH", watch.ISSUES + "/1")])

    def test_ignore_spoofed_issues_and_pull_requests(self):
        self.heads[self.first[2]] = "a" * 40
        self.run_check(self.first)
        real = self.issues.pop()
        self.page2 = [real]
        self.issues = [dict(real, user={"login": "outsider", "type": "User"}),
                       dict(real, pull_request={})] * 50
        self.run_check(self.first)
        self.assertEqual(len(self.writes), 1)
        self.page2 = []
        self.run_check(self.first)
        self.assertEqual(self.writes[-1], ("POST", watch.ISSUES))
        self.assertEqual(len(self.writes), 2)

    def test_no_invalid_ref_or_writing_elsewhere(self):
        self.heads[self.first[2]] = "a" * 40 + "/other"
        with self.assertRaises(ValueError):
            self.run_check(self.first)
        with self.assertRaises(ValueError):
            watch.api("/repos/other/repository/issues", "POST", {})
        for repo, ref in [("someone/fork", "refs/heads/main"), (watch.HOME, "refs/heads/test")]:
            with patch.dict(os.environ, GITHUB_REPOSITORY=repo, GITHUB_REF=ref):
                with self.assertRaises(SystemExit):
                    watch.main()
        self.assertFalse(self.writes)

    def test_rate_limit_does_not_advance_state(self):
        with patch.object(watch, "api", side_effect=HTTPError("", 403, "rate limited", {}, None)):
            with self.assertRaises(HTTPError):
                watch.changes(self.first[2], self.first[3], "a" * 40)


if __name__ == "__main__":
    unittest.main()
