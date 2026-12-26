import {
  assertNoPrivateKeys,
  assertSafePublicFailureText,
  assertNoPrivateKeysPreservingCanonicalErrors,
  validateApplicationDiscovery,
  validateDescribeResponse,
  validateJsonSchema,
  validateJsonValueAgainstSchema,
  validateOperationIds,
  validatePublicError
} from "./contracts.mjs";
import {OperationStateActionClient, ReturnedActionClient, validateResolvedAction} from "./action-client.mjs";

const AUTHENTICATION_CODES = new Set([
  "AUTHENTICATION_EXPIRED", "AUTHENTICATION_REQUIRED", "AUTHORIZATION_REQUIRED",
  "EXPIRED_TOKEN", "INVALID_CLIENT", "INVALID_GRANT", "INVALID_TOKEN",
  "MCP_SESSION_CLOSED", "MCP_WWW_AUTHENTICATE", "MISSING_GRANT",
  "PROVIDER_AUTHORIZATION_REQUIRED", "REAUTHENTICATION_REQUIRED", "RESOURCE_MISMATCH",
  "REVOKED_GRANT", "TOKEN_EXPIRED", "UNAUTHENTICATED"
]);
const PUBLIC_INSTRUCTION_KEYS = new Set(["action", "approval_schema", "effect", "message", "review"]);

function validatePublicInstruction(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("public instruction must be an object");
  for (const key of Object.keys(value)) if (!PUBLIC_INSTRUCTION_KEYS.has(key)) throw new TypeError(`public instruction contains unsupported field ${key}`);
  if (Object.keys(value).length === 0) throw new TypeError("public instruction must not be empty");
  const instruction = structuredClone(value);
  if (instruction.effect !== undefined && (typeof instruction.effect !== "string" || instruction.effect.trim() === "")) throw new TypeError("public instruction effect is invalid");
  if (instruction.message !== undefined && (typeof instruction.message !== "string" || instruction.message.trim() === "" || instruction.message.length > 2048)) throw new TypeError("public instruction message is invalid");
  if (instruction.review !== undefined && (!instruction.review || typeof instruction.review !== "object" || Array.isArray(instruction.review))) throw new TypeError("public instruction review is invalid");
  if (instruction.approval_schema !== undefined) instruction.approval_schema = validateJsonSchema(instruction.approval_schema, "public instruction approval_schema");
  if (instruction.action !== undefined) {
    instruction.action = validateResolvedAction(instruction.action);
    assertSafePublicFailureText(decodeURIComponent(instruction.action.href));
  }
  assertNoPrivateKeys({...instruction, action: {}}, "public instruction");
  assertSafePublicFailureText(instruction);
  if (instruction.review) assertSafePublicFailureText(instruction.review, true);
  return instruction;
}

// A bad sibling must never obscure the independently verified public failure.
export function safePublicInstruction(value) {
  if (value == null) return null;
  try { return validatePublicInstruction(value); } catch { return null; }
}

export class BosContractError extends Error {
  constructor(message, {code = null, status = null, operation = null, publicError = null, instruction = null} = {}) {
    super(message);
    this.name = "BosContractError";
    if (code !== null) this.code = code;
    if (publicError !== null) {
      this.retryable = publicError.retryable;
      this.correlation_id = publicError.correlation_id;
      this.details = structuredClone(publicError.details);
    }
    this.status = status;
    this.operation = operation;
    this.publicError = publicError === null ? null : structuredClone(publicError);
    this.instruction = instruction;
  }
}

// Only failures validated at the transport boundary have trusted evidence.
// Keep the original evidence separate from the mutable exception exposed to adapters.
const publicFailures = new WeakMap();
export function verifiedPublicFailure(error) {
  return structuredClone(publicFailures.get(error) ?? null);
}

function hasPublicFailure(body) {
  return body && typeof body === "object" && !Array.isArray(body) && Object.hasOwn(body, "error") && body.error != null;
}

function authenticationCondition(responseOrError) {
  const status = Number(responseOrError?.status ?? responseOrError?.details?.status);
  const code = String(responseOrError?.body?.error?.code ?? responseOrError?.code ?? "").toUpperCase();
  if (status === 401 || AUTHENTICATION_CODES.has(code)) {
    const conditionCode = AUTHENTICATION_CODES.has(code) ? code : "AUTHORIZATION_REQUIRED";
    return {
      category: conditionCode === "MCP_SESSION_CLOSED" ? "mcp_session" : "authentication",
      code: conditionCode,
      source: "protected_resource"
    };
  }
  return null;
}

