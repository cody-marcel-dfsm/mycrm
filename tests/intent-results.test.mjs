import assert from "node:assert/strict";
import test from "node:test";

import {interpretCrmIntent, selectDiscoveredOperation} from "../src/crm/intent.mjs";
import {validateCreateResult, validateFederatedResult, validateOrderedMutationResult} from "../src/crm/results.mjs";
import {createSyntheticDocuments, pagedSearchFixture} from "./support/synthetic-bos-service.mjs";

const synthetic = () => createSyntheticDocuments();

test("natural-language intent selects only a current described operation", async () => {
  const described = synthetic().describe;
  const intent = interpretCrmIntent("Find the current customer by email");
  assert.equal(intent.kind, "search");
  assert.equal(selectDiscoveredOperation(intent, described.operations).operation, "search");
  const unknown = interpretCrmIntent("Please handle this customer situation");
  assert.equal(unknown.kind, "unknown");
  assert.equal(selectDiscoveredOperation(unknown, described.operations), null);
  assert.equal(interpretCrmIntent("Target this account for review").kind, "unknown");
  assert.equal(interpretCrmIntent("Find and delete this record").kind, "unknown");
  assert.equal(selectDiscoveredOperation(interpretCrmIntent("Show the current customer"), [{operation: "calendar_read_event", status: "described", effect: "read"}]), null);
  assert.equal(selectDiscoveredOperation(interpretCrmIntent("Show the calendar event"), [{operation: "calendar_read_event", status: "described", effect: "read"}]).operation, "calendar_read_event");
});

test("published federated search results preserve source records and advertised limits", async () => {
  const {describe: described, examples} = synthetic();
  assert.equal(validateFederatedResult(examples.search.response, described.operations[0]).source_results.length, 1);
  const organizationField = structuredClone(examples.search.response);
  organizationField.source_results[0].records[0].student_id = "student-public-42";
  organizationField.source_results[0].records[0].email = "generated@example.invalid";
  organizationField.source_results[0].records[0].email_address = "generated@example.invalid";
  assert.equal(validateFederatedResult(organizationField, described.operations[0]).source_results[0].records[0].student_id, "student-public-42");
  assert.equal(validateFederatedResult(organizationField, described.operations[0]).source_results[0].records[0].email, "generated@example.invalid");
  assert.equal(validateFederatedResult(organizationField, described.operations[0]).source_results[0].records[0].email_address, "generated@example.invalid");
  const excessive = structuredClone(examples.search.response);
  excessive.source_results[0].records = Array.from({length: 6}, () => structuredClone(examples.search.response.source_results[0].records[0]));
  assert.throws(() => validateFederatedResult(excessive, described.operations[0]), /advertised result limit/);
  assert.throws(() => validateFederatedResult({...examples.search.response, provider_error: "raw"}, described.operations[0]), /unsupported field/);
  const nestedLeak = structuredClone(examples.search.response);
  nestedLeak.source_results[0].records[0].internal_id = "raw";
  assert.throws(() => validateFederatedResult(nestedLeak, described.operations[0]), /forbidden private key/);
  assert.throws(() => validateFederatedResult({...examples.search.response, observed_at: "2026-09-19"}, described.operations[0]), /freshness/);
  const createLeak = structuredClone(examples.create.response);
  createLeak.record.provider_id = "raw";
  assert.throws(() => validateCreateResult(createLeak), /forbidden private key/);
  const unadvertised = {code: "service_unavailable", message: "The source is currently unavailable.", retryable: true, correlation_id: "corr-unadvertised-search", details: []};
  const failedSource = structuredClone(examples.search.response);
  failedSource.source_results[0] = {...failedSource.source_results[0], status: "failed", records: [], error: unadvertised};
  assert.deepEqual(validateFederatedResult(failedSource, described.operations[0]).source_results[0].error, unadvertised);
  const failedCreate = {...structuredClone(examples.create.response), status: "failed", record: null, receipt: null, error: {...unadvertised, correlation_id: "corr-unadvertised-create"}};
  assert.equal(validateCreateResult(failedCreate, described.operations.find(({operation}) => operation === "create")).error.code, "service_unavailable");
});

