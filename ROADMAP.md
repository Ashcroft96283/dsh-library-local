# Roadmap

This is a small, local-first plugin. The roadmap is a direction, not a promise of dates; items ship only when they are genuinely useful, tested, and keep the privacy defaults intact.

## Current: 0.2.x

- Local-private library with Chinese full-text search, extractive summaries, cited lookup, and Agent tools.
- Explicitly opt-in AI Q&A/summary through DSH-configured model routes, with minimal sending and local fallback.
- Explicitly opt-in passphrase-encrypted backups to a user-controlled sync folder, with encrypted rollback before restore.
- Public packaging: MIT license, bilingual README, CI, issue templates, privacy/security documentation.

## Near term: usability and reliability

- Gather real-user feedback and fix reproducible bugs; keep CI green on the documented compatibility baseline.
- Improve first-run guidance for users without fixed memory sources.
- Global search across the whole library with clearer filters, while keeping local deterministic retrieval.
- Safer everyday workflows: undo/trash for deleted documents, clearer backup status, and simpler installation instructions for new profiles.
- Expand compatibility testing only after real verification; do not claim untested DSH/OS versions.

## Later candidates (only with demonstrated need)

- Optional extractors for common document formats (PDF/DOCX/XLSX) as clearly separated adapters, without bloating the zero-dependency core.
- Better local-model guidance for users who want AI without cloud egress.
- Additional import/export conveniences that stay local-first and easy to audit.

## Explicit non-goals for the current design

- Advanced key hierarchy, key rotation, recovery-key escrow, hardware-backed keys, or custom cryptographic primitives.
- Real-time CRDT/operation-log multi-device merge and signed anti-rollback ledgers.
- Claiming third-party cryptographic audit or banking-grade security.
- Silent cloud sync, automatic model calls, or uploading full libraries to a model.

See [CHANGELOG.md](CHANGELOG.md) for shipped changes and [SECURITY.md](SECURITY.md) for reporting boundaries.
