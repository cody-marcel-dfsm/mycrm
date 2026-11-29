#!/usr/bin/env python3
"""Release a Vitr-reviewed candidate of My CRM's canonical main.

status    where canonical main stands against origin/main.
prepare   the candidate is clean canonical main, fast-forwards the fetched origin/main,
          advances the release version consistently in package.json, package-lock.json
          and every canonical plugin and generated client manifest, carries an approved
          Vitr receipt for its code when its code changed, and passes the product suite,
          the release build and the release package check; the exact candidate is then
          pushed to refs/heads/release/<package.json version>, and the prepared record
          binds the baseline, the destination repository and the range's protected effects.
publish   once the newest ci.yml push run for that commit on that release branch completed
          with success and its `test` job succeeded, main is fast-forwarded to the candidate
          with a lease on the prepared baseline and read back.
ci-base   the commit a CI run's range starts from, from the GitHub event (used by ci.yml).

A range with protected effects (listed by any version of any specification in the range,
or classified by any completed review of one) is prepared like any other; publishing it
needs --owner-instruction with the owner's verbatim instruction covering those effects,
which publish records apart from the receipt.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HEX40 = re.compile(r"^[0-9a-f]{40}$")
ZERO = "0" * 40
VERSION = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
WORKFLOW = "ci.yml"
JOB = "test"
REMOTE = "origin"
BASELINE = "refs/remotes/origin/main"
PACKAGE = "my-crm"
# The canonical plugin manifests and every generated client package's manifests, each
# carrying the release version.
CANONICAL = "plugins/my-crm"
CLIENTS = {"claude": "clients/claude/plugins/my-crm", "codex": "clients/codex/plugins/my-crm",
           "copilot": "clients/copilot/products/my-crm", "gemini": "clients/gemini/extensions/my-crm",
           "muse": "clients/muse/plugins/my-crm"}
CANONICAL_MANIFESTS = (".bos-product.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json")
HOST_MANIFESTS = {"claude": (".claude-plugin/plugin.json",), "codex": (".codex-plugin/plugin.json",),
                  "copilot": ("plugin.json",), "gemini": ("gemini-extension.json",),
                  "muse": (".muse-plugin/plugin.json",)}
CLASSIFICATION_VALUES = {"api_version": ("none", "change"), "authentication": ("none", "authentication")}
# Product checks prepare runs over the exact candidate before anything is pushed.
SAFETY_CHECKS = ("test", "build", "check:release")
DIGEST = (
    "import sys\n"
    "from pathlib import Path\n"
    "from vitr import config, gitio\n"
    "root = Path(sys.argv[1]); c = config.load(root)\n"
    "code = gitio.code_paths(gitio.tree(root, sys.argv[2]), c.code_include, c.code_exclude)\n"
    "print(gitio.code_digest(code))\n"
)
PROTECTED = ("import json,sys\nfrom pathlib import Path\nfrom vitr import config\n"
             "print(json.dumps(config.load(Path(sys.argv[1])).protected_effects))\n")
SPECS = "import sys\nfrom pathlib import Path\nfrom vitr import config\nprint(config.load(Path(sys.argv[1])).specs)\n"


class ReleaseError(Exception):
    pass


# Git -----------------------------------------------------------------------

def git(root: Path, *args: str) -> str:
    done = subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True)
    if done.returncode != 0:
        raise ReleaseError(f"git {' '.join(args)} failed: {done.stderr.strip()}")
    return done.stdout.strip()


def ancestor(root: Path, older: str, newer: str) -> bool:
    return subprocess.run(["git", "-C", str(root), "merge-base", "--is-ancestor", older, newer],
                          capture_output=True).returncode == 0


def is_commit(root: Path, value) -> bool:
    return (isinstance(value, str) and bool(HEX40.match(value)) and value != ZERO
            and subprocess.run(["git", "-C", str(root), "cat-file", "-e", f"{value}^{{commit}}"],
                               capture_output=True).returncode == 0)


def show_json(root: Path, commit: str, path: str) -> dict:
    try:
        value = json.loads(git(root, "show", f"{commit}:{path}"))
    except ValueError as error:
        raise ReleaseError(f"{path} at {commit[:12]} is not readable JSON: {error}") from None
    if not isinstance(value, dict):
        raise ReleaseError(f"{path} at {commit[:12]} is not a JSON object")
    return value


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# Versions ------------------------------------------------------------------

def parse_version(value) -> tuple[int, int, int]:
    match = VERSION.match(value) if isinstance(value, str) else None
    if not match:
        raise ReleaseError(f"Release version must be canonical x.y.z: {value!r}")
    return tuple(int(part) for part in match.groups())


def release_versions(root: Path, baseline: str, candidate: str) -> dict:
    """The candidate's release version advances past published main and every copy agrees."""
    package = show_json(root, candidate, "package.json")
    version = package.get("version")
    published = show_json(root, baseline, "package.json").get("version")
    if package.get("name") != PACKAGE:
        raise ReleaseError(f"package.json does not name {PACKAGE}")
    if parse_version(version) <= parse_version(published):
        raise ReleaseError(f"Release {version} must be greater than published {published}; bump the release version")
    lock = show_json(root, candidate, "package-lock.json")
    if lock.get("version") != version or (lock.get("packages") or {}).get("", {}).get("version") != version:
        raise ReleaseError("package-lock.json does not carry the release version")
    for manifest in CANONICAL_MANIFESTS:
        document = show_json(root, candidate, f"{CANONICAL}/{manifest}")
        if document.get("name") != PACKAGE or document.get("version") != version:
            raise ReleaseError(f"{CANONICAL}/{manifest} does not carry the release version")
    for client, prefix in CLIENTS.items():
        generated = show_json(root, candidate, f"{prefix}/.bos-product.json")
        if generated.get("name") != PACKAGE or generated.get("client") != client or generated.get("version") != version:
            raise ReleaseError(f"The generated {client} package does not carry the release version")
        for manifest in HOST_MANIFESTS[client]:
            if show_json(root, candidate, f"{prefix}/{manifest}").get("version") != version:
                raise ReleaseError(f"{prefix}/{manifest} does not carry the release version")
    return {"version": version, "published_version": published}


