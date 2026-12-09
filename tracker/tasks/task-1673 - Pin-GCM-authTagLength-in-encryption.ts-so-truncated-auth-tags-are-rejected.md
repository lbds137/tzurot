---
id: TASK-1673
title: Pin GCM authTagLength in encryption.ts so truncated auth tags are rejected
status: Done
assignee: []
created_date: '2026-12-05T17:09:27Z'
updated_date: '2026-12-09T17:20:21Z'
labels:
  - area:common-types
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1646000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: packages/common-types/src/utils/encryption.ts:191-192 calls createDecipheriv without { authTagLength: 16 } and setAuthTag on whatever length is stored, so Node accepts tags down to 4 bytes (deprecated, DEP0182). A DB-level writer could forge BYOK ciphertexts far below the claimed 128-bit integrity; decryptApiKey also skips isValidEncryptedData.

What: pass { authTagLength: TAG_LENGTH } to createDecipheriv and createCipheriv, and/or reject inputs failing isValidEncryptedData before decrypt. Mind the dual-key rotation window (secrets:rotate-byok) — existing rows already carry 16-byte tags, so no migration expected; verify against a dev row.

Acceptance: a test that a truncated tag is rejected.

Source: cloud ultrareview of a 32-file slice (2026-12-05); mechanism spot-checked by code reading in the main checkout, not runtime-confirmed.
<!-- SECTION:DESCRIPTION:END -->
