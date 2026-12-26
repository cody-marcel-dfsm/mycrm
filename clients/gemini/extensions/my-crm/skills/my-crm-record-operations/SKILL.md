---
name: my-crm-record-operations
description: Search, read, create, update, or delete organization-described CRM records through exact operations and actions discovered from BOS.
---

# My CRM Record Operations

Apply [individual CRM detail completion](../my-crm-customer-journey/references/detail-display.md)
to named lookups and lead/contact detail results. Resolve the requested record,
then load `my-crm-customer-journey` and complete its compact graph before the
final response. Keep explicit format preferences and ambiguous identity scope.

Use installed BOS discovery to identify the smallest current operation set. Request Describe for those operations and validate all values against its schemas. Use the organization-described entity label and fields; never assume a universal record type.

For search, send the non-empty lookup text extracted from the request. Omit `source` for general federation. When the user names a source, match it to current metadata and copy the entire `{platform, application, plugin}` object. Send one request; BOS owns selection, fan-out, translation, limits, retries, and response assembly. Use a separate read only when current discovery advertises it.

When the current read operation `search` advertises `limits.pagination_supported` and compatible input `paging` and output `page` schemas, add `paging: {}` for server defaults. Apply requested narrower `limit`, `page_size` or `page_limit` only within the current advertised bounds. For legacy or incomplete discovery use text and optional source alone. Follow [the search contract](../my-crm/references/crm-contract-consumption.md).

Present this page with its source evidence. Offer the next page when `page.next_locator` is present. For a requested next page, verify the same signed-in context, current Describe, original criteria and unexpired locator, including after authentication recovery. Repeat the exact text and optional source with only the returned opaque `locator` in `paging`. Keep the locator private to this search. When `page.more_matches` is true, suggest refinement for matches beyond the accessible window. After expiry, lost state, changed context, eviction or rejection, explain that a fresh search requires an explicit request. Never restart automatically.

For create, require one described create-capable source and dynamic changes that satisfy its schema. For update or delete, require unambiguous evidence for one conceptual customer and prepare one request with one to five explicit targets. Copy each source and opaque `record.selector`; place described changes inside each update target. Reject duplicate source-selector pairs, bulk scope, several conceptual customers, and unresolved ambiguity.

Before delete, present every reviewed target, safe summary, effect, source guarantee, cross-source consequence, and reversibility returned by BOS. After affirmative approval invoke the returned action verbatim. Changed content requires a fresh review. Preserve every ordered outcome, its optional readback, and exactly one receipt or public error per target.

Treat reads as point-in-time. Present cross-source mutations as non-atomic and eventually consistent. On `202 in_progress`, show current outcomes, wait the advertised interval, then invoke only the returned bodyless state action. Supply no idempotency key, version, retry counter, reconciliation choice, or execution identity.

For every create, update, or delete, delegate post-mutation invalidation exclusively to `my-crm-cache-maintenance`. Pass confirmed outcomes and receipts once, including successful targets in partial responses and newly confirmed commits from returned state actions, before a subsequent cache-backed read or returning completion to an enclosing skill. Follow its scope, deduplication, and incomplete-maintenance rules; perform no independent invalidation.