# Vitr ----------------------------------------------------------------------

def vitr_python(root: Path, program: str, *args: str) -> str:
    """Run a program with Vitr's own code, from the venv tools/vitr installs."""
    if subprocess.run([str(root / "tools" / "vitr"), "--version"], capture_output=True).returncode != 0:
        raise ReleaseError("tools/vitr could not install or start Vitr")
    python = root / ".vitr" / "venv" / "bin" / "python"
    done = subprocess.run([str(python), "-I", "-c", program, str(root), *args], capture_output=True, text=True)
    if done.returncode != 0:
        raise ReleaseError(f"Vitr could not read the project: {done.stderr.strip()}")
    return done.stdout.strip()


def code_digest(root: Path, commit: str) -> str:
    """A commit's code digest, computed by Vitr's own code."""
    return vitr_python(root, DIGEST, commit)


def read_records(paths) -> list[dict]:
    records = []
    for path in paths:
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(value, dict):
            records.append(value)
    return records


def approved_receipt(root: Path, digest: str, seals) -> dict:
    """The approved Vitr receipt for this code, preferring one of the range's specifications."""
    found = []
    for receipt in read_records(sorted((root / ".vitr" / "receipts").glob("*.json"))):
        if receipt.get("kind") == "vitr-receipt/1" and receipt.get("code_sha256") == digest:
            if not all(isinstance(receipt.get(key), str) and receipt[key] for key in ("spec", "request_sha256", "commit")):
                raise ReleaseError("The Vitr receipt for this code is malformed")
            found.append(receipt)
    if not found:
        raise ReleaseError(f"No approved Vitr receipt covers this candidate's code ({digest}); run tools/vitr review")
    in_range = [receipt for receipt in found if receipt["spec"] in seals]
    return (in_range or found)[-1]


def valid_classifications(value, protected: tuple[str, ...]) -> bool:
    if not isinstance(value, dict):
        return False
    effects = value.get("protected_effects")
    return (all(value.get(key) in allowed for key, allowed in CLASSIFICATION_VALUES.items())
            and isinstance(effects, list) and all(effect in protected for effect in effects))


