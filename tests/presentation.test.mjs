import {publicFailureTextFixtures, publicGuidance} from "./support/public-failure-cases.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {presentPublicFailure, presentResult} from "../src/crm/presentation.mjs";

test("presentation labels origin, local freshness, provenance, coverage, conflicts, and usage truthfully", () => {
  const view = presentResult({complete: true, observed_at: "2026-09-19T16:00:00Z", source_results: [], usage: {status: "unavailable"}}, {origin: "live", locale: "en-US", timeZone: "America/Denver"});
  assert.equal(view.origin, "live");
  assert.match(view.last_updated_local, /2026/);
  assert.deepEqual(view.usage, {status: "unavailable"});
  const organizationField = presentResult({complete: true, observed_at: "2026-09-19T16:00:00Z", source_results: [{records: [{student_id: "student-public-42", email: "generated@example.invalid", email_address: "generated@example.invalid"}]}]}, {origin: "live", locale: "en-US", timeZone: "America/Denver"});
  assert.equal(organizationField.source_results[0].records[0].student_id, "student-public-42");
  assert.equal(organizationField.source_results[0].records[0].email, "generated@example.invalid");
  assert.equal(organizationField.source_results[0].records[0].email_address, "generated@example.invalid");
  const canonicalError = {code: "source_not_available", message: "The source is unavailable.", retryable: false, correlation_id: "corr-location", details: [{location_context: "synthetic-location"}]};
  const canonicalView = presentResult({complete: true, observed_at: "2026-09-19T16:00:00Z", source_results: [{error: canonicalError}]}, {origin: "live", locale: "en-US", timeZone: "America/Denver"});
  assert.deepEqual(canonicalView.source_results[0].error, canonicalError);
  assert.throws(() => presentResult({complete: true, observed_at: "2026-09-19", source_results: []}, {origin: "live", locale: "en-US", timeZone: "America/Denver"}), /timestamp/);
  assert.throws(() => presentResult({complete: true, observed_at: "2026-09-19T16:00:00Z", source_results: [{records: [{internal_id: "hidden"}]}]}, {origin: "live", locale: "en-US", timeZone: "America/Denver"}), /forbidden private key/);
});

test("public failure presentation preserves actionable sanitized recovery without inventing provider detail", () => {
  const failure = {code: "invalid_request", message: "Current CRM evidence is required.", retryable: false, correlation_id: "corr_public", details: [{field: "email"}]};
  const instruction = {message: "Correct the current CRM evidence and continue.", effect: "update"};
  const view = presentPublicFailure(failure, {operation: "crm.records.update", instruction});
  assert.equal(view.code, "invalid_request");
  assert.equal(view.correlation_id, "corr_public");
  assert.deepEqual(view.recovery, instruction);
  assert.equal(JSON.stringify(view).includes("provider"), false);
  assert.deepEqual(presentPublicFailure({...failure, details: [{location_context: "synthetic-location"}]}).details, [{location_context: "synthetic-location"}]);
  assert.throws(() => presentPublicFailure({...failure, message: "token=synthetic-secret; SQLSTATE synthetic failure"}), /private implementation detail/);
  const contextLookingMessage = `Use the customer-visible reference bos_ctx_v2_${"a".repeat(64)} exactly as supplied.`;
  assert.throws(() => presentPublicFailure({...failure, message: contextLookingMessage}), /forbidden context handle/);
  assert.equal(presentPublicFailure(failure, {instruction: {access_token: "private"}}).recovery, null);
  assert.throws(() => presentPublicFailure({...failure, details: [{value: `Embedded bos_ctx_v2_${"a".repeat(64)} value` }]}), /private implementation text/);
});

test("safe guidance remains actionable and private text never reaches a CRM failure view", () => {
  const safe = {code: "SOURCE_UNAVAILABLE", message: "Try again.", retryable: true, correlation_id: "corr-safe", details: []};
  for (const message of publicGuidance) {
    const error = {...safe, message, details: [{reason: message}]};
    assert.deepEqual(presentPublicFailure(error), {...error, operation: null, recovery: null});
  }
  const {correlation_id, ...uncorrelated} = safe;
  assert.equal(presentPublicFailure(uncorrelated).message, safe.message);
  assert.equal(presentPublicFailure({...safe, correlation_id: null}).correlation_id, null);
  for (const correlation_id of [ "", "two words", 0, undefined]) {
    assert.throws(() => presentPublicFailure({...safe, correlation_id}), /correlation_id/);
  }
  const action = {verb: "state", href: "/bos/synthetic/state", method: "GET", payload_schema: null};
  assert.deepEqual(presentPublicFailure(safe, {instruction: {action}}).recovery, {action});
  for (const instruction of [{action: {...action, href: "https://example.invalid"}}, [], "bad", {review: {nested: [{cookie: "hidden"}]}}, {review: {private_key: "hidden"}}, {review: {access_token: "hidden"}}]) {
    assert.equal(presentPublicFailure(safe, {instruction}).recovery, null);
  }
  assert.equal(presentPublicFailure(uncorrelated).correlation_id, undefined);
  for (const text of publicFailureTextFixtures()) {
    for (const error of [{...safe, message: text}, {...safe, details: [{reason: [text]}]}, {...safe, details: [{[text]: "ignored"}]}]) {
      assert.throws(() => presentPublicFailure(error), failure => !failure.message.includes(text));
    }
    for (const instruction of [{message: text}, {review: {nested: [text]}}, {review: {[text]: "ignored"}}]) {
      assert.deepEqual(presentPublicFailure(safe, {instruction}), {...safe, operation: null, recovery: null});
    }
  }
});

test("paging guidance separates accessible pages, refinement, final results and expired locators", () => {
  const error = {code: "SOURCE_UNAVAILABLE", message: "Try later.", correlation_id: "corr-partial", retryable: true, details: []};
  const source_results = [{status: "failed", records: [], error}];
  const show = page => presentResult({complete: true, observed_at: "2030-01-02T03:04:05Z", source_results, page}, {origin: "live"});
  const page = {next_locator: "opaque", expires_at: "2099-01-01T00:00:00Z", more_matches: true};
  const view = show(page);
  assert.deepEqual(view.page, page);
  assert.deepEqual(view.source_results, source_results);
  assert.match(view.search_guidance.join(" "), /next page.*Refine/);
  assert.deepEqual(show({...page, more_matches: false, next_locator: null}).search_guidance, []);
  const expired = show({...page, expires_at: "2000-01-01T00:00:00Z"});
  assert.match(expired.search_guidance[0], /fresh search/);
  assert.equal(expired.page.next_locator, null);
});
