#!/usr/bin/env python3
"""Ship canonical main's committed HEAD to My CRM's build on the build host.

ship      on clean canonical main whose HEAD contains the fetched origin/main, submit HEAD to
          the build service and observe the build to its terminal status.
--resume  observe an existing ticket again: GET first, as the host requires after a lost
          response; only a 404 (the host never recorded the upload) re-sends the ticket's
          stored, byte-identical request under the same id.

The build runs My CRM's categories and then its own release:prepare and release:publish on
the code line, where the implementation's Vitr receipt already is. Nothing here uploads
review material. The observation deadline is this client's waiting limit only; the host keeps
the build's SLA clock from its original admission.

Wire contract: the build host's published client, admission host-owned-deterministic-source-v1.
The configuration (~/.config/bos-build/client.json: endpoint, certificate_sha256, token) is the
machine's existing build client enrollment; the token never leaves the authenticated request.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.parse
import uuid
from pathlib import Path

ADMISSION = "host-owned-deterministic-source-v1"
IN_PROGRESS = ("QUEUED", "PENDING", "RUNNING", "ADMITTING")
CONFIG = Path.home() / ".config/bos-build/client.json"
TICKETS = Path.home() / ".config/bos-build/tickets"
MAX_REQUEST = 65536
MAX_RESPONSE = 16 * 1024 * 1024


class ShipError(Exception):
    pass


class HTTPStatus(ShipError):
    def __init__(self, status: int, body: str):
        super().__init__(f"Build service HTTP {status}: {body[:2000]}")
        self.status = status


def git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", "--no-replace-objects", "-C", str(repo), *args], check=True,
                          capture_output=True, text=True, timeout=600).stdout.strip()


class Client:
    def __init__(self, config: dict):
        if set(config) - {"endpoint", "certificate_sha256", "token"} or not all(
                isinstance(config.get(key), str) and config[key] for key in ("endpoint", "certificate_sha256", "token")):
            raise ShipError("The build client configuration needs endpoint, certificate_sha256 and token")
        url = urllib.parse.urlsplit(config["endpoint"])
        if url.scheme != "https" or url.path not in ("", "/") or url.username or url.query or url.fragment:
            raise ShipError("The build endpoint must be an HTTPS origin")
        self.config, self.url = config, url

    def request(self, path: str, body=None, headers=None) -> dict:
        # The pinned certificate is checked BEFORE the bearer token is sent, on every connection.
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
        connection = http.client.HTTPSConnection(self.url.hostname, self.url.port or 443, context=context, timeout=600)
        try:
            connection.connect()
            actual = hashlib.sha256(connection.sock.getpeercert(binary_form=True)).hexdigest()
            if actual != self.config["certificate_sha256"]:
                raise ShipError("The build host's certificate does not match the configured pin; nothing was sent")
            connection.request("POST" if body is not None else "GET", path, body=body,
                               headers={"Authorization": "Bearer " + self.config["token"], **(headers or {})})
            response = connection.getresponse()
            data = response.read(MAX_RESPONSE + 1)
        except (OSError, http.client.HTTPException) as error:
            raise ShipError(f"Build service unreachable: {type(error).__name__}") from None
        finally:
            connection.close()
        if len(data) > MAX_RESPONSE:
            raise ShipError("Build service response too large")
        # No redirect is followed: any non-200 answer is reported as it is.
        if response.status != 200:
            raise HTTPStatus(response.status, data.decode(errors="replace"))
        try:
            return json.loads(data)
        except ValueError:
            raise ShipError("Build service returned a response that is not JSON") from None


def load_config(path: Path) -> Client:
    try:
        return Client(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError) as error:
        raise ShipError(f"No usable build client configuration at {path}: {type(error).__name__}") from None


def candidate(repo: Path) -> str:
    """Canonical main's HEAD, clean and containing the freshly fetched origin/main."""
    if git(repo, "rev-parse", "--abbrev-ref", "HEAD") != "main":
        raise ShipError("ship runs on canonical main")
    if git(repo, "status", "--porcelain=v1", "--untracked-files=all"):
        raise ShipError("Commit every change first: the working tree is not clean")
    git(repo, "fetch", "--quiet", "origin", "main")
    head = git(repo, "rev-parse", "--verify", "HEAD^{commit}")
    baseline = git(repo, "rev-parse", "--verify", "refs/remotes/origin/main^{commit}")
    if subprocess.run(["git", "-C", str(repo), "merge-base", "--is-ancestor", baseline, head]).returncode != 0:
        raise ShipError("HEAD lacks the fetched origin/main; integrate origin/main, test and review, then ship")
    return head


