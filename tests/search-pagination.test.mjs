import test from "node:test";
import assert from "node:assert/strict";
import {BosContractClient} from "../src/bos/client.mjs";
import {presentResult} from "../src/crm/presentation.mjs";
import {ProviderNeutralCrmClient} from "../src/crm/client.mjs";
import {buildSearchRequest} from "../src/crm/operations.mjs";
import {validateFederatedResult} from "../src/crm/results.mjs";
import {pagedSearchFixture} from "./support/synthetic-bos-service.mjs";

function scenario({scoped = true} = {}) {
  const state = {...pagedSearchFixture(), calls: [], scope: "A"};
  const {docs, operation, page} = state;
  const read = async () => state.discovery?.("read") ?? docs.discovery;
  const refresh = async () => state.discovery?.("refresh") ?? docs.discovery;
  const bos = new BosContractClient({discovery: {read, refresh}, bos: {
    ...(scoped ? {captureExecutionScope: async () => {
      state.capture?.();
      const initial = state.scope;
      return async () => { state.verify?.(); return state.scope === initial; };
    }} : {}),
    recoverAuthentication: async () => { state.recover?.(); return {status: "READY"}; }
  }, http: {request: async ({uri, body}) => {
    if (uri === docs.discovery.describe.uri) {
      const rejected = state.afterDescribe?.();
      if (rejected) return rejected;
      return {status: 200, body: {...docs.describe, operations: [operation]}};
    }
    state.calls.push({uri, body});
    if (state.challenge) { state.challenge = false; return {status: 401}; }
    state.transport?.();
    if (state.reject) return {status: 400, body: {error: {code: "INVALID_REQUEST", message: "Page unavailable.",
      correlation_id: "corr-page", retryable: false, details: []}}};
    return {status: 200, body: body.paging ? (state.respond?.(body) ?? page(body.paging.locator ? 2 : 1)) : docs.examples.search.response};
  }}});
  state.client = new ProviderNeutralCrmClient({bos});
  state.criteria = {...docs.examples.search.request, source: docs.source};
  state.next = {...state.criteria, paging: {locator: "opaque-1"}};
  return state;
}

test("six results retain the sixth across two exact requests through current discovery", async () => {
  const {client, criteria, next, calls, operation} = scenario();
  const first = await client.search(criteria);
  assert.equal(first.source_results[0].records.length, 5);
  assert.equal(first.page.result_count, 6);
  assert.equal(first.page.next_locator, next.paging.locator);
  first.page.next_locator = "changed";
  const second = await client.search(next);
  assert.deepEqual(second.source_results[0].records, [{public_selector: "record-5"}]);
  assert.equal(second.page.next_locator, null);
  await assert.rejects(client.search(next), /fresh search/);
  assert.deepEqual(calls, [{uri: operation.execution.uri, body: {...criteria, paging: {}}}, {uri: operation.execution.uri, body: next}]);
});

test("discovery controls each bound independently, including larger pages and smaller windows", () => {
  const bounds = {limit: 17, page_size: 8, page_limit: 3};
  const {operation, page} = pagedSearchFixture(bounds);
  const request = paging => buildSearchRequest({text: "Synthetic", paging}, operation);
  for (const [key, maximum] of Object.entries(bounds)) {
    for (const value of [0, 1.5, maximum + 1, String(maximum)]) assert.throws(() => request({[key]: value}), /schema/);
    for (const value of [1, maximum]) {
      const {paging} = request({[key]: value});
      assert.deepEqual(paging, {[key]: value});
      const response = page(1, 30, paging);
      assert.deepEqual(validateFederatedResult(response, operation, {paging}), response);
    }
  }
  assert.throws(() => request({locator: "x", limit: 1}), /unsupported/);
  assert.throws(() => request({offset: 1}), /Unsupported/);
});

