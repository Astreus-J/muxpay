# ADR-0011: API versioning

Status: Proposed · Date: 2026-12-17

## Context
Third parties will depend on the API and webhooks; the SDK is versioned with it.

## Decision
URI versioning (`/v1`). Within a major version, only additive changes (new endpoints, optional fields, new enum values documented as extensible). Breaking changes require `/v2`. Deprecations signaled with `Deprecation` and `Sunset` headers and a changelog entry. Webhook payloads carry `api_version`.

## Alternatives considered
- **Header-based versioning** (date versions, as some payment APIs do): flexible, harder to discover and cache; more infrastructure to implement.
- **No versioning until needed**: cheap now, expensive at the first breaking change.

## Consequences
+ Simple routing and docs.
− Parallel maintenance of two versions when `/v2` appears.
