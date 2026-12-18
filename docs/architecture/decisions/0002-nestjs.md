# ADR-0002: NestJS as the backend framework

Status: Proposed · Date: 2026-12-17

## Context
Need modular structure, dependency injection, OpenAPI, guards, queue integration, and multiple entry points (HTTP, indexer, worker) from one codebase. Current version: NestJS 12.7.2 (VF-20); Node ≥ 20 supported.

## Decision
NestJS with the Express adapter, `@nestjs/swagger` for OpenAPI, `@nestjs/config`, `@nestjs/throttler`, `nestjs-pino`. Indexer and worker run as `NestFactory.createApplicationContext` apps.

## Alternatives considered
- **Fastify + hand-rolled modules**: less framework, more glue and conventions to invent in 12 days.
- **Hono/Express minimal**: fastest to start, weaker structure for a growing multi-module system and DI-based testing.
- **tRPC**: not a public REST API; wrong for third-party tenants.

## Consequences
+ Clear module boundaries, guards for tenancy, testable providers.
− Decorator and DI learning curve; heavier than a micro-framework.
− Compatibility of Nest 12 with Prisma 7 and `nestjs-zod` is not yet verified (H-05, issue R-05). Fallback: Fastify with Zod type provider, keeping modules and services unchanged.