test("unsupported and incomplete discovery retain legacy text and source only", async () => {
  for (const change of [op => op.limits.pagination_supported = false,
    op => delete op.input_schema.properties.paging.properties.limit.default,
    op => delete op.output_schema.properties.page,
    op => op.input_schema.properties.paging.properties.locator.maxLength = 3,
    op => delete op.output_schema.$defs.SearchPage.properties.next_locator.anyOf[0].maxLength,
    op => {
      op.input_schema.properties.paging.properties.locator.maxLength = 3;
      op.output_schema.$defs.SearchPage.properties.next_locator.anyOf[0].enum = ["ok", "too-long"];
    },
    op => {
      op.input_schema.properties.paging.properties.locator.maxLength = 1;
      op.output_schema.$defs.SearchPage.properties.next_locator.anyOf[0].minLength = 2;
    },
    op => op.output_schema.$defs.SearchPage.properties.more_matches.type = "string"]) {
    const {client, criteria, operation, calls} = scenario();
    change(operation);
    assert.equal((await client.search(criteria)).page, undefined);
    assert.deepEqual(calls.map(call => call.body), [criteria]);
    await assert.rejects(client.search({...criteria, paging: {limit: 1}}), /unavailable/);
  }
});

test("changed criteria, scope, discovery, and forged locators stop before continuation dispatch", async () => {
  for (const change of [s => s.next.text += " altered", s => delete s.next.source,
    s => s.next.source = {...s.next.source, plugin: "other"}, s => s.next.paging.locator = "other",
    s => s.scope = "B", s => s.operation.limits.pagination_supported = false,
    s => s.operation.guarantees.read_consistency = "changed", s => s.operation.error_contract.codes.push("other")]) {
    const s = scenario();
    await s.client.search(s.criteria);
    change(s);
    await assert.rejects(s.client.search(s.next), /fresh search/);
    assert.equal(s.calls.length, 1);
  }
});

test("expiry before dispatch and during recovery prevents replay", async t => {
  const now = t.mock.method(Date, "now", Date.now);
  for (const challenge of [false, true]) {
    const s = scenario();
    await s.client.search(s.criteria);
    const expire = () => now.mock.mockImplementation(() => Date.parse(s.expires_at));
    if (challenge) { s.challenge = true; s.recover = expire; } else expire();
    await assert.rejects(s.client.search(s.next), /fresh search/);
    assert.equal(s.calls.length, challenge ? 2 : 1);
  }
});

test("authentication recovery retries once only under unchanged discovery and scope", async () => {
  for (const change of [s => s.operation.execution.uri += "-v2", s => s.scope = "B",
    s => s.operation.guarantees.read_consistency = "changed", s => s.operation.error_contract.codes.push("other"),
    s => s.operation.input_schema.properties.paging.properties.limit.maximum++, null]) {
    const s = scenario();
    await s.client.search(s.criteria);
    s.challenge = true;
    s.recover = () => change?.(s);
    if (change) await assert.rejects(s.client.search(s.next), /fresh search/);
    else assert.equal((await s.client.search(s.next)).page.number, 2);
    assert.equal(s.calls.length, change ? 2 : 3);
    assert.deepEqual(s.calls.at(-1).body, s.next);
  }
});

test("server eviction or rejection preserves public error and requires explicit fresh search", async () => {
  const s = scenario();
  await s.client.search(s.criteria);
  s.reject = true;
  await assert.rejects(s.client.search(s.next), e => e.publicError.code === "INVALID_REQUEST" &&
    e.correlation_id === "corr-page" && /fresh search/.test(e.instruction.message));
  s.reject = false;
  await assert.rejects(s.client.search(s.next), /fresh search/);
  assert.equal(s.calls.length, 2);
  assert.equal((await s.client.search(s.criteria)).page.number, 1);
});

test("without scope capture, paginated discovery retains legacy search and refuses unverified continuations", async () => {
  const {client, calls, criteria, next} = scenario({scoped: false});
  for (const input of [criteria, {...criteria, paging: {}}]) {
    assert.equal((await client.search(input)).page, undefined);
    assert.deepEqual(calls.at(-1).body, criteria);
    await assert.rejects(client.search(next), /fresh search/);
  }
  assert.equal(calls.length, 2);
});

