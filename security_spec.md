# Cortex Firestore Security Specification

## Data Invariants
1. Every document under `/users/{userId}` and its subcollections (`/apps`, `/mcpTokens`, `/memories`, `/mcpActivities`, `/sessions`) belongs strictly to the authenticated, email-verified user whose `request.auth.uid == userId`.
2. Every created document enforces exact allowed + required keys (`hasAll` + `hasOnly`), `ownerId == request.auth.uid`, valid ID format (`^[a-zA-Z0-9_\-]+$`), strict string length caps, and server-verified timestamps (`createdAt == request.time`, `updatedAt == request.time`).
3. Immutable ownership (`ownerId`, `uid`, `id`) and `createdAt` cannot be altered on update, and updates are constrained via `affectedKeys().hasOnly(...)`.
4. No unauthenticated reads or cross-user list scraping are permitted; root catch-all denies everything not explicitly matched.

## Adversarial Payloads Checked
1. Unauthenticated read/write to `/users/{uid}/apps/{appId}`, `/mcpActivities/{activityId}`, or `/sessions/{sessionId}` -> `PERMISSION_DENIED`.
2. Unverified email user writing profile, app, activity, or session -> `PERMISSION_DENIED`.
3. Cross-user access (`uid !== userId`) on `get`, `list`, `create`, `update`, `delete` -> `PERMISSION_DENIED`.
4. Identity spoofing (`ownerId` set to another UID) -> `PERMISSION_DENIED`.
5. Shadow/ghost field injection (`isAdmin: true`) on create or update -> `PERMISSION_DENIED`.
6. Oversized document ID (>128 chars) or invalid characters (`../`) -> `PERMISSION_DENIED`.
7. Client-forged `createdAt` / `updatedAt` timestamps not matching `request.time` -> `PERMISSION_DENIED`.
8. Mutating `createdAt` or `ownerId` during an update -> `PERMISSION_DENIED`.
9. Oversized `name` (>120 chars), `summary` (>400 chars), `detail` (>2000 chars), or `files` map (>50 files) -> `PERMISSION_DENIED`.
10. Invalid `source`, `status`, `presetId`, `permissionPreset`, or `clientTarget` enum value -> `PERMISSION_DENIED`.
11. Altering `tokenHash` or `prefix` on an existing `mcpTokens` record (only `revoked`, `label`, `updatedAt` may update) -> `PERMISSION_DENIED`.
12. Deleting or reading another user's `memories`, `mcpActivities`, `sessions`, or `mcpTokens` -> `PERMISSION_DENIED`.
