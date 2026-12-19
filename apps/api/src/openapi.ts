import type { INestApplication } from "@nestjs/common";
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from "@nestjs/swagger";
import { cleanupOpenApiDoc } from "nestjs-zod";
import { ProblemDetailsDto } from "./common/problem-details.dto.js";
import { HealthLiveDto, HealthReadyDto } from "./health/health.dto.js";

export const OPENAPI_DOCS_PATH = "docs";
export const OPENAPI_JSON_PATH = "v1/openapi.json";

type JsonObject = Record<string, unknown>;

const isJsonObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

function openApiConfig(): Omit<OpenAPIObject, "paths"> {
  return new DocumentBuilder()
    .setOpenAPIVersion("3.0.0")
    .setTitle("MuxPay API")
    .setDescription(
      "MuxPay identifies Stellar payments by mux id and exposes customers, balances, payment reads and webhook endpoints under `/v1`. " +
        "Authenticate every request with `Authorization: Bearer mpk_<prefix>_<secret>`. Amounts are decimal strings of base units. " +
        "Errors are RFC 9457 `application/problem+json` with a stable `code`. The unversioned `/health` probes are public.",
    )
    .setVersion("0.0.0")
    .setLicense("Apache-2.0", "https://www.apache.org/licenses/LICENSE-2.0")
    .addServer("/", "Current host")
    .addBearerAuth(
      {
        type: "http",
        scheme: "bearer",
        bearerFormat: "MuxPay API key",
        description: "API key in the form `mpk_<prefix>_<secret>`.",
      },
      "bearer",
    )
    .addSecurityRequirements("bearer")
    .addGlobalParameters({
      name: "X-Request-Id",
      in: "header",
      required: false,
      description: "Optional request id matching `[A-Za-z0-9._-]{8,64}`. Echoed in the response; otherwise one is generated.",
      schema: { type: "string", pattern: "^[A-Za-z0-9._-]{8,64}$" },
    })
    .addTag("customers", "Customers and their ledger balances.")
    .addTag("payments", "Payment reads with chain evidence.")
    .addTag("vaults", "Vault balances from the subledger.")
    .addTag("webhooks", "Webhook endpoint management; requires the `admin` scope and the strict rate limit.")
    .addTag("health", "Public, unversioned liveness and readiness probes.")
    .build();
}

/**
 * OAS 3.0 has no null type: `nullable` only works next to a `type`, and the Zod
 * converter emits `nullable: true` beside an untyped `anyOf` for `z.json()`. Distributing
 * `nullable` to the union branches keeps the schema equivalent and valid for linters.
 */
function makeBranchNullable(branch: unknown): void {
  if (!isJsonObject(branch)) return;
  if (branch["type"] !== undefined) {
    branch["nullable"] = true;
    return;
  }
  for (const combinator of ["anyOf", "oneOf", "allOf"]) {
    const nested = branch[combinator];
    if (Array.isArray(nested)) nested.forEach(makeBranchNullable);
  }
}

function normalizeSchemas(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(normalizeSchemas);
    return;
  }
  if (!isJsonObject(node)) return;
  if (node["nullable"] === true && node["type"] === undefined) {
    let distributed = false;
    for (const combinator of ["anyOf", "oneOf"]) {
      const branches = node[combinator];
      if (Array.isArray(branches)) {
        branches.forEach(makeBranchNullable);
        distributed = true;
      }
    }
    if (distributed) delete node["nullable"];
  }
  Object.values(node).forEach(normalizeSchemas);
}

/** The unversioned `/health` probes are public: override the global bearer requirement. */
function markHealthPublic(document: OpenAPIObject): void {
  const paths = document.paths as unknown as Record<string, JsonObject>;
  for (const [path, pathItem] of Object.entries(paths)) {
    if (!path.startsWith("/health/")) continue;
    for (const operation of Object.values(pathItem)) {
      if (isJsonObject(operation)) operation["security"] = [];
    }
  }
}

/** Fixes representation details of the generated OpenAPI 3.0 document. */
function normalizeDocument(document: OpenAPIObject): OpenAPIObject {
  markHealthPublic(document);
  normalizeSchemas(document);
  return document;
}

/** The OpenAPI document built from the Nest controllers and their Zod DTOs. */
export function createOpenApiDocument(app: INestApplication): OpenAPIObject {
  const document = SwaggerModule.createDocument(app, openApiConfig(), {
    extraModels: [ProblemDetailsDto, HealthLiveDto, HealthReadyDto],
  });
  return normalizeDocument(cleanupOpenApiDoc(document));
}

/** Serves `/v1/openapi.json` always and the `/docs` Swagger UI outside production only. */
export function setupOpenApi(app: INestApplication, nodeEnv: string): void {
  SwaggerModule.setup(OPENAPI_DOCS_PATH, app, createOpenApiDocument(app), {
    jsonDocumentUrl: OPENAPI_JSON_PATH,
    ui: nodeEnv !== "production",
  });
}