test("mutation outcomes remain ordered and preserve public success/error evidence", async () => {
  const {examples} = synthetic();
  const {request, response} = examples.update;
  const description = {effect: "update", error_contract: {codes: ["conflict"]}};
  assert.equal(validateOrderedMutationResult(response, request.targets, description).outcomes.length, 1);
  const source = request.targets[0].source;
  const second = {source, record: {selector: "opaque-2"}, changes: {display_name: "Second"}};
  const partial = {...structuredClone(response), outcomes: [response.outcomes[0], {source, record: {selector: "opaque-2"}, status: "failed", observed_at: response.outcomes[0].observed_at, readback: null, receipt: null, error: {code: "conflict", message: "The current value changed.", retryable: false, correlation_id: "corr-example", details: []}}]};
  assert.equal(validateOrderedMutationResult(partial, [...request.targets, second], description).outcomes.length, 2);
  const unadvertisedPartial = structuredClone(partial);
  unadvertisedPartial.outcomes[1].error = {code: "service_unavailable", message: "The source is currently unavailable.", retryable: true, correlation_id: "corr-unadvertised-mutation", details: []};
  assert.equal(validateOrderedMutationResult(unadvertisedPartial, [...request.targets, second], description).outcomes[1].error.code, "service_unavailable");
  const reorderedSourceKeys = structuredClone(response);
  reorderedSourceKeys.outcomes[0].source = {plugin: source.plugin, platform: source.platform, application: source.application};
  assert.equal(validateOrderedMutationResult(reorderedSourceKeys, request.targets, description).outcomes.length, 1);
  assert.throws(() => validateOrderedMutationResult({...partial, outcomes: [...partial.outcomes].reverse()}, [...request.targets, second], description), /does not match/);
  assert.throws(() => validateOrderedMutationResult({...partial, outcomes: [{...partial.outcomes[0], provider_error: "raw"}, partial.outcomes[1]]}, [...request.targets, second], description), /unsupported field/);
  const recordLeak = structuredClone(response);
  recordLeak.outcomes[0].record.internal_id = "raw";
  assert.throws(() => validateOrderedMutationResult(recordLeak, request.targets, description), /opaque selector/);
  const readbackLeak = structuredClone(response);
  readbackLeak.outcomes[0].readback.provider_error = "raw";
  assert.throws(() => validateOrderedMutationResult(readbackLeak, request.targets, description), /forbidden private key/);
  const bogus = structuredClone(response);
  bogus.contract_version = "lead-director-evil/v1";
  bogus.outcomes[0].status = "succeeded";
  assert.throws(() => validateOrderedMutationResult(bogus, request.targets), /operation description/);
  assert.throws(() => validateOrderedMutationResult(bogus, request.targets, description), /contract_version/);
});

