import "reflect-metadata";
import { readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "./app.module.js";
import { configureApp } from "./bootstrap.js";
import { createLogger } from "./common/logging.js";
import { testConfig } from "./common/test-config.js";
import { APP_CONFIG, LOGGER, PG_POOL, REDIS_CLIENT } from "./common/tokens.js";

const SNAPSHOT_PATH = fileURLToPath(new URL("../../../docs/api/openapi.json", import.meta.url));

interface OpenApiParameter {
  name: string;
  in: string;
  required?: boolean;
  schema?: Record<string, unknown>;
}

interface OpenApiResponse {
  description?: string;
  content?: Record<string, { schema?: Record<string, unknown> }>;
  headers?: Record<string, unknown>;
}

interface OpenApiOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  security?: Record<string, string[]>[];
  parameters?: OpenApiParameter[];
  responses?: Record<string, OpenApiResponse>;
}

interface OpenApiSchema {
  type?: string;
  nullable?: boolean;
  properties?: Record<string, OpenApiSchema>;
  items?: OpenApiSchema;
  required?: string[];
  enum?: unknown[];
  anyOf?: OpenApiSchema[];
  $ref?: string;
}

interface OpenApiDocument {
  openapi: string;
  servers?: { url: string; description?: string }[];
  info: { title: string; description?: string; version: string; license?: { name?: string; url?: string } };
  security?: Record<string, string[]>[];
  tags?: { name: string; description?: string }[];
  paths: Record<string, Record<string, OpenApiOperation>>;
  components?: {
    securitySchemes?: Record<string, { type?: string; scheme?: string; bearerFormat?: string }>;
    schemas?: Record<string, OpenApiSchema>;
  };
}