def project(info: dict, origin: str) -> tuple[str, dict]:
    if info.get("admission") != ADMISSION or "build" not in (info.get("purposes") or []):
        raise ShipError("The build host does not advertise " + ADMISSION + " builds")
    lines = info.get("projects")
    if not isinstance(lines, dict):
        raise ShipError("The build host lists no enrolled projects")
    found = [(name, line) for name, line in sorted(lines.items())
             if isinstance(line, dict) and origin in (line.get("allowed_source_urls") or [])]
    if len(found) != 1:
        raise ShipError("This repository's origin is " + ("enrolled more than once" if found else "not enrolled")
                        + " on the build host")
    return found[0]


def request_bytes(text: str, title: str) -> bytes:
    session = next((os.environ[name] for name in ("CLAUDE_SESSION_ID", "CODEX_SESSION_ID", "BOS_WORK_SESSION")
                    if os.environ.get(name)), "work-" + uuid.uuid4().hex)
    header = json.dumps({"title": title[:120], "host": socket.gethostname().split(".")[0], "session": session})
    value = ("Build-Context: " + header + "\n").encode() + text.encode("utf-8")
    if not 1 <= len(value) <= MAX_REQUEST:
        raise ShipError(f"The build request must be 1..{MAX_REQUEST} UTF-8 bytes")
    return value


def write_ticket(path: Path, ticket: dict) -> None:
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as stream:
        json.dump(ticket, stream, indent=2)
        stream.flush()
        os.fsync(stream.fileno())


def upload(client: Client, repo: Path, ticket: dict, base: str) -> dict:
    """POST the ticket's metadata line and a bundle of refs/heads/candidate at its commit."""
    with tempfile.TemporaryDirectory(prefix="mycrm-ship-") as folder:
        export = Path(folder) / "export.git"
        subprocess.run(["git", "init", "-q", "--bare", str(export)], check=True, capture_output=True, timeout=30)
        # Borrow the objects: nothing is copied and no ref or index changes in the checkout.
        (export / "objects/info/alternates").write_text(git(repo, "rev-parse", "--absolute-git-dir") + "/objects\n")
        git(export, "update-ref", "refs/heads/candidate", ticket["commit"])
        revisions = ["refs/heads/candidate"]
        try:
            git(export, "cat-file", "-e", base + "^{commit}")
            revisions.append("^" + git(export, "rev-parse", base + "^"))
        except subprocess.CalledProcessError:
            pass  # A complete bundle when the host's base, or its parent, is not here.
        bundle = Path(folder) / "candidate.bundle"
        git(export, "bundle", "create", str(bundle), *revisions)
        metadata = {key: value for key, value in ticket.items() if key not in ("request_text", "path")}
        payload = Path(folder) / "payload"
        with payload.open("wb") as output, bundle.open("rb") as source:
            output.write(json.dumps(dict(metadata, request=ticket["request_text"])).encode() + b"\n")
            shutil.copyfileobj(source, output)
        with payload.open("rb") as body:
            return client.request("/v1/builds/" + ticket["id"], body,
                                  {"Content-Length": str(payload.stat().st_size),
                                   "Content-Type": "application/octet-stream"})


def bound(result: dict, ticket: dict) -> dict:
    # Commit and tree are always present; id and request digest are checked whenever the host returns them.
    if (result.get("commit") != ticket["commit"] or result.get("tree") != ticket["tree"]
            or any(key in result and result[key] != ticket[key] for key in ("id", "request_sha256"))):
        raise ShipError("The build result does not belong to this ticket")
    return result


