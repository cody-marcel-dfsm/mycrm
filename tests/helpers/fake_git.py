"""An in-process fake of the Git command interface tools/release.py uses.

Usage: python3 -B tests/helpers/fake_git.py <state.json> <working directory> <release.py arguments...>

The state file holds an in-memory repository: commits (parents, file tree, message) keyed by
40-hex ids, local refs, HEAD (a ref name or a detached commit), the working tree's status lines,
config values, origin's refs and whether a fetch fails. The harness loads tools/release.py by
path, replaces its `run_git`, `npm` and `code_digest` with this model, runs `main` in the working
directory, then writes the state back with every Git call and npm script it recorded. No Git
repository is created and no real `git` runs.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import re
import subprocess
import sys
from pathlib import Path

HEX40 = re.compile(r"^[0-9a-f]{40}$")
LINE = Path(__file__).resolve().parents[2]
NON_CODE = ("README.md", "LICENSE", "NOTICE")


class FakeGit:
    def __init__(self, state: dict, top: Path):
        self.state = state
        self.top = top
        state.setdefault("calls", [])
        state.setdefault("checks", [])

    # Model -----------------------------------------------------------------

    def commit_of(self, name: str) -> str | None:
        name = name.removesuffix("^{commit}")
        commits, refs = self.state["commits"], self.state["refs"]
        if name == "HEAD":
            head = self.state["head"]
            return refs.get(head) if head.startswith("refs/") else head
        for candidate in (name, f"refs/heads/{name}", f"refs/remotes/{name}"):
            if candidate in refs:
                return refs[candidate]
        if HEX40.match(name) and name in commits:
            return name
        return None

    def ancestors(self, commit: str) -> list[str]:
        """The commit and its ancestors, nearest first."""
        seen, queue = [], [commit]
        while queue:
            current = queue.pop(0)
            if current in seen:
                continue
            seen.append(current)
            queue.extend(self.state["commits"][current]["parents"])
        return seen

    # Commands --------------------------------------------------------------

    def run(self, args: list[str]) -> subprocess.CompletedProcess:
        self.state["calls"].append(list(args))
        try:
            out = self.dispatch(list(args))
        except Failure as failure:
            return subprocess.CompletedProcess(["git", *args], failure.code, "", f"fatal: {failure}\n")
        return subprocess.CompletedProcess(["git", *args], 0, out, "")

    def dispatch(self, args: list[str]) -> str:
        command, rest = args[0], args[1:]
        rest = [a for a in rest if a != "--quiet"] if command in ("fetch", "push", "symbolic-ref", "rev-parse") else rest
        if command == "rev-parse":
            if rest == ["--show-toplevel"]:
                return f"{self.top}\n"
            verify = "--verify" in rest
            names = [a for a in rest if a != "--verify"]
            if len(names) != 1:
                raise Unsupported(args)
            found = self.commit_of(names[0])
            if not found:
                raise Failure(f"ambiguous argument '{names[0]}': unknown revision", 1 if verify else 128)
            return f"{found}\n"
        if command == "symbolic-ref" and rest == ["HEAD"]:
            head = self.state["head"]
            if not head.startswith("refs/"):
                raise Failure("ref HEAD is not a symbolic ref", 1)
            return f"{head}\n"
        if command == "status" and rest == ["--porcelain=v1", "--untracked-files=all"]:
            return "".join(f"{line}\n" for line in self.state.get("status", []))
        if command == "config" and len(rest) == 2 and rest[0] == "--get-all":
            values = self.state.get("config", {}).get(rest[1], [])
            if not values:
                raise Failure(f"no value for {rest[1]}", 1)
            return "".join(f"{value}\n" for value in values)
        if command == "cat-file" and len(rest) == 2 and rest[0] == "-e":
            if not (rest[1].endswith("^{commit}") and rest[1][:-9] in self.state["commits"]):
                raise Failure(f"Not a valid object name {rest[1]}")
            return ""
        if command == "merge-base":
            if rest[0] == "--is-ancestor" and len(rest) == 3:
                older, newer = self.commit_of(rest[1]), self.commit_of(rest[2])
                if not older or not newer:
                    raise Failure("Not a valid commit name")
                if older not in self.ancestors(newer):
                    raise Failure("not an ancestor", 1)
                return ""
            if len(rest) == 2:
                left, right = self.commit_of(rest[0]), self.commit_of(rest[1])
                if not left or not right:
                    raise Failure("Not a valid commit name")
                mine = set(self.ancestors(left))
                common = next((c for c in self.ancestors(right) if c in mine), None)
                if not common:
                    raise Failure("no merge base", 1)
                return f"{common}\n"
        if command == "show" and len(rest) == 1 and ":" in rest[0]:
            revision, path = rest[0].split(":", 1)
            commit = self.commit_of(revision)
            files = self.state["commits"][commit]["files"] if commit else None
            if files is None or path not in files:
                raise Failure(f"path '{path}' does not exist in '{revision}'")
            return files[path]
        if command == "fetch" and len(rest) == 2 and rest[0] == "origin":
            if self.state.get("fetch_fails"):
                raise Failure("'origin' does not appear to be a git repository")
            source, _, destination = rest[1].lstrip("+").partition(":")
            remote = self.state["remote"]["refs"]
            if source not in remote:
                raise Failure(f"couldn't find remote ref {source}")
            self.state["refs"][destination] = remote[source]
            return ""
        if command == "ls-remote" and len(rest) == 2 and rest[0] == "origin":
            sha = self.state["remote"]["refs"].get(rest[1])
            return f"{sha}\t{rest[1]}\n" if sha else ""
        if command == "push":
            leases = [a for a in rest if a.startswith("--force-with-lease=")]
            plain = [a for a in rest if not a.startswith("--")]
            if len(plain) != 2 or plain[0] != "origin" or len(leases) > 1:
                raise Unsupported(args)
            source, _, destination = plain[1].partition(":")
            commit = self.commit_of(source)
            if not commit:
                raise Failure(f"src refspec {source} does not match any")
            remote = self.state["remote"]["refs"]
            if leases:
                ref, _, expected = leases[0].removeprefix("--force-with-lease=").partition(":")
                if ref != destination or remote.get(ref, "") != expected:
                    raise Failure(f"! [rejected] {source} -> {destination} (stale info)")
            elif destination in remote and remote[destination] not in self.ancestors(commit):
                raise Failure(f"! [rejected] {source} -> {destination} (non-fast-forward)")
            remote[destination] = commit
            return ""
        raise Unsupported(args)

    # npm -------------------------------------------------------------------

    def npm(self, script: str) -> subprocess.CompletedProcess:
        self.state["checks"].append(script)
        race = self.state.get("race")
        if race and script == "build":
            self.state["remote"]["refs"][race["ref"]] = race["at"]
        code = 1 if os.environ.get("FAIL_CHECK") == script else 0
        return subprocess.CompletedProcess(["npm", "run", script], code, "", f"{script} failed\n" if code else "")

    def code_digest(self, commit: str) -> str:
        """A stable digest of the commit's code: every path but specs/** and the plain documents."""
        files = self.state["commits"][self.commit_of(commit)]["files"]
        digest = hashlib.sha256()
        for path in sorted(path for path in files if not path.startswith("specs/") and path not in NON_CODE):
            digest.update(f"{path}\0{hashlib.sha256(files[path].encode()).hexdigest()}\n".encode())
        return digest.hexdigest()


class Failure(Exception):
    def __init__(self, message: str, code: int = 128):
        super().__init__(message)
        self.code = code


class Unsupported(Exception):
    def __init__(self, args):
        super().__init__(f"fake git does not implement: git {' '.join(args)}")


def load_release():
    spec = importlib.util.spec_from_file_location("release", LINE / "tools" / "release.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main(argv: list[str]) -> int:
    state_path, workdir, *arguments = argv
    state = json.loads(Path(state_path).read_text(encoding="utf-8"))
    workdir = Path(workdir).resolve()
    fake = FakeGit(state, workdir)
    release = load_release()
    release.run_git = lambda root, args: fake.run(list(args))
    release.npm = lambda root, script: fake.npm(script)
    release.code_digest = lambda root, commit: fake.code_digest(commit)
    os.chdir(workdir)
    try:
        code = release.main(arguments)
    finally:
        Path(state_path).write_text(json.dumps(state), encoding="utf-8")
    return code


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
