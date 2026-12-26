---
name: my-crm-federation-operations
description: Apply client-side CRM reasoning across source-native records while preserving provenance, conflicts, freshness, partial failures, and uncertainty.
---

# My CRM Federation Operations

Start from one completed provider-neutral operation response. BOS owns source participation and federation. Preserve every returned record and its complete source, opaque selector, entity label, fields, field-level provenance, observation time, coverage, guarantee, warning, and public error.

For advertised paging, keep each page's original evidence and errors. A completed response covers the current page. Offer continuation with `page.next_locator` through record operations and invite refinement when `page.more_matches` signals matches outside the window. Require an explicit fresh search for an unusable locator. Keep possible identities ambiguous while matches or source failures remain unresolved.

Recognize records that may represent one conceptual customer by explaining the evidence, confidence, conflicts, and uncertainty. Never create a durable customer ID, replace source records with a merged object, strengthen source evidence, or claim global identity. Keep conflicting values visible.

Before mutation, require unambiguous evidence for exactly one conceptual customer. Pass its one to five explicit source records to the discovered update or delete operation. Distinct sources keep distinct transaction boundaries. Preserve every ordered result and describe eventual convergence without promising distributed atomicity.

Apply `my-crm-record-operations` mutation safeguards and delegate post-mutation invalidation exclusively to `my-crm-cache-maintenance`. If this skill executes the mutation, hand off confirmed outcomes and receipts once under that owner’s rules; if record operations executes it, let record operations make the handoff. Perform no independent invalidation or duplicate handoff.