async function startApp(nodeEnv: "test" | "production"): Promise<{ app: INestApplication; base: string }> {
  const config = testConfig({ PORT: 0, LOG_LEVEL: "silent", NODE_ENV: nodeEnv });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(LOGGER)
    .useValue(createLogger("silent"))
    .overrideProvider(PG_POOL)
    .useValue({ query: vi.fn().mockResolvedValue({}), end: vi.fn().mockResolvedValue(undefined) })
    .overrideProvider(REDIS_CLIENT)
    .useValue({ ping: vi.fn().mockResolvedValue("PONG"), quit: vi.fn().mockResolvedValue("OK") })
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${(app.getHttpServer() as { address(): AddressInfo }).address().port}`;
  return { app, base };
}

describe("OpenAPI contract", () => {
  let app: INestApplication;
  let base: string;
  let document: OpenApiDocument;

  beforeAll(async () => {
    ({ app, base } = await startApp("test"));
    const res = await fetch(`${base}/v1/openapi.json`);
    expect(res.status).toBe(200);
    document = (await res.json()) as OpenApiDocument;
  });

  afterAll(async () => {
    await app.close();
  });

  it("matches the committed snapshot at docs/api/openapi.json", () => {
    if (process.env.UPDATE_OPENAPI === "1") {
      writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(document, null, 2)}\n`, "utf8");
    }
    const committed = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as unknown;
    expect(document).toEqual(committed);
  });

  it("documents every implemented public endpoint", () => {
    const surface = Object.fromEntries(Object.entries(document.paths).map(([path, methods]) => [path, Object.keys(methods).sort()]));
    expect(surface).toEqual({
      "/health/live": ["get"],
      "/health/ready": ["get"],
      "/v1/adjustments": ["post"],
      "/v1/api-keys": ["get", "post"],
      "/v1/api-keys/current": ["get"],
      "/v1/api-keys/{id}": ["delete"],
      "/v1/assets": ["get", "post"],
      "/v1/customers": ["get", "post"],
      "/v1/customers/{id}": ["get", "patch"],
      "/v1/customers/{id}/balances": ["get"],
      "/v1/destinations": ["get", "post"],
      "/v1/destinations/{id}": ["get"],
      "/v1/payments": ["get"],
      "/v1/payments/{id}": ["get"],
      "/v1/payments/{id}/assignment": ["post"],
      "/v1/payments/{id}/postings": ["get"],
      "/v1/payments/{id}/reversal": ["post"],
      "/v1/reconciliations": ["post"],
      "/v1/vaults": ["get", "post"],
      "/v1/vaults/{id}": ["get"],
      "/v1/vaults/{id}/assets": ["post"],
      "/v1/vaults/{id}/balances": ["get"],
      "/v1/webhook-deliveries": ["get"],
      "/v1/webhook-deliveries/{id}/redeliver": ["post"],
      "/v1/webhook-endpoints": ["get", "post"],
      "/v1/webhook-endpoints/{id}": ["delete"],
      "/v1/webhook-endpoints/{id}/rotate-secret": ["post"],
    });
  });

  it("gives every operation a stable identity, auth, success schema and declared responses", () => {
    expect(document.openapi).toBe("3.0.0");
    expect(document.servers).toEqual([{ url: "/", description: "Current host" }]);
    expect(document.info).toMatchObject({ title: "MuxPay API", version: "0.0.0", license: { name: "Apache-2.0" } });
    expect(document.info.description).toBeTruthy();
    expect(document.security).toEqual([{ bearer: [] }]);
    expect(document.components?.securitySchemes?.bearer).toMatchObject({ type: "http", scheme: "bearer", bearerFormat: "MuxPay API key" });

    const operationIds = new Set<string>();
    for (const [path, methods] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const label = `${method.toUpperCase()} ${path}`;
        expect(operation.operationId, label).toBeTruthy();
        expect(operationIds.has(operation.operationId ?? ""), `${label}: duplicate operationId`).toBe(false);
        operationIds.add(operation.operationId ?? "");
        expect(operation.summary, label).toBeTruthy();
        expect(operation.description, label).toBeTruthy();
        expect(operation.tags?.length, label).toBeGreaterThan(0);
        expect(
          operation.parameters?.some((p) => p.name === "X-Request-Id" && p.in === "header" && p.required === false),
          label,
        ).toBe(true);

        const responses = operation.responses ?? {};
        const success = Object.entries(responses).find(([status]) => /^2\d\d$/.test(status));
        expect(success, `${label}: success response`).toBeDefined();
        expect(success?.[1].description, `${label}: success description`).toBeTruthy();
        expect(success?.[1].content?.["application/json"]?.schema, `${label}: success schema`).toBeDefined();
        expect(success?.[1].headers?.["X-Request-Id"], `${label}: request id header`).toBeDefined();

        if (path.startsWith("/health/")) {
          expect(operation.security, `${label}: public probes override bearer auth`).toEqual([]);
          if (method === "get" && path === "/health/ready") {
            for (const status of ["200", "503"]) {
              expect(responses[status], `${label} ${status}`).toBeDefined();
              expect(responses[status]?.description, `${label} ${status}: description`).toBeTruthy();
              expect(responses[status]?.content?.["application/json"]?.schema, `${label} ${status}: readiness schema`).toEqual({
                $ref: "#/components/schemas/HealthReadyDto",
              });
            }
          }
          continue;
        }

        expect(operation.security, `${label}: inherits global bearer auth`).toBeUndefined();
        for (const status of ["400", "401", "403", "429", "500"]) {
          const response = responses[status];
          expect(response, `${label} ${status}`).toBeDefined();
          expect(response?.description, `${label} ${status}: description`).toBeTruthy();
          expect(response?.content?.["application/problem+json"]?.schema, `${label} ${status}: problem schema`).toEqual({
            $ref: "#/components/schemas/ProblemDetailsDto",
          });
        }
      }
    }
    expect(operationIds.size).toBe(34);
  });

  it("reflects Zod validation and response shapes in the component schemas", () => {
    const schemas = document.components?.schemas ?? {};
    expect(schemas.CreateCustomerDto?.properties?.externalId).toMatchObject({ type: "string", minLength: 1, maxLength: 255 });
    expect(schemas.PaymentDto?.properties?.amount).toMatchObject({ type: "string", pattern: "^[0-9]+$" });
    expect(schemas.CreateWebhookEndpointDto?.properties?.events).toMatchObject({ type: "array", minItems: 1 });
    expect(schemas.CreatedWebhookEndpointDto?.properties?.secret).toMatchObject({ type: "string" });
    expect(schemas.CreatedWebhookEndpointDto?.required).toContain("secret");
    expect(schemas.RotatedWebhookEndpointDto?.properties?.secret).toMatchObject({ type: "string" });
    expect(schemas.RotatedWebhookEndpointDto?.properties?.previousSecretExpiresAt).toMatchObject({ type: "string", nullable: true });
    expect(schemas.RotatedWebhookEndpointDto?.required).toEqual(expect.arrayContaining(["secret", "previousSecretExpiresAt"]));
    expect(schemas.WebhookEndpointListDto?.properties?.data).toMatchObject({ type: "array" });
    expect(schemas.WebhookDeliveryDto?.properties?.eventId).toMatchObject({ type: "string" });
    const redeliver = document.paths["/v1/webhook-deliveries/{id}/redeliver"]?.["post"];
    expect(redeliver?.operationId).toBe("redeliverWebhookDelivery");
    expect(redeliver?.responses?.["202"]?.content?.["application/json"]?.schema).toEqual({ $ref: "#/components/schemas/WebhookDeliveryDto" });
    const delivery = schemas.WebhookDeliveryPageDto?.properties?.data?.items;
    const attempt = delivery?.properties?.attempts?.items;
    expect(delivery?.properties?.attempts).toMatchObject({ type: "array" });
    expect(attempt?.properties?.durationMs).toMatchObject({ type: "integer", minimum: 0 });
    expect(attempt?.properties?.statusCode).toMatchObject({ type: "integer", nullable: true });
    expect(delivery?.properties).not.toHaveProperty("payload");
    expect(delivery?.properties).not.toHaveProperty("responseBody");
    expect(attempt?.properties).not.toHaveProperty("responseBody");
    expect(schemas.ProblemDetailsDto?.properties?.code).toMatchObject({ type: "string" });
    expect(schemas.ProblemDetailsDto?.properties?.code?.enum).toContain("validation_failed");
    expect(schemas.HealthLiveDto?.properties?.status).toMatchObject({ type: "string", enum: ["ok"] });
    expect(schemas.HealthReadyDto?.properties?.status).toMatchObject({ type: "string", enum: ["ok", "unavailable"] });

    // OAS 3.0 nullable schemas need a type sibling; z.json() unions carry nullable on each branch.
    const jsonValue = schemas.CustomerDto__schema0;
    expect(jsonValue?.nullable).toBeUndefined();
    expect(jsonValue?.anyOf?.length).toBeGreaterThan(0);
    expect(jsonValue?.anyOf?.every((branch) => branch.nullable === true)).toBe(true);
  });

  it("serves the docs UI only outside production", async () => {
    const docs = await fetch(`${base}/docs`);
    expect(docs.status).toBe(200);
    expect(docs.headers.get("content-type")).toContain("text/html");
    expect(await docs.text()).toContain("swagger-ui");

    const production = await startApp("production");
    try {
      const hiddenDocs = await fetch(`${production.base}/docs`);
      expect(hiddenDocs.status).toBe(404);
      expect((await fetch(`${production.base}/docs/swagger-ui-init.js`)).status).toBe(404);

      const spec = await fetch(`${production.base}/v1/openapi.json`);
      expect(spec.status).toBe(200);
      expect(((await spec.json()) as OpenApiDocument).openapi).toBe("3.0.0");
    } finally {
      await production.app.close();
    }
  });
});