def range_specs(root: Path, baseline: str, candidate: str) -> dict[str, dict]:
    """Every version of every specification any commit in the range added or changed,
    including versions later revised or deleted, keyed by seal."""
    directory = vitr_python(root, SPECS).rstrip("/") + "/"
    found: dict[str, dict] = {}
    for commit in git(root, "rev-list", "--reverse", f"{baseline}..{candidate}").splitlines():
        changed = git(root, "diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-m",
                      "--diff-filter=AM", commit, "--", directory).splitlines()
        for path in dict.fromkeys(changed):
            if path.endswith(".json"):
                spec = show_json(root, commit, path)
                found[str(spec.get("seal"))] = {"path": path, "commit": commit, "spec": spec}
    return found


def protected_effects(root: Path, specs: dict[str, dict], receipt: dict | None) -> dict[str, list[str]]:
    """Every protected effect in the range: those any range specification version lists and
    those any completed review of one classified. Effects never retire within a range."""
    protected = tuple(json.loads(vitr_python(root, PROTECTED)))
    effects: dict[str, set[str]] = {}
    for entry in specs.values():
        listed = (entry["spec"].get("classifications") or {}).get("protected_effects") or []
        if listed:
            effects.setdefault(f"{entry['path']} at {entry['commit'][:12]}", set()).update(listed)
    runs = [record for record in read_records(sorted((root / ".vitr" / "runs").glob("*/run.json")))
            if record.get("step") == "review" and record.get("status") == "COMPLETE"]
    if receipt is not None:
        if receipt.get("spec") not in specs:
            raise ReleaseError("The receipt's specification is not one the release range carries")
        approving = [r for r in runs if r.get("request_sha256") == receipt["request_sha256"]
                     and r.get("verdict") == "APPROVED" and r.get("spec") == receipt["spec"]
                     and r.get("code_sha256") == receipt["code_sha256"] and r.get("commit") == receipt["commit"]
                     and valid_classifications(r.get("classifications"), protected)]
        if not approving:
            raise ReleaseError("The approving review's run record or classifications are missing or do not "
                               "match the receipt's specification, code and request")
    for record in runs:
        if record.get("spec") in specs:
            classifications = record.get("classifications")
            if not valid_classifications(classifications, protected):
                raise ReleaseError(f"Review {record.get('run')} has no valid classifications")
            listed = classifications.get("protected_effects") or []
            if listed:
                effects.setdefault(f"review {record.get('run')}", set()).update(listed)
    return {source: sorted(names) for source, names in effects.items()}


def owner_instruction_record(path: Path, candidate: str, destination: str, effects: dict[str, list[str]]) -> dict:
    """The owner's verbatim instruction, given for this candidate and destination, covering every effect."""
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise ReleaseError(f"The owner instruction file is not readable JSON: {error}") from None
    if not isinstance(document, dict) or document.get("kind") != "mycrm-owner-instruction/1":
        raise ReleaseError("The owner instruction must be a mycrm-owner-instruction/1 record")
    text = document.get("instruction")
    if not isinstance(text, str) or not text.strip():
        raise ReleaseError("The owner instruction record has no verbatim instruction")
    if document.get("candidate") != candidate:
        raise ReleaseError("The owner instruction was given for a different candidate")
    if document.get("destination") != destination:
        raise ReleaseError(f"The owner instruction names a different destination than {destination}")
    required = {name for names in effects.values() for name in names}
    covered = document.get("effects")
    if not isinstance(covered, list) or not required <= set(covered):
        raise ReleaseError("The owner instruction does not cover: "
                           + ", ".join(sorted(required - set(covered if isinstance(covered, list) else []))))
    return {"instruction": text, "effects": sorted(set(covered)), "candidate": candidate, "destination": destination,
            "sha256": hashlib.sha256(text.encode()).hexdigest(), "source": str(path)}


# Safety checks -------------------------------------------------------------