test("a locator cycle terminates before replay while distinct locators reach page four", async () => {
  for (const cycle of [true, false]) {
    const s = scenario();
    s.respond = () => {
      const result = s.page(s.calls.length, 16);
      if (cycle && result.page.number === 3) result.page.next_locator = "opaque-1";
      return result;
    };
    const next = locator => s.client.search({...s.criteria, paging: {locator}});
    await s.client.search(s.criteria);
    await next("opaque-1");
    if (cycle) {
      await assert.rejects(next("opaque-2"), /fresh search/);
      await assert.rejects(next("opaque-1"), /fresh search/);
      assert.equal(s.calls.length, 3);
    } else {
      await next("opaque-2");
      assert.equal((await next("opaque-3")).page.next_locator, null);
    }
  }
});

test("unscoped explicit bounds give schema-aware guidance and required paging retains initial records", async () => {
  const s = scenario({scoped: false});
  const explicit = {...s.criteria, paging: {limit: 1}};
  await assert.rejects(s.client.search(explicit), /scope verification.*without paging/);
  s.operation.input_schema.required.push("paging");
  await assert.rejects(s.client.search(explicit), /scope verification.*default bounds/);
  const result = await s.client.search(s.criteria);
  assert.equal(result.source_results[0].records.length, 5);
  assert.equal(result.page.next_locator, null);
  assert.match(presentResult(result, {origin: "live"}).search_guidance[0], /scope verification/);
  await assert.rejects(s.client.search(s.next), /fresh search/);
  assert.deepEqual(s.calls.map(x => x.body), [{...s.criteria, paging: {}}]);
});

test("scope verifier errors cannot supply public codes or evidence even during authentication recovery", async () => {
  for (const challenge of [false, true]) {
    const s = scenario();
    await s.client.search(s.criteria);
    const fail = () => { throw Object.assign(new Error("adapter-only"), {code: "ADAPTER_ONLY", status: 403,
      publicError: {code: "ADAPTER_ONLY", message: "adapter-only", retryable: false, details: []}}); };
    if (challenge) { s.challenge = true; s.recover = () => { s.verify = fail; }; }
    else s.verify = fail;
    for (const attempt of [1, 2]) {
      await assert.rejects(s.client.search(s.next), e => {
        assert.equal(e.code, undefined);
        assert.equal(e.publicError, null);
        assert.equal(e.status, null);
        assert.match(e.message, /fresh search/);
        assert.doesNotMatch(JSON.stringify(e), /adapter/i);
        return true;
      });
    }
    assert.equal(s.calls.length, challenge ? 2 : 1);
  }
});

test("adapter exceptions cannot impersonate transport errors on initial, dispatched or recovered search", async () => {
  const fail = () => { throw Object.assign(new Error("adapter-only"), {code: "FABRICATED", status: 403,
    body: {error: {code: "FABRICATED", message: "adapter-only", retryable: false, details: []}}}); };
  for (const stage of ["capture", "verify", "dispatch", "retry", "initial-retry"]) {
    const s = scenario();
    const next = ["dispatch", "retry"].includes(stage);
    if (next) await s.client.search(s.criteria);
    let checks = 0;
    if (stage === "capture") s.capture = fail;
    if (stage === "verify") s.verify = fail;
    if (stage === "dispatch") s.verify = () => { if (++checks === 7) fail(); };
    if (stage.endsWith("retry")) {
      s.challenge = true;
      s.recover = () => { s.verify = () => { if (++checks === 6) fail(); }; };
    }
    await assert.rejects(s.client.search(next ? s.next : s.criteria), error => {
      assert.equal(error.code, undefined);
      assert.equal(error.publicError, null);
      assert.equal(error.status, null);
      assert.match(error.message, next ? /fresh search/ : /scope|fresh search/);
      assert.doesNotMatch(JSON.stringify(error) + error.message, /adapter|FABRICATED/i);
      return true;
    });
    assert.equal(s.calls.length, Number(next) + Number(stage.endsWith("retry")));
  }
});

