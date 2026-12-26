# ADR-0005: Zod as the single validation strategy

Status: Proposed · Date: 2026-12-17

## Context
The brief asks to pick Zod or class-validator and stay consistent. The SDK, API and OpenAPI need the same type definitions.

## Decision
Zod 4 schemas in `packages/shared`, used for request validation (via `nestjs-zod`), response typing, SDK types, webhook event parsing, env validation, and OpenAPI generation. No `class-validator` anywhere.

## Alternatives considered
- **class-validator + class-transformer**: idiomatic Nest, but types live in classes tied to Nest, cannot be reused in the SDK without importing decorators, and duplicate TypeScript types.
- **TypeBox / Valibot**: viable; smaller ecosystem for Nest OpenAPI.

## Consequences
+ One schema, many consumers; SDK gets exact types with no codegen step in the MVP.
− `nestjs-zod` 5.6.0 and Zod 4.6.7 behavior with Nest 12 and Swagger is unverified (H-05). Fallback: manual `ZodValidationPipe` and `zod-to-openapi`.

## Amendment 2026-12-18 (spike R-05)
`nestjs-zod` 5.6.0 works with Zod 4.6.7 and generates OpenAPI constraints (VF-37). It rejects with its own error body, so the global exception filter must translate Zod validation errors and Prisma errors (`P2002`, `P0001`) into RFC 9457 `application/problem+json` (issue B-01). The manual `ZodValidationPipe` fallback was not needed.