def safety_checks(root: Path) -> list[str]:
    """The product suite (privacy, boundary, contracts, client parity and node tests), the
    release build and the release package check, before anything is pushed."""
    ran = []
    for script in SAFETY_CHECKS:
        done = subprocess.run(["npm", "run", "--silent", script], cwd=root, capture_output=True, text=True)
        if done.returncode != 0:
            raise ReleaseError(f"npm run {script} failed; nothing was pushed:\n{(done.stdout + done.stderr)[-2000:]}")
        ran.append(script)
    return ran


# Destination and CI status -------------------------------------------------

def github_name(url: str) -> str | None:
    match = re.match(r"^(?:git@github\.com:|ssh://git@github\.com/|https://github\.com/)([^/]+/[^/]+?)(?:\.git)?/?$", url)
    return match.group(1) if match else None


def destination(root: Path) -> dict:
    """The repository the release goes to: origin's one fetch URL, with any push URL naming
    the same GitHub repository."""
    urls = subprocess.run(["git", "-C", str(root), "config", "--get-all", f"remote.{REMOTE}.url"],
                          capture_output=True, text=True).stdout.split()
    pushes = subprocess.run(["git", "-C", str(root), "config", "--get-all", f"remote.{REMOTE}.pushurl"],
                            capture_output=True, text=True).stdout.split()
    if len(urls) != 1 or len(pushes) > 1:
        raise ReleaseError(f"{REMOTE} must have exactly one URL and at most one push URL")
    repository = github_name(urls[0])
    if not repository:
        raise ReleaseError(f"{REMOTE} is not a GitHub repository: {urls[0]}")
    if pushes and github_name(pushes[0]) != repository:
        raise ReleaseError(f"{REMOTE}'s push URL names a different repository than {repository}")
    return {"url": urls[0], "push_url": pushes[0] if pushes else urls[0], "repository": repository}


def api_get(path: str) -> dict:
    """Unauthenticated public REST read."""
    base = os.environ.get("RELEASE_GITHUB_API", "https://api.github.com").rstrip("/")
    request = urllib.request.Request(base + path, headers={"Accept": "application/vnd.github+json",
                                                           "User-Agent": "my-crm-release"})
    with urllib.request.urlopen(request, timeout=30) as response:
        body = json.load(response)
    if not isinstance(body, dict):
        raise ValueError("GitHub returned a non-object response")
    return body


def workflow_runs(repository: str, candidate: str, branch: str) -> list[dict]:
    """The push runs of ci.yml for one commit on one branch of one repository."""
    body = api_get(f"/repos/{repository}/actions/workflows/{WORKFLOW}/runs"
                   f"?event=push&head_sha={candidate}&branch={branch}&per_page=20")
    return [run for run in body.get("workflow_runs", [])
            if run.get("head_sha") == candidate and run.get("head_branch") == branch and run.get("event") == "push"
            and (run.get("repository") or {}).get("full_name") == repository]


def job_succeeded(repository: str, run: dict) -> bool:
    """The run's latest attempt has a `test` job that completed with success."""
    body = api_get(f"/repos/{repository}/actions/runs/{run['id']}/jobs?filter=latest&per_page=100")
    jobs = [job for job in body.get("jobs", []) if job.get("name") == JOB and job.get("head_sha") == run.get("head_sha")]
    return bool(jobs) and all(job.get("status") == "completed" and job.get("conclusion") == "success" for job in jobs)


# CI range base -------------------------------------------------------------

