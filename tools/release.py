#!/usr/bin/env python3
"""Release a Vitr-reviewed candidate of My CRM's canonical main.

status    where canonical main stands against origin/main.
prepare   the candidate is clean canonical main, fast-forwards the fetched origin/main,
          advances the 0.0.x release version consistently in package.json, package-lock.json
          and every canonical plugin and generated client manifest, carries an approved
          Vitr receipt for its code when its code changed, and passes the product suite,
          the release build and the release package check; the exact candidate is then
          pushed to refs/heads/release/<package.json version>, and the prepared record
          binds the baseline and the destination repository.
publish   once the newest ci.yml push run for that commit on that release branch completed
          with success and its `test` job succeeded, main is fast-forwarded to the candidate
          with a lease on the prepared baseline and read back.
ci-base   the commit a CI run's range starts from, from the GitHub event (used by ci.yml).

The release reads no specification. Vitr reviews protected effects with heightened
scrutiny at proposal and review and seals only a specification it will approve; the
release proceeds on the approved receipt for the candidate's code.

prepare --build-evidence PATH is the build's release: a build agent's checkout, detached at
the candidate, holds no implementer receipt. The build host's evidence
(pu-plugin-build-evidence/1, from the build's own release check) must name this project and
the candidate; it stands in for the receipt, and the record stores its sha256, its release
check verdict and its problems, which the build reports and which never stop the release.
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
# The build host's release-check evidence for a release on a build agent.
EVIDENCE_KIND = "pu-plugin-build-evidence/1"
PROJECT = "mycrm"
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


class ReleaseError(Exception):
    pass


# Git -----------------------------------------------------------------------

def run_git(root: Path, args) -> subprocess.CompletedProcess:
    """Every Git command this tool issues goes through this one runner."""
    return subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True)


def npm(root: Path, script: str) -> subprocess.CompletedProcess:
    """Every npm script this tool runs goes through this one runner."""
    return subprocess.run(["npm", "run", "--silent", script], cwd=root, capture_output=True, text=True)


def git(root: Path, *args: str) -> str:
    done = run_git(root, args)
    if done.returncode != 0:
        raise ReleaseError(f"git {' '.join(args)} failed: {done.stderr.strip()}")
    return done.stdout.strip()


def ancestor(root: Path, older: str, newer: str) -> bool:
    return run_git(root, ["merge-base", "--is-ancestor", older, newer]).returncode == 0


def is_commit(root: Path, value) -> bool:
    return (isinstance(value, str) and bool(HEX40.match(value)) and value != ZERO
            and run_git(root, ["cat-file", "-e", f"{value}^{{commit}}"]).returncode == 0)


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
    """The candidate's release version is 0.0.N past published main's patch number and every copy agrees."""
    package = show_json(root, candidate, "package.json")
    version = package.get("version")
    published = show_json(root, baseline, "package.json").get("version")
    if package.get("name") != PACKAGE:
        raise ReleaseError(f"package.json does not name {PACKAGE}")
    # Owner direction, Cody, 2026-12-05: every release of this code line is 0.0.N, and the
    # patch number continues past the published version's patch number.
    major, minor, patch = parse_version(version)
    if (major, minor) != (0, 0):
        raise ReleaseError(f"Release {version} must be a 0.0.x version")
    if patch <= parse_version(published)[2]:
        raise ReleaseError(f"Release {version} must advance the patch number past published {published}; bump the release version")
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

def next_version(current: str, published: str) -> str:
    """The deterministic release version: the current 0.0.N when it already advances past published
    main's patch number, otherwise published main's patch number plus one. Only the last component
    ever changes; no path increments another component or changes a public API contract version."""
    major, minor, patch = parse_version(current)
    base_major, base_minor, base_patch = parse_version(published)
    if (major, minor) != (0, 0) or (base_major, base_minor) != (0, 0):
        raise ReleaseError(f"Versions stay on the 0.0.x line: current {current}, published {published}")
    return current if patch > base_patch else f"0.0.{base_patch + 1}"


def write_version(root: Path) -> dict:
    """Write the deterministic release version into every copy release_versions checks."""
    published = show_json(root, BASELINE, "package.json").get("version")
    package_path = root / "package.json"
    package = json.loads(package_path.read_text(encoding="utf-8"))
    version = next_version(package.get("version"), published)
    paths = [package_path, root / "package-lock.json", *(root / CANONICAL / name for name in CANONICAL_MANIFESTS)]
    for path in paths:
        document = json.loads(path.read_text(encoding="utf-8"))
        document["version"] = version
        if path.name == "package-lock.json":
            document.setdefault("packages", {}).setdefault("", {})["version"] = version
        path.write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    built = npm(root, "build:clients")
    if built.returncode != 0:
        raise ReleaseError(f"npm run build:clients failed: {(built.stderr or built.stdout).strip()}")
    return {"version": version, "published_version": published}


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


def receipt_time(value) -> datetime | None:
    """A receipt's time in Vitr's canonical UTC form (YYYY-MM-DDTHH:MM:SSZ), or None."""
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return None
    return parsed.replace(tzinfo=timezone.utc) if parsed.strftime("%Y-%m-%dT%H:%M:%SZ") == value else None


def approved_receipt(root: Path, digest: str) -> dict:
    """The newest approved Vitr receipt for this code, by its time, whose approving review
    run record matches its specification seal, request, code and commit. No specification
    file is read."""
    found = []
    for receipt in read_records(sorted((root / ".vitr" / "receipts").glob("*.json"))):
        if receipt.get("kind") == "vitr-receipt/1" and receipt.get("code_sha256") == digest:
            if (not all(isinstance(receipt.get(key), str) and receipt[key] for key in ("spec", "request_sha256", "commit"))
                    or receipt_time(receipt.get("time")) is None):
                raise ReleaseError("The Vitr receipt for this code is malformed")
            found.append(receipt)
    if not found:
        raise ReleaseError(f"No approved Vitr receipt covers this candidate's code ({digest}); run tools/vitr review")
    receipt = max(found, key=lambda record: receipt_time(record["time"]))
    runs = read_records(sorted((root / ".vitr" / "runs").glob("*/run.json")))
    if not any(run.get("step") == "review" and run.get("status") == "COMPLETE" and run.get("verdict") == "APPROVED"
               and run.get("request_sha256") == receipt["request_sha256"] and run.get("spec") == receipt["spec"]
               and run.get("code_sha256") == receipt["code_sha256"] and run.get("commit") == receipt["commit"]
               for run in runs):
        raise ReleaseError("The approving review's run record is missing or does not match the receipt's "
                           "specification, code and request")
    return receipt


def build_evidence(path: Path, candidate: str) -> dict:
    """The build host's release-check evidence for this project's candidate, as the release
    record stores it: the file's sha256, its release check verdict and its problems. A REJECTED
    verdict or recorded problems are kept for the build's report; they never refuse."""
    try:
        data = Path(path).read_bytes()
        value = json.loads(data)
    except (OSError, ValueError) as error:
        raise ReleaseError(f"The build evidence is not readable JSON: {error}") from None
    if not isinstance(value, dict) or value.get("kind") != EVIDENCE_KIND:
        raise ReleaseError(f"The build evidence is not {EVIDENCE_KIND}")
    if value.get("project") != PROJECT:
        raise ReleaseError(f"The build evidence names project {value.get('project')!r}, not {PROJECT}")
    if value.get("commit") != candidate:
        raise ReleaseError("The build evidence names another commit than the candidate")
    check = value.get("release_check")
    verdict = check.get("verdict") if isinstance(check, dict) else None
    problems = value.get("problems")
    return {"sha256": hashlib.sha256(data).hexdigest(),
            # The host records no release check, or a malformed one, as null with its problems.
            "verdict": verdict if isinstance(verdict, str) else None,
            "problems": problems if isinstance(problems, list) else ["The build evidence's problems are not a list"]}


