"""Promove uma imagem para o ambiente prd gravando seus manifests em deploy/prd.

bootstrap: primeira entrega, executada uma única vez a partir da main.
release:   promoção normal; só ocorre se o código da main for o da release.
"""
import json
import os
import pathlib
import re
import subprocess
import sys

DEPLOY_DIR = pathlib.Path("deploy/prd")
STATE_PATH = pathlib.Path("deploy/bootstrap-state.json")
PROMOTION_BRANCH = "deploy/prd"
NAME_PATTERN = r"[a-z]([-a-z0-9]{0,36}[a-z0-9])?"


def run(*args, capture=False, check=True):
    return subprocess.run(args, check=check, text=True, capture_output=capture)


def read_context():
    repository = os.environ["GITHUB_REPOSITORY"]
    owner, name = repository.split("/", 1)
    if owner.lower() != "labs-guigsgbm" or not re.fullmatch(NAME_PATTERN, name):
        raise ValueError("Invalid repository name")
    context = {
        "repository": repository,
        "name": name,
        "commit": os.environ["SOURCE_COMMIT"],
        "digest": os.environ["IMAGE_DIGEST"],
        "image": os.environ["IMAGE"],
        "run_url": os.environ.get("RUN_URL", ""),
    }
    if not re.fullmatch(r"[a-f0-9]{40}", context["commit"]) or not re.fullmatch(
        r"sha256:[a-f0-9]{64}", context["digest"]
    ):
        raise ValueError("Invalid source commit or image digest")
    if context["image"] != f"ghcr.io/{owner.lower()}/{name}":
        raise ValueError("Unexpected image repository")
    return context


def prepare_main_checkout():
    run("gh", "auth", "setup-git")
    run("git", "config", "user.name", "backstage-lab")
    run("git", "config", "user.email", "backstage-lab@users.noreply.github.com")
    run("git", "fetch", "origin", "main")
    run("git", "checkout", "-B", "deploy-work", "origin/main")


def read_state():
    state = json.loads(STATE_PATH.read_text())
    if state not in ({"state": "pending"}, {"state": "complete"}):
        raise ValueError("Unexpected bootstrap state")
    return state["state"]


def write_manifests(context):
    name, image, digest = context["name"], context["image"], context["digest"]
    DEPLOY_DIR.mkdir(parents=True, exist_ok=True)
    (DEPLOY_DIR / "kustomization.yaml").write_text(
        "apiVersion: kustomize.config.k8s.io/v1beta1\n"
        "kind: Kustomization\nresources:\n  - deployment.yaml\n  - service.yaml\n"
    )
    (DEPLOY_DIR / "deployment.yaml").write_text(
        f"""apiVersion: apps/v1
kind: Deployment
metadata:
  name: {name}
  annotations:
    gitops.labs/source-commit: "{context['commit']}"
    gitops.labs/workflow-run: "{context['run_url']}"
spec:
  replicas: 1
  selector:
    matchLabels:
      app: {name}
  template:
    metadata:
      labels:
        app: {name}
    spec:
      imagePullSecrets:
        - name: ghcr-pull
      containers:
        - name: api
          image: {image}@{digest}
          ports:
            - containerPort: 8080
          readinessProbe:
            httpGet:
              path: /health
              port: 8080
          livenessProbe:
            httpGet:
              path: /health
              port: 8080
"""
    )
    (DEPLOY_DIR / "service.yaml").write_text(
        f"""apiVersion: v1
kind: Service
metadata:
  name: {name}
spec:
  selector:
    app: {name}
  ports:
    - port: 80
      targetPort: 8080
"""
    )


def has_staged_changes():
    run("git", "add", "deploy")
    return run("git", "diff", "--cached", "--quiet", check=False).returncode != 0


def bootstrap(context):
    prepare_main_checkout()
    if read_state() != "pending":
        print("Bootstrap already completed; nothing to do.")
        return
    head = run("git", "rev-parse", "HEAD", capture=True).stdout.strip()
    if head != context["commit"]:
        raise ValueError("main moved after the image was built; dispatch again")
    write_manifests(context)
    STATE_PATH.write_text('{"state":"complete"}\n')
    has_staged_changes()
    run("git", "commit", "-m", f"Deploy {context['name']} from {context['commit']}")
    run("git", "push", "origin", "HEAD:main")
    print(f"Initial deployment published for {context['commit']}.")


def ensure_commit_available(commit):
    if run("git", "cat-file", "-e", f"{commit}^{{commit}}", check=False).returncode:
        run("git", "fetch", "origin", commit)


def assert_main_matches_release(commit):
    # A comparação ignora deploy/ para aceitar merge, squash ou rebase.
    differs = run(
        "git", "diff", "--quiet", commit, "origin/main", "--", ".", ":(exclude)deploy",
        check=False,
    ).returncode
    if differs:
        raise ValueError(
            "Gate failed: the code on main differs from the release commit being deployed"
        )


def release(context):
    prepare_main_checkout()
    if read_state() != "complete":
        print("Bootstrap is pending; the initial deployment is handled by the CI.")
        return
    ensure_commit_available(context["commit"])
    assert_main_matches_release(context["commit"])
    write_manifests(context)
    if not has_staged_changes():
        print("Image is already deployed.")
        return
    run("git", "commit", "-m", f"Deploy {context['name']} from {context['commit']}")

    remote = run(
        "git", "ls-remote", "--heads", "origin", f"refs/heads/{PROMOTION_BRANCH}",
        capture=True,
    ).stdout.strip()
    expected = remote.split()[0] if remote else ""
    run(
        "git", "push", f"--force-with-lease=refs/heads/{PROMOTION_BRANCH}:{expected}",
        "origin", f"HEAD:{PROMOTION_BRANCH}",
    )
    body = (
        f"Source commit: {context['commit']}\n"
        f"Image: {context['image']}@{context['digest']}\n"
        f"Workflow: {context['run_url']}"
    )
    prs = json.loads(
        run(
            "gh", "pr", "list", "--repo", context["repository"], "--head", PROMOTION_BRANCH,
            "--base", "main", "--state", "open", "--json", "number", capture=True,
        ).stdout
    )
    if prs:
        run("gh", "pr", "edit", str(prs[0]["number"]), "--repo", context["repository"], "--body", body)
    else:
        run(
            "gh", "pr", "create", "--repo", context["repository"], "--base", "main",
            "--head", PROMOTION_BRANCH, "--title", f"Deploy {context['name']} to prd",
            "--body", body,
        )


def main(mode):
    context = read_context()
    if mode == "bootstrap":
        bootstrap(context)
    elif mode == "release":
        release(context)
    else:
        raise ValueError("Mode must be bootstrap or release")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "")