def observe(client: Client, ticket: dict, deadline_seconds: float, interval: float, out) -> dict:
    """Poll the ticket's build to a terminal status within this observation deadline."""
    deadline = time.monotonic() + deadline_seconds
    while True:
        result = bound(client.request("/v1/builds/" + ticket["id"]), ticket)
        print(json.dumps(result), file=out, flush=True)
        if result.get("status") not in IN_PROGRESS:
            return result
        if time.monotonic() + interval > deadline:
            raise ShipError(f"The build is still {result.get('status')} after {deadline_seconds:g} s; the ticket is kept: "
                            "resume with npm run ship -- --resume " + ticket["path"])
        time.sleep(interval)


def ship(repo: Path, client: Client, request_text: str, tickets: Path, deadline: float, interval: float, out) -> dict:
    commit = candidate(repo)
    origin = git(repo, "remote", "get-url", "origin")
    info = client.request("/v1/info")
    name, line = project(info, origin)
    request = request_bytes(request_text or git(repo, "log", "-1", "--format=%B", commit),
                            git(repo, "log", "-1", "--format=%s", commit))
    ticket = {"id": uuid.uuid4().hex, "endpoint": client.config["endpoint"], "commit": commit,
              "tree": git(repo, "rev-parse", commit + "^{tree}"), "purpose": "build", "implementation_proposal": None,
              "admission": ADMISSION, "request_sha256": hashlib.sha256(request).hexdigest(), "project": name,
              "request_text": request.decode("utf-8")}
    path = tickets / (commit + "-" + ticket["id"] + ".json")
    # Written before anything is uploaded, so an uncertain upload is always resumable.
    write_ticket(path, ticket)
    ticket["path"] = str(path)
    print(json.dumps({"ticket": str(path), "project": name, "commit": commit}), file=out, flush=True)
    try:
        upload(client, repo, ticket, line.get("base", ""))
    except HTTPStatus as error:
        if error.status != 503:
            raise
        # The host may have accepted it; its status is the answer.
    return observe(client, ticket, deadline, interval, out)


def resume(repo: Path, client: Client, path: Path, deadline: float, interval: float, out) -> dict:
    ticket = json.loads(path.read_text(encoding="utf-8"))
    if ticket.get("endpoint") != client.config["endpoint"]:
        raise ShipError("The ticket belongs to another build endpoint")
    if hashlib.sha256(ticket["request_text"].encode("utf-8")).hexdigest() != ticket["request_sha256"]:
        raise ShipError("The ticket's stored request does not match its digest")
    ticket["path"] = str(path)
    try:
        bound(client.request("/v1/builds/" + ticket["id"]), ticket)
    except HTTPStatus as error:
        if error.status != 404:
            raise
        # The host never recorded the upload: re-send the identical request under the same id.
        info = client.request("/v1/info")
        _name, line = project(info, git(repo, "remote", "get-url", "origin"))
        upload(client, repo, ticket, line.get("base", ""))
    return observe(client, ticket, deadline, interval, out)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Ship canonical main's HEAD to My CRM's build.")
    parser.add_argument("--resume", metavar="TICKET", help="observe (and if unknown to the host, re-send) a kept ticket")
    parser.add_argument("--request-file", help="what this change is for; defaults to HEAD's commit message")
    parser.add_argument("--config", default=os.environ.get("MYCRM_BUILD_CONFIG", str(CONFIG)))
    parser.add_argument("--tickets", default=os.environ.get("MYCRM_BUILD_TICKETS", str(TICKETS)))
    parser.add_argument("--deadline", type=float, default=1800.0, help="seconds to observe the build")
    parser.add_argument("--interval", type=float, default=15.0, help="seconds between status reads")
    args = parser.parse_args(argv)
    os.umask(0o077)
    try:
        repo = Path(git(Path.cwd(), "rev-parse", "--show-toplevel"))
        client = load_config(Path(args.config))
        if args.resume:
            result = resume(repo, client, Path(args.resume), args.deadline, args.interval, sys.stdout)
        else:
            text = Path(args.request_file).read_text(encoding="utf-8") if args.request_file else ""
            result = ship(repo, client, text, Path(args.tickets), args.deadline, args.interval, sys.stdout)
    except (ShipError, OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        print(f"ship: {error}", file=sys.stderr)
        return 1
    if result.get("status") != "SUCCESS":
        print(f"ship: the build ended {result.get('status')}" + (f" ({result['job']} #{result.get('number')})"
              if result.get("job") else ""), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