# Safety checks -------------------------------------------------------------

_COUNT = r"(?:[0-9]{1,6}|\?)"
_TARGET = r"tests/[A-Za-z0-9_-]{1,80}\.test\.mjs"
_GATE = re.compile(
    rf"CRM_GATE exit={_COUNT} (?:launch|missing|passed|malformed|"
    rf"target=(?P<target>{_TARGET}|unknown) tests={_COUNT} failed={_COUNT})(?!\w)"
)


def check_diagnostic(root: Path, output: str) -> str:
    """Keep test identities visible in short build reports. Never copy free-form messages here."""
    markers, locations, traces, fallback = {}, {}, {}, {}
    for match in _GATE.finditer(output):
        target = match.group("target")
        if target in (None, "unknown"):
            fallback[match.group()] = None
        elif (root / target).is_file():
            markers[match.group()] = None

    # Node's spec and TAP reporters both identify the failing test separately
    # from stack frames. An unrelated earlier trace must never displace it.
    for line in output.splitlines():
        hit = re.search(rf"({_TARGET}):([0-9]{{1,7}}):([0-9]{{1,6}})\b", line)
        if hit and (root / hit[1]).is_file():
            primary = line.lstrip().startswith(("test at ", "location:", "✖ ", "not ok "))
            (locations if primary else traces)[hit.group()] = None
    codes = dict.fromkeys(re.findall(
        r"\b(?:ERR_ASSERTION|ERR_TEST_FAILURE|ERR_TEST_TIMEOUT|ERR_MODULE_NOT_FOUND|"
        r"ECONNRESET|ECONNREFUSED|EADDRINUSE|EADDRNOTAVAIL|ENOENT|EROFS|EPERM|EACCES|"
        r"ETIMEDOUT|SIGKILL|SIGTERM|AssertionError|SyntaxError|TypeError|RangeError)\b", output))
    parts = [*markers, *list(codes)[:4], *(locations or traces), *fallback]
    return " ".join(parts)[:380] or "target=unknown"