test("result validators preserve explicit canonical paths and ordinary business error fields", () => {
  const {describe: descriptions, examples} = synthetic();
  const contextHandle = `bos_ctx_v2_${"a".repeat(64)}`;
  const nestedError = (message, suffix) => ({
    code: "source_temporarily_unavailable",
    message,
    retryable: true,
    correlation_id: `corr-nested-${suffix}`,
    details: []
  });
  const description = (operation) => descriptions.operations.find((candidate) => candidate.operation === operation);

  const search = structuredClone(examples.search.response);
  search.source_results[0].error = nestedError("The source is temporarily unavailable.", "search-source");
  search.source_results[0].readback = {error: nestedError("Bearer is exact source readback text.", "search-readback")};
  search.source_results[0].receipt = {error: nestedError("First source receipt line.\nSecond source receipt line.", "search-receipt")};
  search.source_results[0].records[0].error = nestedError("https://support.example.invalid/public/error-reference", "search-record");
  const validatedSearch = validateFederatedResult(search, description("search"));
  assert.equal(validatedSearch.source_results[0].error.message, "The source is temporarily unavailable.");
  assert.equal(validatedSearch.source_results[0].readback.error.message, "Bearer is exact source readback text.");
  assert.equal(validatedSearch.source_results[0].receipt.error.message, "First source receipt line.\nSecond source receipt line.");
  assert.equal(validatedSearch.source_results[0].records[0].error.message, "https://support.example.invalid/public/error-reference");
  for (const [evidence, message, suffix] of [
    ["receipt", "https://support.example.invalid/public/source-receipt", "direct-url"],
    ["readback", " \n\t ", "direct-whitespace"],
    ["receipt", "😀".repeat(2048), "direct-astral"]
  ]) {
    const candidate = structuredClone(examples.search.response);
    candidate.source_results[0][evidence] = {error: nestedError(message, suffix)};
    assert.equal(validateFederatedResult(candidate, description("search")).source_results[0][evidence].error.message, message);
  }
  const protectedMessage = structuredClone(examples.search.response);
  protectedMessage.source_results[0].readback = {error: nestedError(contextHandle, "direct-context")};
  assert.throws(() => validateFederatedResult(protectedMessage, description("search")), /forbidden context handle/);
  const unrelatedBusinessError = structuredClone(examples.search.response);
  unrelatedBusinessError.source_results[0].records[0].metadata = {error: {message: "Organization-defined business status."}};
  assert.deepEqual(
    validateFederatedResult(unrelatedBusinessError, description("search")).source_results[0].records[0].metadata.error,
    {message: "Organization-defined business status."}
  );

  const create = structuredClone(examples.create.response);
  create.record.error = {message: "Organization-defined record status."};
  create.receipt.error = {reason: "Organization-defined receipt status."};
  const validatedCreate = validateCreateResult(create, description("create"));
  assert.deepEqual(validatedCreate.record.error, {message: "Organization-defined record status."});
  assert.deepEqual(validatedCreate.receipt.error, {reason: "Organization-defined receipt status."});

  const update = structuredClone(examples.update.response);
  update.outcomes[0].readback.error = nestedError("Bearer is part of this exact customer-visible message.", "update-readback");
  update.outcomes[0].receipt.error = nestedError("First exact line.\nSecond exact line.", "update-receipt");
  const validatedUpdate = validateOrderedMutationResult(update, examples.update.request.targets, description("update"));
  assert.equal(validatedUpdate.outcomes[0].readback.error.message, "Bearer is part of this exact customer-visible message.");
  assert.equal(validatedUpdate.outcomes[0].receipt.error.message, "First exact line.\nSecond exact line.");

  const deleteResult = structuredClone(examples.delete.response);
  const astralMessage = "😀".repeat(2048);
  deleteResult.outcomes[0].receipt.error = nestedError(astralMessage, "delete-receipt");
  assert.equal(validateOrderedMutationResult(deleteResult, examples.delete.request.targets, description("delete")).outcomes[0].receipt.error.message, astralMessage);

  const malformed = structuredClone(search);
  delete malformed.source_results[0].records[0].error.details;
  assert.throws(() => validateFederatedResult(malformed, description("search")), /public error shape is invalid/);
  for (const evidence of ["readback", "receipt"]) {
    const malformedSourceEvidence = structuredClone(search);
    malformedSourceEvidence.source_results[0][evidence].error = {message: "Malformed direct source evidence error."};
    assert.throws(() => validateFederatedResult(malformedSourceEvidence, description("search")), /public error shape is invalid/);
  }
  const unsafeDetails = structuredClone(update);
  unsafeDetails.outcomes[0].receipt.error.details = [{access_token: "private"}];
  assert.throws(() => validateOrderedMutationResult(unsafeDetails, examples.update.request.targets, description("update")), /forbidden private key/);
  const unsafeContext = structuredClone(create);
  unsafeContext.record.error.details = [{value: contextHandle}];
  assert.throws(() => validateCreateResult(unsafeContext, description("create")), /forbidden context handle/);
  assert.equal(validateFederatedResult(examples.search.response, description("search")).source_results[0].error, null);
  assert.equal(validateOrderedMutationResult(examples.update.response, examples.update.request.targets, description("update")).outcomes[0].error, null);
});