test("thrown HTTP exceptions never supply public evidence to paged searches", async () => {
  for (const next of [false, true]) for (const retry of [false, true]) {
    const s = scenario();
    if (next) await s.client.search(s.criteria);
    s.challenge = retry;
    s.transport = () => { throw Object.assign(new Error("private-transport"), {status: 403,
      body: {error: {code: "FABRICATED", message: "fabricated", correlation_id: "corr-other", retryable: false, details: []}}}); };
    await assert.rejects(s.client.search(next ? s.next : s.criteria), e => {
      assert.equal(e.code, undefined);
      assert.equal(e.publicError, null);
      assert.equal(e.status, null);
      assert.doesNotMatch(JSON.stringify(e) + e.message, /private-transport|fabricated/i);
      return true;
    });
  }
});

test("initial search binds scope before Describe and refuses context drift through dispatch and recovery", async () => {
  for (const stage of ["describe", "dispatch", "retry"]) {
    const s = scenario();
    if (stage === "describe") s.afterDescribe = () => { s.scope = "B"; };
    if (stage === "dispatch") s.transport = () => { s.scope = "B"; };
    if (stage === "retry") { s.challenge = true; s.recover = () => { s.scope = "B"; }; }
    await assert.rejects(s.client.search(s.criteria), /scope|fresh search/);
    assert.equal(s.calls.length, Number(stage !== "describe"));
    await assert.rejects(s.client.search(s.next), /fresh search/);
    assert.equal((await s.client.search(s.criteria)).page.number, 1);
  }
});

test("guarded search sanitizes thrown discovery and Describe failures and preserves returned errors", async () => {
  for (const stage of ["initial", "refresh", "recovered", "describe", "redescribe"]) for (const returned of [true, false]) {
    const s = scenario();
    const failure = {status: 403, body: {error: {code: "DENIED", message: "Denied.", correlation_id: "corr-test", retryable: false, details: []}}};
    const fail = () => {
      if (returned) return failure;
      throw Object.assign(new Error("private-transport"), failure);
    };
    if (["refresh", "redescribe"].includes(stage)) {
      s.challenge = true;
      s.recover = () => { if (stage === "refresh") s.discovery = fail; else s.afterDescribe = fail; };
    } else if (stage === "describe") s.afterDescribe = fail;
    else s.discovery = method => stage === "recovered" && method === "read" ? {status: 401} : fail();
    await assert.rejects(s.client.search(s.criteria), e => {
      assert.equal(e.code, returned ? "DENIED" : undefined);
      assert.equal(e.status, returned ? 403 : null);
      assert.deepEqual(e.publicError, returned ? failure.body.error : null);
      assert.doesNotMatch(e.message, /private-transport/);
      return true;
    });
  }
});

test("a fresh search after switching BOS scope uses newly discovered execution contacts", async () => {
  const s = scenario();
  await s.client.search(s.criteria);
  s.scope = "B";
  s.discovery = method => {
    assert.equal(method, "refresh");
    s.docs.discovery.describe.uri += "-b";
    s.operation.execution.uri += "-b";
    return s.docs.discovery;
  };
  await s.client.search(s.criteria);
  assert.match(s.calls.at(-1).uri, /-b$/);
});

test("authentication handoff exceptions stay local", async () => {
  const s = scenario();
  s.challenge = true;
  s.recover = () => { throw new Error("adapter-only"); };
  await assert.rejects(s.client.search(s.criteria), e => e.publicError === null && !e.message.includes("adapter-only"));
});

test("Describe contact drift stops continuation before business dispatch or recovery replay", async () => {
  for (const retry of [false, true]) {
    const s = scenario();
    await s.client.search(s.criteria);
    const change = () => { s.docs.discovery.describe.uri += "-changed"; };
    if (retry) { s.challenge = true; s.recover = change; } else change();
    await assert.rejects(s.client.search(s.next), /fresh search/);
    assert.equal(s.calls.length, retry ? 2 : 1);
    assert.equal((await s.client.search(s.criteria)).page.number, 1);
    assert.equal((await s.client.search(s.next)).page.number, 2);
  }
});