def ci_base(root: Path, environment) -> str:
    """The commit the CI run's range starts from. Pull requests use the merge base with their base branch; pushes to
    main use the event's previous head; a release branch, or a newly created branch, uses
    the fetched origin/main. A missing, unknown or non-ancestor base fails."""
    try:
        event = json.loads(Path(environment["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    except (KeyError, OSError, ValueError) as error:
        raise ReleaseError(f"The GitHub event is unreadable: {error}") from None
    ref = environment.get("GITHUB_REF", "")
    head = git(root, "rev-parse", "HEAD")
    if isinstance(event.get("pull_request"), dict):
        base = (event["pull_request"].get("base") or {}).get("sha")
        if is_commit(root, base):
            base = git(root, "merge-base", base, head)
    elif ref.startswith("refs/heads/release/") or event.get("created") is True or event.get("before") == ZERO:
        base = git(root, "rev-parse", "--verify", "--quiet", f"{BASELINE}^{{commit}}")
    else:
        base = event.get("before")
    if not is_commit(root, base):
        raise ReleaseError(f"The range base is unavailable: {base!r}")
    if not ancestor(root, base, head):
        raise ReleaseError(f"The range base {base} is not an ancestor of {head}")
    return base


# Commands ------------------------------------------------------------------

def record_path(root: Path, candidate: str) -> Path:
    return root / ".vitr" / "releases" / f"{candidate}.json"


def status(root: Path) -> dict:
    commit = git(root, "rev-parse", "HEAD")
    result = {"kind": "mycrm-release-status/1", "candidate_commit": commit}
    try:
        baseline = git(root, "rev-parse", f"{BASELINE}^{{commit}}")
    except ReleaseError:
        return dict(result, state="BASELINE_UNAVAILABLE", reason="Fetch origin/main before releasing")
    result["published_baseline"] = baseline
    if git(root, "status", "--porcelain=v1", "--untracked-files=all"):
        return dict(result, state="PREPARE", reason="Uncommitted work remains; commit it")
    if ancestor(root, commit, baseline):
        return dict(result, state="NO_CHANGES", reason="The candidate is already published main")
    if not ancestor(root, baseline, commit):
        return dict(result, state="INTEGRATE", reason="Integrate origin/main first")
    return dict(result, state="PREPARE", reason="Committed work awaits release")


def prepare(root: Path, candidate: str) -> dict:
    if not HEX40.match(candidate):
        raise ReleaseError("--candidate must be a full 40-character commit")
    if git(root, "symbolic-ref", "--quiet", "HEAD") != "refs/heads/main":
        raise ReleaseError("Release from the canonical main checkout")
    if git(root, "status", "--porcelain=v1", "--untracked-files=all"):
        raise ReleaseError("The working tree is not clean; commit every change first")
    if git(root, "rev-parse", "HEAD") != candidate:
        raise ReleaseError("The candidate is not the current main commit")
    target = destination(root)
    git(root, "fetch", "--quiet", REMOTE, f"+refs/heads/main:{BASELINE}")
    baseline = git(root, "rev-parse", BASELINE)
    if baseline == candidate or ancestor(root, candidate, baseline):
        raise ReleaseError("The candidate is already published main")
    if not ancestor(root, baseline, candidate):
        raise ReleaseError("The candidate does not fast-forward origin/main; integrate origin/main first")
    versions = release_versions(root, baseline, candidate)
    branch = f"release/{versions['version']}"
    existing = git(root, "ls-remote", REMOTE, f"refs/heads/{branch}").split()
    if existing and existing[0] != candidate:
        raise ReleaseError(f"{branch} already exists at {existing[0]}; release a new version")
    digest = code_digest(root, candidate)
    # Non-code changes leave the reviewed code, and so its receipt, unaffected.
    specs = range_specs(root, baseline, candidate)
    receipt = None if digest == code_digest(root, baseline) else approved_receipt(root, digest, specs)
    effects = protected_effects(root, specs, receipt)
    checks = safety_checks(root)
    if git(root, "status", "--porcelain=v1", "--untracked-files=all") or git(root, "rev-parse", "HEAD") != candidate:
        raise ReleaseError("The checks changed the checkout; nothing was pushed")
    if not existing:
        # Created only while still absent: a release ref someone else created meanwhile is kept.
        git(root, "push", "--quiet", f"--force-with-lease=refs/heads/{branch}:", REMOTE,
            f"{candidate}:refs/heads/{branch}")
    remote = git(root, "ls-remote", REMOTE, f"refs/heads/{branch}").split()
    if not remote or remote[0] != candidate:
        raise ReleaseError(f"{branch} reads back {remote[:1]}, not {candidate}")
    record = {"kind": "mycrm-release/1", "candidate": candidate, "baseline": baseline, "branch": branch,
              **versions, "code_sha256": digest, "receipt": receipt and receipt.get("request_sha256"),
              "safety_checks": checks, "destination": target,
              "protected_effects": effects, "owner_instruction": None, "prepared": utc_now()}
    path = record_path(root, candidate)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return record


def publish(root: Path, candidate: str, deadline_seconds: int, interval: float,
            owner_instruction: Path | None = None) -> dict:
    path = record_path(root, candidate)
    if not HEX40.match(candidate) or not path.is_file():
        raise ReleaseError("No prepared release for this candidate; run release:prepare first")
    record = json.loads(path.read_text(encoding="utf-8"))
    if record.get("candidate") != candidate or destination(root) != record.get("destination"):
        raise ReleaseError("The release destination changed since preparation; prepare again")
    repository = record["destination"]["repository"]
    effects = record.get("protected_effects") or {}
    instruction = None
    if effects:
        if owner_instruction is None:
            listed = "; ".join(f"{source}: {', '.join(names)}" for source, names in effects.items())
            raise ReleaseError("Protected effects need --owner-instruction with the owner's verbatim "
                               f"instruction covering them: {listed}")
        instruction = owner_instruction_record(owner_instruction, candidate, f"{repository}:refs/heads/main", effects)
    deadline = time.monotonic() + deadline_seconds
    while True:
        try:
            runs, reason = workflow_runs(repository, candidate, record["branch"]), "no completed run yet"
            latest = None
            if runs:
                # The newest run (and its newest attempt) decides; an older success never
                # stands in for a later run that is still going or did not succeed.
                latest = max(runs, key=lambda run: (run.get("id", 0), run.get("run_attempt", 1)))
                if latest.get("status") == "completed":
                    if latest.get("conclusion") != "success":
                        raise ReleaseError(f"{WORKFLOW} concluded {latest.get('conclusion')} for {candidate}: "
                                           f"{latest.get('html_url')}")
                    if not job_succeeded(repository, latest):
                        raise ReleaseError(f"{WORKFLOW} has no successful {JOB} job for {candidate}: "
                                           f"{latest.get('html_url')}")
                    break
                reason = f"the newest run is {latest.get('status')}"
        except (urllib.error.URLError, OSError, ValueError, KeyError) as error:
            reason = f"status read failed: {error}"
        if time.monotonic() >= deadline:
            raise ReleaseError(f"{WORKFLOW} did not succeed for {candidate} within {deadline_seconds} s ({reason})")
        time.sleep(interval)
    git(root, "push", "--quiet", f"--force-with-lease=refs/heads/main:{record['baseline']}",
        REMOTE, f"{candidate}:refs/heads/main")
    remote = git(root, "ls-remote", REMOTE, "refs/heads/main").split()
    if not remote or remote[0] != candidate:
        raise ReleaseError(f"Remote main reads back {remote[:1]}, not {candidate}")
    git(root, "fetch", "--quiet", REMOTE, f"+refs/heads/main:{BASELINE}")
    record.update(published=utc_now(), run=latest.get("html_url"), main=remote[0], owner_instruction=instruction)
    path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return record


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Release a Vitr-reviewed candidate of canonical main.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status", help="where main stands against origin/main")
    first = commands.add_parser("prepare", help="check versions, the receipt and the product, push the release branch")
    first.add_argument("--candidate", required=True)
    second = commands.add_parser("publish", help="wait for CI, then fast-forward main")
    second.add_argument("--candidate", required=True)
    second.add_argument("--owner-instruction", type=Path)
    second.add_argument("--deadline", type=int, default=1800, help="seconds to wait for CI")
    second.add_argument("--interval", type=float, default=15.0, help="seconds between status reads")
    commands.add_parser("ci-base", help="the commit a CI run's range starts from")
    args = parser.parse_args(argv)
    try:
        root = Path(git(Path.cwd(), "rev-parse", "--show-toplevel"))
        if args.command == "ci-base":
            print(ci_base(root, os.environ))
            return 0
        if args.command == "status":
            result = status(root)
        elif args.command == "prepare":
            result = prepare(root, args.candidate)
        else:
            result = publish(root, args.candidate, args.deadline, args.interval, args.owner_instruction)
    except (ReleaseError, OSError, ValueError, KeyError) as error:
        print(f"release: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