test("mutation result validators consume canonical in-progress state actions and terminal null recovery", async () => {
  const {examples, describe: descriptions} = synthetic();
  const createDescription = descriptions.operations.find(({operation}) => operation === "create");
  const updateDescription = descriptions.operations.find(({operation}) => operation === "update");
  const stateAction = {verb: "state", method: "GET", href: "/bos/operations/corr-example", payload_schema: null};
  const inProgressCreate = {...structuredClone(examples.create.response), complete: false, status: "in_progress", record: null, receipt: null, error: null, retry_after_seconds: 2, action: stateAction};
  assert.equal(validateCreateResult(inProgressCreate, createDescription).action.verb, "state");
  assert.equal(validateCreateResult({...examples.create.response, retry_after_seconds: null, action: null}, createDescription).complete, true);
  const inProgressUpdate = {...structuredClone(examples.update.response), complete: false, retry_after_seconds: 2, action: stateAction};
  inProgressUpdate.outcomes[0] = {...inProgressUpdate.outcomes[0], status: "in_progress", readback: null, receipt: null, error: null};
  assert.equal(validateOrderedMutationResult(inProgressUpdate, examples.update.request.targets, updateDescription).action.method, "GET");
  assert.equal(validateOrderedMutationResult({...examples.update.response, retry_after_seconds: null, action: null}, examples.update.request.targets, updateDescription).complete, true);
  assert.throws(() => validateCreateResult({...inProgressCreate, retry_after_seconds: 0}, createDescription), /positive integer/);
  assert.throws(() => validateCreateResult({...examples.create.response, action: stateAction}, createDescription), /after completion/);
  assert.throws(() => validateOrderedMutationResult({...inProgressUpdate, complete: true}, examples.update.request.targets, updateDescription), /after completion|in-progress/);
});

test("page counts span successful sources and preserve partial errors and freshness", () => {
  const {operation, page} = pagedSearchFixture();
  const validate = value => validateFederatedResult(value, operation, {paging: {}});
  assert.deepEqual(validate(page(1, 0)), page(1, 0));
  const result = page();
  const [first] = result.source_results;
  const other = {...first, source: {...first.source, plugin: "secondary"}, records: first.records.splice(3)};
  const failure = {...first, source: {...first.source, plugin: "offline"}, status: "failed", records: [],
    error: {code: "SOURCE_UNAVAILABLE", message: "Try later.", correlation_id: "corr-partial", retryable: true, details: []}};
  result.source_results.push(other, failure);
  assert.deepEqual(validate(result), result);
  for (const overrides of [{returned_count: 4}, {result_count: 4}, {result_count: 26}, {more_matches: true},
    {number: 2}, {page_size: 4}, {limit: 30}, {next_locator: null}, {next_locator: " "}, {expires_at: "invalid"}]) {
    assert.throws(() => validate({...result, page: {...result.page, ...overrides}}));
  }
  assert.throws(() => validate({...result, page: undefined}));
  assert.throws(() => validate({...result, page: {...result.page, result_count: 5}}), /Terminal/);
  failure.records.push(first.records.pop());
  assert.throws(() => validate(result), /source evidence/);
  other.records.push(failure.records.pop(), first.records[0]);
  assert.throws(() => validate(result), /page counts/);
  for (const changed of [{expires_at: "2040-01-01T00:00:00Z"}, {result_count: 7}, {number: 1}]) {
    const next = page(2);
    Object.assign(next.page, changed);
    assert.throws(() => validateFederatedResult(next, operation, {paging: {locator: result.page.next_locator}, previous: result.page}));
  }
});
