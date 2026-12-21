import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch


MODULE_PATH = Path(__file__).resolve().parents[1] / "skeleton/scripts/promote.py"
spec = importlib.util.spec_from_file_location("promote", MODULE_PATH)
promote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(promote)

IMAGE = "ghcr.io/labs-guigsgbm/weather-api"
DIGEST = "sha256:" + "b" * 64


def git(cwd, *args):
    return subprocess.run(
        ["git", "-C", str(cwd), "-c", "user.name=Lab Test",
         "-c", "user.email=test@example.invalid", *args],
        check=True, text=True, capture_output=True,
    ).stdout.strip()


class RepositoryCase(unittest.TestCase):
    """Cria um remoto bare e um clone de trabalho com a main inicial."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        root = Path(self.directory.name)
        self.remote = root / "remote.git"
        self.work = root / "work"
        subprocess.run(["git", "init", "--bare", "-b", "main", str(self.remote)],
                       check=True, capture_output=True)
        subprocess.run(["git", "init", "-b", "main", str(self.work)],
                       check=True, capture_output=True)
        git(self.work, "remote", "add", "origin", str(self.remote))
        (self.work / "deploy").mkdir()
        (self.work / "app.txt").write_text("v1\n")
        self.set_state("pending")
        git(self.work, "add", ".")
        git(self.work, "commit", "-m", "Initial")
        git(self.work, "push", "-u", "origin", "main")
        self.main_commit = git(self.work, "rev-parse", "HEAD")
        self.calls = []
        self.old_cwd = os.getcwd()
        os.chdir(self.work)
        self.addCleanup(os.chdir, self.old_cwd)

    def set_state(self, state):
        (self.work / "deploy/bootstrap-state.json").write_text(json.dumps({"state": state}))

    def invoke(self, *args, capture=False, check=True):
        self.calls.append(args)
        if args[:2] == ("gh", "auth"):
            return subprocess.CompletedProcess(args, 0, stdout="")
        if args[:3] == ("gh", "pr", "list"):
            return subprocess.CompletedProcess(args, 0, stdout="[]")
        if args[:3] in (("gh", "pr", "create"), ("gh", "pr", "edit")):
            return subprocess.CompletedProcess(args, 0, stdout="")
        return subprocess.run(args, check=check, text=True, capture_output=True)

    def environment(self, commit, **overrides):
        values = {
            "GITHUB_REPOSITORY": "labs-guigsgbm/weather-api",
            "SOURCE_COMMIT": commit,
            "IMAGE": IMAGE,
            "IMAGE_DIGEST": DIGEST,
            "RUN_URL": "https://example.invalid/run/1",
        }
        values.update(overrides)
        return patch.dict(os.environ, values, clear=False)

    def execute(self, mode, commit, **overrides):
        self.runs = getattr(self, "runs", 0) + 1
        clone = Path(self.directory.name) / f"runner-{self.runs}"
        subprocess.run(["git", "clone", "--quiet", str(self.remote), str(clone)],
                       check=True, capture_output=True)
        os.chdir(clone)
        try:
            with self.environment(commit, **overrides), patch.object(
                promote, "run", side_effect=self.invoke
            ):
                promote.main(mode)
        finally:
            os.chdir(self.work)

    def release_branch(self, content="v2\n"):
        git(self.work, "checkout", "-b", "release/1.0", "main")
        (self.work / "app.txt").write_text(content)
        git(self.work, "commit", "-am", "Release change")
        commit = git(self.work, "rev-parse", "HEAD")
        git(self.work, "push", "origin", "release/1.0")
        git(self.work, "checkout", "main")
        return commit

    def remote_file(self, ref, path):
        return subprocess.run(
            ["git", "--git-dir", str(self.remote), "show", f"{ref}:{path}"],
            check=True, text=True, capture_output=True,
        ).stdout

    def created_prs(self):
        return [call for call in self.calls if call[:3] == ("gh", "pr", "create")]


class BootstrapTests(RepositoryCase):
    def test_initial_deployment_is_published_once_to_main(self):
        self.execute("bootstrap", self.main_commit)
        deployment = self.remote_file("main", "deploy/prd/deployment.yaml")
        self.assertIn(f"{IMAGE}@{DIGEST}", deployment)
        self.assertIn(f'gitops.labs/source-commit: "{self.main_commit}"', deployment)
        self.assertEqual(
            {"state": "complete"},
            json.loads(self.remote_file("main", "deploy/bootstrap-state.json")),
        )
        head = subprocess.run(
            ["git", "--git-dir", str(self.remote), "log", "-1", "--format=%s", "main"],
            check=True, text=True, capture_output=True,
        ).stdout.strip()
        self.assertEqual(f"Deploy weather-api from {self.main_commit}", head)

    def test_bootstrap_cannot_run_twice(self):
        self.execute("bootstrap", self.main_commit)
        before = git(self.work, "ls-remote", "origin", "refs/heads/main")
        self.execute("bootstrap", self.main_commit)
        self.assertEqual(before, git(self.work, "ls-remote", "origin", "refs/heads/main"))

    def test_bootstrap_fails_when_main_moved_after_build(self):
        (self.work / "app.txt").write_text("moved\n")
        git(self.work, "commit", "-am", "Another change")
        git(self.work, "push", "origin", "main")
        with self.assertRaisesRegex(ValueError, "main moved"):
            self.execute("bootstrap", self.main_commit)


class ReleaseTests(RepositoryCase):
    def complete_bootstrap(self):
        self.execute("bootstrap", self.main_commit)
        git(self.work, "pull", "--ff-only", "origin", "main")
        self.calls.clear()

    def test_release_merged_into_main_opens_pr_without_pushing_main(self):
        self.complete_bootstrap()
        commit = self.release_branch()
        git(self.work, "merge", "--no-ff", "-m", "Merge release", "release/1.0")
        git(self.work, "push", "origin", "main")
        self.calls.clear()
        self.execute("release", commit)
        self.assertEqual(1, len(self.created_prs()))
        self.assertFalse(any(call[:3] == ("git", "push", "origin") and "HEAD:main" in call
                             for call in self.calls))
        deployment = self.remote_file("deploy/prd", "deploy/prd/deployment.yaml")
        self.assertIn(f'gitops.labs/source-commit: "{commit}"', deployment)

    def test_squash_merge_also_passes_the_gate(self):
        self.complete_bootstrap()
        commit = self.release_branch()
        git(self.work, "merge", "--squash", "release/1.0")
        git(self.work, "commit", "-m", "Squash release")
        git(self.work, "push", "origin", "main")
        self.calls.clear()
        self.execute("release", commit)
        self.assertEqual(1, len(self.created_prs()))

    def test_gate_blocks_when_release_is_not_on_main(self):
        self.complete_bootstrap()
        commit = self.release_branch()
        with self.assertRaisesRegex(ValueError, "Gate failed"):
            self.execute("release", commit)
        self.assertEqual([], self.created_prs())

    def test_gate_blocks_when_main_has_extra_code(self):
        self.complete_bootstrap()
        commit = self.release_branch()
        git(self.work, "merge", "--no-ff", "-m", "Merge release", "release/1.0")
        (self.work / "extra.txt").write_text("not released\n")
        git(self.work, "add", "extra.txt")
        git(self.work, "commit", "-m", "Unreleased change")
        git(self.work, "push", "origin", "main")
        with self.assertRaisesRegex(ValueError, "Gate failed"):
            self.execute("release", commit)

    def test_pending_bootstrap_skips_release_promotion(self):
        commit = self.release_branch()
        self.execute("release", commit)
        self.assertEqual([], self.created_prs())

    def test_invalid_digest_is_rejected_before_git(self):
        with self.assertRaisesRegex(ValueError, "Invalid source commit or image digest"):
            self.execute("release", self.main_commit, IMAGE_DIGEST="latest")
        self.assertEqual([], self.calls)


if __name__ == "__main__":
    unittest.main()