function requireMethod(owner, name) {
  if (typeof owner?.[name] !== "function") throw new TypeError(`${name} must be provided`);
}

function sameSource(left, right) {
  return left?.platform === right?.platform && left?.application === right?.application && left?.plugin === right?.plugin;
}

export function buildDiscoveredExecutionRequest(contact, body) {
  if (!contact || typeof contact !== "object" || Array.isArray(contact)) throw new TypeError("discovered HTTP contact is required");
  if (typeof contact.method !== "string" || contact.method === "" || typeof contact.uri !== "string" || contact.uri === "") throw new TypeError("discovered HTTP method and URI are required");
  if (contact.context_header !== undefined && contact.context_header !== "X-BOS-Context-Handle") throw new TypeError("discovered HTTP context_header is invalid");
  assertNoPrivateKeys(body, "discovered HTTP request body");
  const request = {
    method: contact.method.toUpperCase(),
    uri: contact.uri,
    headers: {"content-type": "application/json"},
    body: structuredClone(body)
  };
  if (contact.context_header !== undefined) request.context_header = contact.context_header;
  return request;
}

export class BosContractClient {
  constructor({discovery, http, bos, onAuthenticationReady = async () => {}}) {
    requireMethod(discovery, "read");
    requireMethod(discovery, "refresh");
    requireMethod(http, "request");
    requireMethod(bos, "recoverAuthentication");
    if (typeof onAuthenticationReady !== "function") throw new TypeError("onAuthenticationReady must be a function");
    this.discoveryTransport = discovery;
    this.http = http;
    this.bos = bos;
    if (bos.captureExecutionScope !== undefined && typeof bos.captureExecutionScope !== "function") throw new TypeError("captureExecutionScope must be provided as a function");
    if (typeof bos.captureExecutionScope === "function") this.captureExecutionScope = () => this.#captureExecutionScope();
    this.onAuthenticationReady = onAuthenticationReady;
    this.discovery = null;
    this.descriptions = new Map();
    this.recoveryActive = false;
  }

  async refreshDiscovery() {
    const current = await this.#readDiscovery(true);
    this.descriptions.clear();
    return structuredClone(current);
  }

