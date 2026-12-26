import {assertNoPrivateKeys, validateJsonValueAgainstSchema, validateSourceReference} from "../bos/contracts.mjs";

function clone(value) { return structuredClone(value); }
function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value;
}
function text(value, label) {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError(`${label} must be a non-empty string`);
  return value;
}
function validateChanges(changes, label) {
  object(changes, label);
  if (Object.keys(changes).length === 0) throw new TypeError(`${label} must not be empty`);
  assertNoPrivateKeys(changes, label);
  return clone(changes);
}
function validateRecord(record, label) {
  object(record, label);
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== "selector") throw new TypeError(`${label} must contain only the opaque selector`);
  return {selector: text(record.selector, `${label}.selector`)};
}
function validateSourceRecord(record, label) {
  object(record, label);
  text(record.public_selector, `${label}.public_selector`);
  assertNoPrivateKeys(record, label);
  return record;
}
function exactKeys(value, expected, label) {
  const actual = Object.keys(object(value, label)).sort();
  if (JSON.stringify(actual) !== JSON.stringify([...expected].sort())) throw new TypeError(`${label} contains unsupported fields`);
}
function targetKey(target) { return `${target.source.platform}\u0000${target.source.application}\u0000${target.source.plugin}\u0000${target.record.selector}`; }
function targets(values, {withChanges}) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 5) throw new TypeError("A mutation requires one to five explicit targets");
  const result = values.map((value, index) => {
    object(value, `targets[${index}]`);
    exactKeys(value, withChanges ? ["source", "record", "changes"] : ["source", "record"], `targets[${index}]`);
    const target = {source: validateSourceReference(value.source, `targets[${index}].source`), record: validateRecord(value.record, `targets[${index}].record`)};
    if (withChanges) target.changes = validateChanges(value.changes, `targets[${index}].changes`);
    else if (value.changes !== undefined) throw new TypeError("Delete targets must not contain changes");
    return target;
  });
  const keys = result.map(targetKey);
  if (new Set(keys).size !== keys.length) throw new TypeError("Mutation targets contain a duplicate source and selector pair");
  return result;
}

export const pagingBounds = ["limit", "page_size", "page_limit"];

function schemaProperty(root, property) {
  if (!property?.$ref) return property;
  const name = /^#\/\$defs\/([^/]+)$/.exec(property.$ref)?.[1];
  return name && Object.hasOwn(root.$defs ?? {}, name) ? root.$defs[name] : null;
}

export function searchPaging(description) {
  if (description?.operation !== "search" || description.status !== "described" ||
      description.effect !== "read" || description.limits?.pagination_supported !== true) return null;
  const {input_schema: input, output_schema: output} = description;
  const paging = schemaProperty(input, input?.properties?.paging);
  const page = schemaProperty(output, output?.properties?.page);
  if (paging?.type !== "object" || paging.properties?.locator?.type !== "string" ||
      page?.type !== "object" || !Array.isArray(page.required)) return null;
  for (const key of pagingBounds) {
    const bound = paging.properties[key];
    if (bound?.type !== "integer" || ![bound.minimum, bound.maximum, bound.default].every(Number.isSafeInteger) ||
        bound.minimum < 1 || bound.minimum > bound.default || bound.default > bound.maximum) return null;
  }
  const fields = page.properties ?? {};
  const integers = [...pagingBounds, "number", "returned_count", "result_count"];
  const locator = fields.next_locator;
  const types = (locator?.anyOf ?? locator?.oneOf)?.map(item => item.type) ?? locator?.type;
  if (![...integers, "next_locator", "expires_at", "more_matches"].every(key => page.required.includes(key)) ||
      !integers.every(key => fields[key]?.type === "integer") ||
      fields.expires_at?.type !== "string" || fields.expires_at.format !== "date-time" ||
      fields.more_matches?.type !== "boolean" || !Array.isArray(types) ||
      !types.includes("string") || !types.includes("null")) return null;
  const incoming = paging.properties.locator;
  const variants = locator.anyOf ?? locator.oneOf ?? [locator];
  if (types.length !== 2) return null;
  const outgoing = variants.find(item => item.type === "string") ?? locator;
  const candidates = outgoing.enum ?? (outgoing.const !== undefined ? [outgoing.const] : null);
  if (candidates) {
    for (const value of candidates) {
      if (value === null) continue;
      try {
        text(value, "advertised locator");
        validateJsonValueAgainstSchema(value, outgoing);
        validateJsonValueAgainstSchema({locator: value}, paging);
      } catch { return null; }
    }
  } else {
    // Enable only the published string constraint forms we can prove round-trip.
    if (Object.keys(incoming).some(key => !["type", "title", "description", "minLength", "maxLength", "format", "pattern"].includes(key)) ||
        (outgoing.minLength ?? 0) < Math.max(1, incoming.minLength ?? 0) ||
        (outgoing.maxLength ?? Infinity) > (incoming.maxLength ?? Infinity) ||
        (incoming.pattern && incoming.pattern !== outgoing.pattern) ||
        (incoming.format && incoming.format !== outgoing.format)) return null;
  }
  try { validateJsonValueAgainstSchema({}, paging, "default paging"); } catch { return null; }
  return paging;
}

export function buildSearchRequest(input = {}, description) {
  const {text: query, source, paging} = input;
  exactKeys(input, ["text", ...(source === undefined ? [] : ["source"]), ...(paging === undefined ? [] : ["paging"])], "search request");
  const request = {text: text(query, "search text")};
  if (source !== undefined) request.source = validateSourceReference(source);
  const schema = searchPaging(description);
  if (!schema) {
    if (paging !== undefined) throw new TypeError("Search paging is unavailable");
    return request;
  }
  const options = paging === undefined ? {} : object(paging, "paging");
  if (Object.hasOwn(options, "locator")) {
    exactKeys(options, ["locator"], "continuation");
    text(options.locator, "locator");
  } else if (Object.keys(options).some(key => !pagingBounds.includes(key))) {
    throw new TypeError("Unsupported search paging option");
  }
  request.paging = validateJsonValueAgainstSchema(options, schema, "paging");
  return request;
}
export function buildCreateRequest(input = {}) {
  exactKeys(input, ["source", "changes"], "create request");
  return {source: validateSourceReference(input.source), changes: validateChanges(input.changes, "changes")};
}
export function buildUpdateRequest(input = {}) {
  exactKeys(input, ["targets"], "update request");
  return {targets: targets(input.targets, {withChanges: true})};
}
export function buildDeleteRequest(input = {}) {
  exactKeys(input, ["targets"], "delete request");
  return {targets: targets(input.targets, {withChanges: false})};
}

export function createConceptualCustomer({records, evidence, confidence, conflicts = [], uncertainty} = {}) {
  if (!Array.isArray(records) || records.length === 0) throw new TypeError("Conceptual reconciliation requires source records");
  if (!Array.isArray(evidence) || evidence.length === 0) throw new TypeError("Conceptual reconciliation requires evidence");
  if (!Array.isArray(conflicts)) throw new TypeError("Conceptual reconciliation conflicts must be an array");
  text(confidence, "confidence");
  text(uncertainty, "uncertainty");
  records.forEach((item, index) => {
    object(item, `records[${index}]`);
    validateSourceReference(item.source, `records[${index}].source`);
    validateSourceRecord(item.record, `records[${index}].record`);
  });
  evidence.forEach((item, index) => object(item, `evidence[${index}]`));
  const result = {records: clone(records), evidence: clone(evidence), confidence, conflicts: clone(conflicts), uncertainty};
  assertNoPrivateKeys(result, "conceptual customer evidence");
  return result;
}
