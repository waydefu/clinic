---
paths:
  - 'docs/**'
---

# Documentation and evidence

This repository carries more governance documentation than code, and a stale
cross-reference misleads exactly as much as stale code does.

## What `check:docs` enforces

- Every document under `docs/` must be linked from
  [`docs/README.md`](../../docs/README.md) (current documents) or
  [`docs/HISTORY.md`](../../docs/HISTORY.md) (history), or the gate fails. Dated
  review and handoff records belong in the **Review record** section of the
  history page; retired material belongs under its **Superseded**.
- Every relative markdown link in the repository must resolve.
- A register section that was added or changed must be checked against
  [`current-rules.md`](../../docs/product/current-rules.md): run
  `node scripts/confirm-current-rules.mjs` and follow its list. Read each
  section before passing its code back.
- A short list of known-obsolete claims is rejected by name. If you are
  correcting one of those, update the check as well.

## Dated facts and policy answers

Not restated here: [GOVERNANCE.md](../../GOVERNANCE.md) Conflict resolution 4,
[document-lifecycle.md](../../docs/document-lifecycle.md) §2, and AGENTS.md
Safety Floor 7 (policy answers live only in the decision register).

## Evidence vocabulary

Gate reporting and own-commit-hash citation in any review, handoff or delivery
record follow [CONTRIBUTING.md](../../CONTRIBUTING.md) item 10; status semantics:
[document-lifecycle.md](../../docs/document-lifecycle.md) §2; rung: CLAUDE.md
"Verification". Close a stage with `/handoff-record`.