  async #transport(send, guard) {
    if (!guard) return send();
    try { return await send(); }
    catch (error) {
      const condition = authenticationCondition(error);
      if (condition) throw {code: condition.code, resource: error?.resource ?? null};
      throw new BosContractError("The BOS transport failed. Check the connection and retry.");
    }
  }

  async describe(operationIds, {guard} = {}) {
    // A guarded search always starts with fresh, scope-verified discovery.
    const discovery = guard ? await this.#readDiscovery(this.discovery !== null, guard)
      : this.discovery ?? await this.#readDiscovery(false);
    const requested = validateOperationIds(operationIds, discovery.describe.max_operations);
    for (const operationId of requested) {
      if (!discovery.describe.operations.includes(operationId)) {
        throw new BosContractError(`Operation ${operationId} is not present in current discovery`, {operation: operationId});
      }
    }
    const response = await this.#requestWithRecovery(
      async () => {
        if (guard) await guard();
        return this.#transport(() => this.http.request(buildDiscoveredExecutionRequest(this.discovery.describe, {operations: requested})), guard);
      },
      {operationIds: requested, operation: "app.describe", guard}
    );
    if (response.status !== 200 || hasPublicFailure(response.body)) throw this.#responseFailure(response, "app.describe");
    const described = validateDescribeResponse(response.body, requested);
    for (const operation of described.operations) this.descriptions.set(operation.operation, operation);
    return structuredClone(described);
  }

  getDescription(operationId) {
    const operation = this.descriptions.get(operationId);
    if (!operation) throw new BosContractError(`Operation ${operationId} has not been described`, {operation: operationId});
    return structuredClone(operation);
  }

  async execute(operationId, input, {beforeDispatch, guard} = {}) {
    input = structuredClone(input);
    const original = this.descriptions.get(operationId);
    if (!original) throw new BosContractError(`Operation ${operationId} has not been described`, {operation: operationId});
    if (original.status !== "described") throw new BosContractError(`Operation ${operationId} is not available`, {operation: operationId});
    validateJsonValueAgainstSchema(input, original.input_schema, `${operationId} input`);
    const perform = async () => {
      const current = this.descriptions.get(operationId);
      if (!current) throw new BosContractError(`Operation ${operationId} is unavailable after discovery refresh`, {operation: operationId});
      if (current.status !== "described") throw new BosContractError(`Operation ${operationId} is not available`, {operation: operationId});
      const selectedSources = input?.source ? [input.source] : Array.isArray(input?.targets) ? input.targets.map(({source}) => source) : [];
      const readySources = current.sources.filter(({availability}) => availability === "ready");
      if ((selectedSources.length === 0 && readySources.length === 0) || selectedSources.some((source) => !readySources.some((candidate) => sameSource(candidate.source, source)))) {
        throw new BosContractError(`Operation ${operationId} has no ready selected source`, {operation: operationId});
      }
      if (current.effect !== original.effect) throw new BosContractError(`Operation ${operationId} changed effect during recovery`, {code: "EFFECT_CHANGED", operation: operationId});
      validateJsonValueAgainstSchema(input, current.input_schema, `${operationId} refreshed input`);
      if (beforeDispatch) {
        await beforeDispatch(structuredClone(current));
        if (current !== this.descriptions.get(operationId)) throw new BosContractError("Discovery changed before dispatch", {operation: operationId});
      }
      const request = buildDiscoveredExecutionRequest(current.execution, input);
      return this.#transport(() => this.http.request(request), guard ?? beforeDispatch);
    };
    const response = await this.#requestWithRecovery(perform, {operationIds: [operationId], operation: operationId, guard});
    if (response.status >= 400 || hasPublicFailure(response.body)) {
      throw this.#responseFailure(response, operationId);
    }
    validateJsonValueAgainstSchema(response.body, this.descriptions.get(operationId).output_schema, `${operationId} output`);
    assertNoPrivateKeysPreservingCanonicalErrors(response.body, `${operationId} output`);
    return structuredClone(response);
  }

  async verifyExecutionIntent(intent) {
    if (typeof this.bos.verifyExecutionIntent !== "function" ||
        await this.bos.verifyExecutionIntent(structuredClone(intent)) !== true) {
      throw new BosContractError("Trusted BOS execution review is required", {code: "EXECUTION_REVIEW_REQUIRED"});
    }
    return true;
  }

  async #captureExecutionScope() {
    try {
      const verify = await this.bos.captureExecutionScope?.();
      if (typeof verify !== "function") return null;
      return async () => {
        try { return await verify(); }
        catch { throw new BosContractError("BOS scope verification failed. Reconnect before continuing."); }
      };
    } catch {
      throw new BosContractError("BOS scope capture failed. Reconnect before continuing.");
    }
  }

  async #verifyScope(verifyScope) {
    if (typeof verifyScope !== "function" || await verifyScope() !== true) {
      this.discovery = null;
      this.descriptions.clear();
      throw new BosContractError("Execution scope must be rediscovered and reviewed", {code: "EXECUTION_SCOPE_CHANGED"});
    }
  }

  async invokeReturnedAction(action, payload) {
    return new ReturnedActionClient({bos: this.bos}).invoke(action, payload);
  }

  async invokeStateAction(action) {
    return new OperationStateActionClient({bos: this.bos}).invoke(action);
  }

  async #discoveryDocument(method, guard) {
    if (guard) await guard();
    const result = await this.#transport(() => this.discoveryTransport[method](), guard);
    if (result?.body?.error || result?.status >= 400) throw result;
    return result;
  }

  async #readDiscovery(refresh, guard) {
    const previouslyScoped = this.discovery !== null;
    const verifyScope = previouslyScoped ? await this.#captureExecutionScope() : null;
    let value;
    try {
      value = await this.#discoveryDocument(refresh ? "refresh" : "read", guard);
    } catch (error) {
      const condition = authenticationCondition(error);
      if (!condition) throw guard ? (error instanceof BosContractError ? error : this.#responseFailure(error, null)) : this.#publicFailure(error, null, "The BOS discovery transport failed");
      if (this.recoveryActive) throw new BosContractError("BOS authentication recovery did not restore discovery", {code: "AUTHENTICATION_RECOVERY_FAILED"});
      this.recoveryActive = true;
      try {
        await this.#recover(condition, error?.resource ?? null, guard);
        if (previouslyScoped) await this.#verifyScope(verifyScope);
        try { value = await this.#discoveryDocument("refresh", guard); } catch (retryError) {
          if (authenticationCondition(retryError)) throw new BosContractError("BOS authentication recovery did not restore discovery", {code: "AUTHENTICATION_RECOVERY_FAILED"});
          throw guard ? (retryError instanceof BosContractError ? retryError : this.#responseFailure(retryError, null)) : this.#publicFailure(retryError, null, "The BOS discovery transport failed after recovery");
        }
      } finally {
        this.recoveryActive = false;
      }
    }
    if (guard) await guard();
    this.discovery = validateApplicationDiscovery(value);
    return this.discovery;
  }

  async #requestWithRecovery(action, {operationIds, operation, redescribe = true, guard}) {
    const verifyScope = await this.#captureExecutionScope();
    let response;
    try { response = await action(); } catch (error) {
      if (error instanceof BosContractError) throw error;
      const condition = authenticationCondition(error);
      if (!condition) throw this.#publicFailure(error, operation, "The discovered HTTPS transport failed");
      return this.#recoverRefreshAndRetry(condition, action, {operationIds, operation, resource: error?.resource ?? null, redescribe, verifyScope, guard});
    }
    const condition = authenticationCondition(response);
    if (!condition) return response;
    return this.#recoverRefreshAndRetry(condition, action, {operationIds, operation, resource: response?.resource ?? null, redescribe, verifyScope, guard});
  }

  async #recoverRefreshAndRetry(condition, action, {operationIds, operation, resource, redescribe, verifyScope, guard}) {
    if (this.recoveryActive) throw new BosContractError("BOS authentication recovery did not restore the operation", {code: "AUTHENTICATION_RECOVERY_FAILED", operation});
    this.recoveryActive = true;
    try {
      await this.#recover(condition, resource, guard);
      await this.#verifyScope(verifyScope);
      if (guard) {
        this.descriptions.clear();
        if (operation === "app.describe") await this.#readDiscovery(true, guard);
        else if (redescribe) await this.describe(operationIds, {guard});
      } else {
        await this.refreshDiscovery();
        if (operation !== "app.describe" && redescribe) await this.describe(operationIds);
      }
      await this.#verifyScope(verifyScope);
      let response;
      try { response = await action(); } catch (error) {
        if (error instanceof BosContractError) throw error;
        if (authenticationCondition(error)) throw new BosContractError("BOS authentication recovery did not restore the operation", {code: "AUTHENTICATION_RECOVERY_FAILED", operation});
        throw this.#publicFailure(error, operation, "The discovered HTTPS transport failed after recovery");
      }
      if (authenticationCondition(response)) throw new BosContractError("BOS authentication recovery did not restore the operation", {code: "AUTHENTICATION_RECOVERY_FAILED", operation});
      return response;
    } finally {
      this.recoveryActive = false;
    }
  }

  async #recover(condition, resource, guard) {
    const handoff = async send => {
      if (!guard) return send();
      try { return await send(); }
      catch { throw new BosContractError("BOS authentication recovery failed. Reconnect before continuing."); }
    };
    requireMethod(this.bos, "recoverAuthentication");
    const request = () => ({resource, condition: structuredClone(condition)});
    let readiness = await handoff(() => this.bos.recoverAuthentication(request()));
    if (readiness?.status === "HOST_ACTION_REQUIRED" || readiness?.status === "NOT_READY") {
      if (typeof this.bos.waitForAuthentication !== "function") {
        throw new BosContractError("BOS authentication recovery remains active", {code: "AUTHENTICATION_RECOVERY_PENDING"});
      }
      readiness = await handoff(() => this.bos.waitForAuthentication(request()));
    }
    if (readiness?.status !== "READY") throw new BosContractError("BOS authentication recovery remains active", {code: "AUTHENTICATION_RECOVERY_PENDING"});
    await handoff(() => this.onAuthenticationReady());
  }

  #responseFailure(response, operation) {
    const failure = this.#publicFailure(response, operation);
    if (failure.publicError) publicFailures.set(failure, {
      status: failure.status, publicError: structuredClone(failure.publicError), operation
    });
    return failure;
  }

  #publicFailure(response, operation, fallbackMessage = "The server returned a nonconforming public error") {
    const status = Number.isInteger(response?.status) ? response.status : null;
    let publicError;
    try { publicError = validatePublicError(response?.body?.error, {allowMissingCorrelation: true}); } catch {
      return new BosContractError(fallbackMessage, {status, operation});
    }
    return new BosContractError(publicError.message, {
      code: publicError.code,
      status,
      operation,
      publicError,
      instruction: safePublicInstruction(response.body.instruction)
    });
  }
}

export {authenticationCondition};
