// tools/ship.py against synthetic repositories (a bare local origin) and a local TLS stand-in for
// the build host, with a throwaway certificate and token. No real identity or credential is used.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const line = new URL("../", import.meta.url).pathname.replace(/\/$/, "");
const TOKEN = "test-token-" + "0".repeat(16);
const ADMISSION = "host-owned-deterministic-source-v1";

async function folder(t, prefix) {
  const path = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function repository(t) {
  const root = await folder(t, "mycrm-ship-");
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main", repo);
  for (const [key, value] of [["user.email", "ship@example.com"], ["user.name", "Ship Test"], ["commit.gpgsign", "false"]]) {
    git(repo, "config", key, value);
  }
  git(repo, "remote", "add", "origin", origin);
  const commit = async (name, text) => {
    await writeFile(join(repo, name), text);
    git(repo, "add", name);
    git(repo, "commit", "-q", "-m", `Change ${name}`);
    return git(repo, "rev-parse", "HEAD");
  };
  const base = await commit("a.txt", "a\n");
  git(repo, "push", "-q", "origin", "main");
  return { root, origin, repo, base, commit };
}

// A build host stand-in: `answers` decides each response; every request is recorded.
async function buildHost(t, answers) {
  const dir = await folder(t, "mycrm-ship-tls-");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-days", "1",
    "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  const cert = await readFile(join(dir, "cert.pem"));
  const der = Buffer.from(cert.toString().replace(/-----[^-]+-----|\s/g, ""), "base64");
  const requests = [];
  const server = createServer({ key: await readFile(join(dir, "key.pem")), cert }, (request, response) => {
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const entry = { method: request.method, path: request.url, authorization: request.headers.authorization, body };
      requests.push(entry);
      // An answer is [status, value, delay ms, trickle ms per byte, Connection: close]; a value { raw }
      // is sent as written.
      const [status, value, delay = 0, trickle = 0, close = false] = answers(entry, requests);
      const text = Buffer.from(value?.raw ?? JSON.stringify(value));
      setTimeout(() => {
        response.writeHead(status, { "content-type": "application/json", "content-length": text.length,
          ...(close ? { connection: "close" } : {}),
          ...(status === 302 ? { location: "https://example.invalid/" } : {}) });
        if (!trickle) return response.end(text);
        let at = 0;
        const timer = setInterval(() => {
          if (response.destroyed || at >= text.length) { clearInterval(timer); return response.end(); }
          response.write(text.subarray(at, ++at));
        }, trickle);
      }, delay);
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `https://127.0.0.1:${server.address().port}`;
  const pin = createHash("sha256").update(der).digest("hex");
  return { endpoint, pin, requests };
}

const info = origin => ({ admission: ADMISSION, purposes: ["build"],
  projects: { mycrm: { base: "0".repeat(40), allowed_source_urls: [origin] }, bos: { base: "1".repeat(40), allowed_source_urls: [`${["git", "github.com"].join("@")}:o/bos.git`] } } });

// Decodes an upload: the first line is the metadata, the rest a Git bundle.
function upload(entry) {
  const at = entry.body.indexOf(10);
  return { metadata: JSON.parse(entry.body.subarray(0, at).toString()), bundle: entry.body.subarray(at + 1) };
}

// An ordinary host: info, then an accepted upload, then the given status sequence for the ticket.
function host(origin, statuses, { post = () => [200, { status: "QUEUED" }] } = {}) {
  let ticket = null;
  let reads = 0;
  return entry => {
    if (entry.path === "/v1/info") return [200, info(origin)];
    if (entry.method === "POST") {
      ticket = upload(entry).metadata;
      return post(entry);
    }
    const status = statuses[Math.min(reads++, statuses.length - 1)];
    if (status === 404) return [404, { error: "Unknown route or ticket" }];
    return [200, { id: ticket?.id, commit: ticket?.commit, tree: ticket?.tree, request_sha256: ticket?.request_sha256,
      status, job: "mycrm-bug-fix", number: 7 }];
  };
}

async function ship(r, h, args = [], { pin = h.pin, config = null } = {}) {
  const dir = await folder({ after: () => {} }, "mycrm-ship-config-");
  const path = join(dir, "client.json");
  await writeFile(path, JSON.stringify(config ?? { endpoint: h.endpoint, certificate_sha256: pin, token: TOKEN }));
  const tickets = join(r.root, "tickets");
  try {
    const { stdout, stderr } = await run("python3", [join(line, "tools/ship.py"), "--config", path, "--tickets", tickets,
      "--interval", "0.05", "--deadline", "5", ...args], { cwd: r.repo });
    return { code: 0, stdout, stderr, tickets };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr, tickets };
  }
}

const ticketFiles = async dir => (await readdir(dir).catch(() => [])).map(name => join(dir, name));

test("npm run ship runs the submission client, and the workflows route implementations through it", async () => {
  const pkg = JSON.parse(await readFile(join(line, "package.json"), "utf8"));
  assert.equal(pkg.scripts.ship, "python3 tools/ship.py");
  const agents = await readFile(join(line, "AGENTS.md"), "utf8");
  assert.match(agents, /npm run ship/);
  assert.doesNotMatch(agents.split("## Review and release process")[0], /^6\. Release with `npm run release:prepare/m);
  for (const skill of ["my-crm-implementation", "ship-it"]) {
    const canonical = await readFile(join(line, ".agents/skills", skill, "SKILL.md"), "utf8");
    assert.equal(await readFile(join(line, ".claude/skills", skill, "SKILL.md"), "utf8"), canonical, `${skill} mirror`);
    assert.match(canonical, /npm run ship/);
    assert.match(canonical, /--resume/);
    assert.doesNotMatch(canonical, /npm run release:publish/);
  }
  assert.match(await readFile(join(line, ".claude/commands/ship-it.md"), "utf8"), /npm run ship/);
  for (const phrase of [/npm run ship/, /release:prepare/, /release:publish/, /receipt/, /not uploaded/, /no model review/]) {
    assert.match(agents.split("## Review and release process")[1], phrase);
  }
});

test("ship submits clean main's HEAD with a ticket written first, and SUCCESS alone exits zero", { timeout: 60_000 }, async t => {
  const r = await repository(t);
  const head = await r.commit("b.txt", "b\n");
  const h = await buildHost(t, host(r.origin, ["QUEUED", "RUNNING", "ADMITTING", "PENDING", "SUCCESS"]));
  const result = await ship(r, h);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(h.requests.every(entry => entry.authorization === `Bearer ${TOKEN}`));
  const [infoRead, post, ...reads] = h.requests;
  assert.equal(infoRead.path, "/v1/info");
  const { metadata, bundle } = upload(post);
  assert.equal(post.path, `/v1/builds/${metadata.id}`);
  assert.match(metadata.id, /^[0-9a-f]{32}$/);
  assert.deepEqual({ ...metadata, id: undefined, request: undefined }, { id: undefined, endpoint: h.endpoint, commit: head,
    tree: git(r.repo, "rev-parse", "HEAD^{tree}"), purpose: "build", implementation_proposal: null, admission: ADMISSION,
    request_sha256: createHash("sha256").update(metadata.request).digest("hex"), project: "mycrm", request: undefined });
  assert.match(metadata.request, /^Build-Context: \{"title": "Change b.txt", "host": "[^"]+", "session": "[^"]+"\}\n/);
  assert.ok(!post.body.includes(TOKEN), "the token never enters the upload");
  // The bundle advertises refs/heads/candidate at the ticket's commit.
  const file = join(r.root, "upload.bundle");
  await writeFile(file, bundle);
  assert.equal(git(r.repo, "bundle", "list-heads", file), `${head} refs/heads/candidate`);
  assert.equal(reads.length, 5);
  const [ticket] = await ticketFiles(result.tickets);
  const kept = JSON.parse(await readFile(ticket, "utf8"));
  assert.equal(kept.id, metadata.id);
  assert.equal(kept.request_text, metadata.request);
  assert.ok(!JSON.stringify(kept).includes(TOKEN) && !result.stdout.includes(TOKEN) && !result.stderr.includes(TOKEN));
  assert.equal(git(r.repo, "status", "--porcelain"), "");
  assert.equal(git(r.repo, "rev-parse", "HEAD"), head, "main is unchanged");
});

test("a terminal failure, a mismatched result and an expired observation exit nonzero and keep the ticket", { timeout: 60_000 }, async t => {
  for (const [statuses, pattern] of [[["RUNNING", "FAILURE"], /ended FAILURE \(mycrm-bug-fix #7\)/],
    [["HOST_REPAIR_REQUIRED"], /ended HOST_REPAIR_REQUIRED/], [["RUNNING"], /still RUNNING after 0.3 s; the ticket is kept: resume/]]) {
    const r = await repository(t);
    await r.commit("b.txt", "b\n");
    const h = await buildHost(t, host(r.origin, statuses));
    const result = await ship(r, h, ["--deadline", "0.3"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, pattern);
    assert.equal((await ticketFiles(result.tickets)).length, 1);
  }
  const r = await repository(t);
  await r.commit("b.txt", "b\n");
  const h = await buildHost(t, entry => entry.path === "/v1/info" ? [200, info(r.origin)]
    : entry.method === "POST" ? [200, { status: "QUEUED" }] : [200, { commit: "f".repeat(40), tree: "e".repeat(40), status: "SUCCESS" }]);
  const result = await ship(r, h);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /does not belong to this ticket/);
});

test("ship refuses a dirty, off-main or diverged checkout before contacting the build host", { timeout: 60_000 }, async t => {
  const cases = [
    [async r => writeFile(join(r.repo, "dirty.txt"), "x"), /not clean/],
    [async r => git(r.repo, "checkout", "-q", "-b", "side"), /canonical main/],
    [async r => {
      const other = join(r.root, "other");
      git(r.root, "clone", "-q", r.origin, other);
      for (const [key, value] of [["user.email", "o@example.com"], ["user.name", "O"], ["commit.gpgsign", "false"]]) git(other, "config", key, value);
      await writeFile(join(other, "c.txt"), "c\n");
      git(other, "add", "c.txt");
      git(other, "commit", "-q", "-m", "elsewhere");
      git(other, "push", "-q", "origin", "main");
    }, /lacks the fetched origin\/main/],
  ];
  for (const [arrange, pattern] of cases) {
    const r = await repository(t);
    await r.commit("b.txt", "b\n");
    await arrange(r);
    const h = await buildHost(t, host(r.origin, ["SUCCESS"]));
    const result = await ship(r, h);
    assert.equal(result.code, 1);
    assert.match(result.stderr, pattern);
    assert.equal(h.requests.length, 0);
  }
});

test("a pin mismatch sends no token, and a redirect, an unenrolled origin or a host without builds is refused", { timeout: 60_000 }, async t => {
  const r = await repository(t);
  await r.commit("b.txt", "b\n");
  const pinned = await buildHost(t, host(r.origin, ["SUCCESS"]));
  const mismatch = await ship(r, pinned, [], { pin: "a".repeat(64) });
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.stderr, /does not match the configured pin; nothing was sent/);
  assert.equal(pinned.requests.length, 0, "no request, so no token, reached the host");
  for (const [answer, pattern] of [
    [() => [302, {}], /HTTP 302/],
    [() => [200, { ...info(r.origin), projects: { bos: info(r.origin).projects.bos } }], /not enrolled/],
    [() => [200, { ...info(r.origin), purposes: ["retained-verification"] }], /does not advertise/],
    [() => [200, { ...info(r.origin), admission: "older" }], /does not advertise/],
  ]) {
    const h = await buildHost(t, answer);
    const result = await ship(r, h);
    assert.equal(result.code, 1);
    assert.match(result.stderr, pattern);
    assert.ok(h.requests.every(entry => entry.method === "GET"), "nothing was uploaded");
  }
  const insecure = await ship(r, pinned, [], { config: { endpoint: "http://127.0.0.1:1", certificate_sha256: "a", token: TOKEN } });
  assert.match(insecure.stderr, /must be an HTTPS origin/);
});

test("400 and 409 refusals keep the ticket, and a 503 upload is answered by the ticket's own status", { timeout: 60_000 }, async t => {
  for (const [status, body, pattern] of [[400, { error: "Invalid request or identity" }, /HTTP 400/],
    [409, { error: "CLASSIFICATION_UNAVAILABLE", admitted: false }, /HTTP 409/]]) {
    const r = await repository(t);
    await r.commit("b.txt", "b\n");
    const h = await buildHost(t, host(r.origin, ["SUCCESS"], { post: () => [status, body] }));
    const result = await ship(r, h);
    assert.equal(result.code, 1);
    assert.match(result.stderr, pattern);
    assert.equal((await ticketFiles(result.tickets)).length, 1);
    assert.equal(h.requests.filter(entry => entry.method === "POST").length, 1, "never resubmitted blindly");
  }
  const r = await repository(t);
  await r.commit("b.txt", "b\n");
  const h = await buildHost(t, host(r.origin, ["SUCCESS"], { post: () => [503, { error: "Service unavailable" }] }));
  const result = await ship(r, h);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(h.requests.filter(entry => entry.method === "POST").length, 1);
});

test("resume reads the ticket's status first and re-sends the identical request only after a 404", { timeout: 60_000 }, async t => {
  const r = await repository(t);
  await r.commit("b.txt", "b\n");
  // One host, whose behaviour each phase sets: the ticket is bound to its endpoint.
  let answer = null;
  const h = await buildHost(t, (entry, requests) => answer(entry, requests));
  // The first observation expires while the host has the upload (a lost response looks the same).
  answer = host(r.origin, ["RUNNING"]);
  const expired = await ship(r, h, ["--deadline", "0.2"]);
  assert.equal(expired.code, 1);
  const [ticket] = await ticketFiles(expired.tickets);
  const original = upload(h.requests.find(entry => entry.method === "POST")).metadata;
  const state = status => [200, { ...original, request: undefined, status }];

  let reads = 0;
  h.requests.length = 0;
  answer = entry => entry.path === "/v1/info" ? [200, info(r.origin)] : state(reads++ ? "SUCCESS" : "RUNNING");
  const resumed = await ship(r, h, ["--resume", ticket]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.ok(h.requests.every(entry => entry.method === "GET"), "a known ticket is never uploaded again");
  assert.equal(h.requests[0].path, `/v1/builds/${original.id}`);

  // The host never recorded it: the same id and byte-identical request go up once.
  let recorded = false;
  h.requests.length = 0;
  answer = entry => {
    if (entry.path === "/v1/info") return [200, info(r.origin)];
    if (entry.method === "POST") { recorded = true; return [200, { status: "QUEUED" }]; }
    return recorded ? state("SUCCESS") : [404, { error: "Unknown route or ticket" }];
  };
  const resent = await ship(r, h, ["--resume", ticket]);
  assert.equal(resent.code, 0, resent.stderr);
  const posts = h.requests.filter(entry => entry.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(h.requests[0].method, "GET", "status is read before any upload");
  assert.deepEqual(upload(posts[0]).metadata, original);

  // A ticket whose stored request no longer matches its digest is refused before anything is sent.
  const tampered = JSON.parse(await readFile(ticket, "utf8"));
  tampered.request_text += "x";
  const bad = join(r.root, "tampered.json");
  await writeFile(bad, JSON.stringify(tampered));
  h.requests.length = 0;
  answer = host(r.origin, ["SUCCESS"]);
  const refused = await ship(r, h, ["--resume", bad]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /does not match its digest/);
  assert.equal(h.requests.length, 0);

  // A ticket from another build endpoint is refused before anything is sent.
  const other = await buildHost(t, host(r.origin, ["SUCCESS"]));
  const foreign = await ship(r, other, ["--resume", ticket]);
  assert.equal(foreign.code, 1);
  assert.match(foreign.stderr, /another build endpoint/);
  assert.equal(other.requests.length, 0);
});

test("a malformed token is refused without echoing it, and a host that echoes the token is redacted", { timeout: 60_000 }, async t => {
  const r = await repository(t);
  await r.commit("b.txt", "b\n");
  const h = await buildHost(t, host(r.origin, ["SUCCESS"]));
  const broken = `${TOKEN}\nInjected: yes`;
  const malformed = await ship(r, h, [], { config: { endpoint: h.endpoint, certificate_sha256: h.pin, token: broken } });
  assert.equal(malformed.code, 1);
  assert.match(malformed.stderr, /token is malformed/);
  assert.ok(!malformed.stderr.includes(TOKEN) && !malformed.stdout.includes(TOKEN));
  assert.equal(h.requests.length, 0);
  // A refusal body and a status result that both repeat the token print it redacted.
  for (const answer of [
    entry => entry.path === "/v1/info" ? [200, info(r.origin)] : [400, { error: `bad ${TOKEN}` }],
    (entry, requests) => {
      if (entry.path === "/v1/info") return [200, info(r.origin)];
      const posted = upload(requests.find(item => item.method === "POST")).metadata;
      return entry.method === "POST" ? [200, { status: "QUEUED" }]
        : [200, { ...posted, request: undefined, status: "FAILURE", reason: `echo ${TOKEN}` }];
    },
    // The token spelled with a JSON escape for each hyphen still decodes to the token.
    (entry, requests) => {
      if (entry.path === "/v1/info") return [200, info(r.origin)];
      if (entry.method === "POST") return [200, { status: "QUEUED" }];
      const posted = upload(requests.find(item => item.method === "POST")).metadata;
      const raw = JSON.stringify({ ...posted, request: undefined, status: "FAILURE", reason: "ESCAPED" })
        .replace("ESCAPED", TOKEN.replaceAll("-", "\\u002d"));
      return [200, { raw }];
    },
  ]) {
    const echo = await buildHost(t, answer);
    const result = await ship(r, echo);
    assert.equal(result.code, 1);
    assert.ok(!result.stderr.includes(TOKEN) && !result.stdout.includes(TOKEN), "the token is never printed");
    assert.match(result.stdout + result.stderr, /\[token\]/);
  }
});

test("the observation deadline bounds a slow status read, and a late SUCCESS is not accepted", { timeout: 60_000 }, async t => {
  const r = await repository(t);
  await r.commit("b.txt", "b\n");
  let ticket = null;
  const h = await buildHost(t, entry => {
    if (entry.path === "/v1/info") return [200, info(r.origin)];
    if (entry.method === "POST") { ticket = upload(entry).metadata; return [200, { status: "QUEUED" }]; }
    return [200, { ...ticket, request: undefined, status: "SUCCESS" }, 1500];
  });
  const started = Date.now();
  const result = await ship(r, h, ["--deadline", "0.5"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /after 0.5 s; the ticket is kept: resume/);
  assert.ok(Date.now() - started < 1400, "the read gave up at the deadline");
  // A body that keeps arriving, one byte at a time, is still cut off at the deadline.
  for (const close of [false, true]) {
    const trickling = await buildHost(t, entry => {
      if (entry.path === "/v1/info") return [200, info(r.origin)];
      if (entry.method === "POST") { ticket = upload(entry).metadata; return [200, { status: "QUEUED" }]; }
      return [200, { ...ticket, request: undefined, status: "SUCCESS" }, 0, 20, close];
    });
    const trickleStart = Date.now();
    const trickled = await ship(r, trickling, ["--deadline", "0.5"]);
    assert.equal(trickled.code, 1);
    assert.match(trickled.stderr, /after 0.5 s; the ticket is kept: resume/);
    assert.ok(Date.now() - trickleStart < 2500, `the trickling read ended at the deadline (Connection: close ${close})`);
  }
  for (const value of ["0", "-1", "inf", "nan"]) {
    const refused = await ship(r, h, ["--deadline", value]);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /finite number of seconds above zero/);
  }
});

test("name resolution counts against the request deadline", { timeout: 60_000 }, async () => {
  // getaddrinfo honours no socket timeout: a resolver that stalls must not hold the exchange past its deadline.
  const program = [
    "import socket, sys, time",
    "sys.path.insert(0, sys.argv[1])",
    "import ship",
    "socket.getaddrinfo = lambda *args, **kwargs: time.sleep(5)",
    "client = ship.Client({'endpoint': 'https://build.example.invalid', 'certificate_sha256': '0' * 64, 'token': 'synthetic'})",
    "started = time.monotonic()",
    "try:",
    "    client.request('/v1/info', deadline=time.monotonic() + 0.3)",
    "    print('returned')",
    "except ship.ShipError as error:",
    "    print(f'{time.monotonic() - started:.2f} {error}')",
  ].join("\n");
  const output = execFileSync("python3", ["-B", "-I", "-c", program, join(line, "tools")], { encoding: "utf8" }).trim();
  const [elapsed, ...message] = output.split(" ");
  assert.match(message.join(" "), /deadline passed while resolving the host/, output);
  assert.ok(Number(elapsed) < 1, `the exchange ended at its deadline (${output})`);
});

test("a TLS handshake that keeps trickling ends at the request deadline", { timeout: 60_000 }, async () => {
  // The server opens a TLS record and then sends one byte at a time, so no single read times out.
  const program = [
    "import socket, sys, threading, time",
    "sys.path.insert(0, sys.argv[1])",
    "import ship",
    "server = socket.create_server(('127.0.0.1', 0))",
    "def trickle():",
    "    peer, _ = server.accept()",
    "    try:",
    "        peer.sendall(bytes([0x16, 0x03, 0x03, 0x40, 0x00]))",
    "        for _ in range(100):",
    "            time.sleep(0.05)",
    "            peer.sendall(b'\\x00')",
    "    except OSError:",
    "        pass",
    "threading.Thread(target=trickle, daemon=True).start()",
    "port = server.getsockname()[1]",
    "client = ship.Client({'endpoint': f'https://127.0.0.1:{port}', 'certificate_sha256': '0' * 64, 'token': 'synthetic'})",
    "started = time.monotonic()",
    "try:",
    "    client.request('/v1/info', deadline=time.monotonic() + 0.4)",
    "    print('returned')",
    "except ship.ShipError as error:",
    "    print(f'{time.monotonic() - started:.2f} {error}')",
  ].join("\n");
  const output = execFileSync("python3", ["-B", "-I", "-c", program, join(line, "tools")], { encoding: "utf8" }).trim();
  const [elapsed, ...message] = output.split(" ");
  assert.match(message.join(" "), /Build service unreachable/, output);
  assert.ok(Number(elapsed) < 1.2, `the handshake ended at its deadline (${output})`);
});

test("a stalled handshake gets only the deadline left after a slow name resolution", { timeout: 60_000 }, async () => {
  // Resolution takes 0.4 s of a 0.6 s deadline; the silent server then stalls the handshake. The
  // exchange ends at the absolute deadline, not 0.6 s after resolution finished.
  const program = [
    "import socket, sys, threading, time",
    "sys.path.insert(0, sys.argv[1])",
    "import ship",
    "server = socket.create_server(('127.0.0.1', 0))",
    "held = []",
    "threading.Thread(target=lambda: held.append(server.accept()), daemon=True).start()",
    "real = socket.getaddrinfo",
    "def slow(*args, **kwargs):",
    "    time.sleep(0.4)",
    "    return real(*args, **kwargs)",
    "socket.getaddrinfo = slow",
    "port = server.getsockname()[1]",
    "client = ship.Client({'endpoint': f'https://127.0.0.1:{port}', 'certificate_sha256': '0' * 64, 'token': 'synthetic'})",
    "started = time.monotonic()",
    "try:",
    "    client.request('/v1/info', deadline=time.monotonic() + 0.6)",
    "    print('returned')",
    "except ship.ShipError as error:",
    "    print(f'{time.monotonic() - started:.2f} {error}')",
  ].join("\n");
  const output = execFileSync("python3", ["-B", "-I", "-c", program, join(line, "tools")], { encoding: "utf8" }).trim();
  const [elapsed, ...message] = output.split(" ");
  assert.match(message.join(" "), /Build service unreachable/, output);
  assert.ok(Number(elapsed) >= 0.55 && Number(elapsed) < 0.85, `the handshake ended at the absolute deadline (${output})`);
});

test("a stalled handshake gets only the deadline left after a slow connection", { timeout: 60_000 }, async () => {
  // The TCP connection takes 0.3 s of a 0.6 s deadline after its timeout is set; the silent server
  // then stalls the handshake, which gets only what is left of the absolute deadline.
  const program = [
    "import socket, sys, threading, time",
    "sys.path.insert(0, sys.argv[1])",
    "import ship",
    "server = socket.create_server(('127.0.0.1', 0))",
    "held = []",
    "threading.Thread(target=lambda: held.append(server.accept()), daemon=True).start()",
    "real = socket.socket.connect",
    "def slow(self, address):",
    "    time.sleep(0.3)",
    "    return real(self, address)",
    "socket.socket.connect = slow",
    "port = server.getsockname()[1]",
    "client = ship.Client({'endpoint': f'https://127.0.0.1:{port}', 'certificate_sha256': '0' * 64, 'token': 'synthetic'})",
    "started = time.monotonic()",
    "try:",
    "    client.request('/v1/info', deadline=time.monotonic() + 0.6)",
    "    print('returned')",
    "except ship.ShipError as error:",
    "    print(f'{time.monotonic() - started:.2f} {error}')",
  ].join("\n");
  const output = execFileSync("python3", ["-B", "-I", "-c", program, join(line, "tools")], { encoding: "utf8" }).trim();
  const [elapsed, ...message] = output.split(" ");
  assert.match(message.join(" "), /Build service unreachable/, output);
  assert.ok(Number(elapsed) >= 0.55 && Number(elapsed) < 0.8, `the handshake ended at the absolute deadline (${output})`);
});

test("resume returns the first verified terminal status without reading again", { timeout: 60_000 }, async t => {
  const r = await repository(t);
  await r.commit("b.txt", "b\n");
  let answer = null;
  const h = await buildHost(t, (entry, requests) => answer(entry, requests));
  answer = host(r.origin, ["RUNNING"]);
  const expired = await ship(r, h, ["--deadline", "0.2"]);
  const [ticket] = await ticketFiles(expired.tickets);
  const original = upload(h.requests.find(entry => entry.method === "POST")).metadata;
  h.requests.length = 0;
  let reads = 0;
  answer = () => reads++ ? [500, { error: "gone" }] : [200, { ...original, request: undefined, status: "SUCCESS" }];
  const resumed = await ship(r, h, ["--resume", ticket]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(h.requests.length, 1);
});

test("the submission client stays out of the generated product packages", async () => {
  const listing = execFileSync("git", ["ls-files", "clients", "plugins"], { cwd: line, encoding: "utf8" });
  assert.doesNotMatch(listing, /ship\.py/);
});