def safety_checks(root: Path) -> list[str]:
    """The product suite (privacy, boundary, contracts, client parity and node tests), the
    release build and the release package check, before anything is pushed."""
    ran = []
    for script in SAFETY_CHECKS:
        try:
            done = npm(root, script)
        except OSError:
            raise ReleaseError(f"npm run {script} failed; nothing was pushed: launch failed") from None
        if done.returncode != 0:
            output = done.stdout + done.stderr
            detail = check_diagnostic(root, output)
            raise ReleaseError(f"npm run {script} failed; nothing was pushed: exit={done.returncode} {detail}\n{output[-2000:]}")
        ran.append(script)
    return ran


# Destination and CI status -------------------------------------------------

def github_name(url: str) -> str | None:
    match = re.match(r"^(?:git@github\.com:|ssh://git@github\.com/|https://github\.com/)([^/]+/[^/]+?)(?:\.git)?/?$", url)
    return match.group(1) if match else None


def destination(root: Path) -> dict:
    """The repository the release goes to: origin's one fetch URL, with any push URL naming
    the same GitHub repository."""
    urls = run_git(root, ["config", "--get-all", f"remote.{REMOTE}.url"]).stdout.split()
    pushes = run_git(root, ["config", "--get-all", f"remote.{REMOTE}.pushurl"]).stdout.split()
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


def prepare(root: Path, candidate: str, evidence_path: Path | None = None) -> dict:
    if not HEX40.match(candidate):
        raise ReleaseError("--candidate must be a full 40-character commit")
    # A build's release reads its own evidence; a build agent's checkout is detached at the candidate.
    evidence = build_evidence(evidence_path, candidate) if evidence_path is not None else None
    if evidence is None and run_git(root, ["symbolic-ref", "--quiet", "HEAD"]).stdout.strip() != "refs/heads/main":
        raise ReleaseError("Release from the canonical main checkout")
    if git(root, "status", "--porcelain=v1", "--untracked-files=all"):
        raise ReleaseError("The working tree is not clean; commit every change first")
    if git(root, "rev-parse", "HEAD") != candidate:
        raise ReleaseError("The candidate is not the checked-out HEAD commit" if evidence
                           else "The candidate is not the current main commit")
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
    # Non-code changes leave the reviewed code, and so its receipt, unaffected. A build's
    # release check evidence stands in for the receipt the build agent's checkout does not hold.
    receipt = None if evidence or digest == code_digest(root, baseline) else approved_receipt(root, digest)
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
    review = ({"build_evidence": evidence} if evidence
              else {"receipt": receipt and receipt.get("request_sha256")})
    record = {"kind": "mycrm-release/1", "candidate": candidate, "baseline": baseline, "branch": branch,
              **versions, "code_sha256": digest, **review,
              "safety_checks": checks, "destination": target, "prepared": utc_now()}
    path = record_path(root, candidate)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return record


def publish(root: Path, candidate: str, deadline_seconds: int, interval: float) -> dict:
    path = record_path(root, candidate)
    if not HEX40.match(candidate) or not path.is_file():
        raise ReleaseError("No prepared release for this candidate; run release:prepare first")
    record = json.loads(path.read_text(encoding="utf-8"))
    if record.get("candidate") != candidate or destination(root) != record.get("destination"):
        raise ReleaseError("The release destination changed since preparation; prepare again")
    repository = record["destination"]["repository"]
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
    record.update(published=utc_now(), run=latest.get("html_url"), main=remote[0])
    path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return record


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Release a Vitr-reviewed candidate of canonical main.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status", help="where main stands against origin/main")
    first = commands.add_parser("prepare", help="check versions, the receipt and the product, push the release branch")
    first.add_argument("--candidate", required=True)
    first.add_argument("--build-evidence", type=Path, default=None,
                       help="the build host's pu-plugin-build-evidence/1 file, in place of the Vitr receipt")
    second = commands.add_parser("publish", help="wait for CI, then fast-forward main")
    second.add_argument("--candidate", required=True)
    second.add_argument("--deadline", type=int, default=1800, help="seconds to wait for CI")
    second.add_argument("--interval", type=float, default=15.0, help="seconds between status reads")
    commands.add_parser("ci-base", help="the commit a CI run's range starts from")
    commands.add_parser("version", help="advance the last 0.0.x component past published main's and regenerate the clients")
    args = parser.parse_args(argv)
    try:
        root = Path(git(Path.cwd(), "rev-parse", "--show-toplevel"))
        if args.command == "ci-base":
            print(ci_base(root, os.environ))
            return 0
        if args.command == "status":
            result = status(root)
        elif args.command == "version":
            result = write_version(root)
        elif args.command == "prepare":
            result = prepare(root, args.candidate, args.build_evidence)
        else:
            result = publish(root, args.candidate, args.deadline, args.interval)
    except (ReleaseError, OSError, ValueError, KeyError) as error:
        print(f"release: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
