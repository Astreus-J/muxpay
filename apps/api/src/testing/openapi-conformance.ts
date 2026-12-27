import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The part of a JSON Schema (OpenAPI 3.0 flavour) that the API's published spec uses, and the conformance check needs. */
export interface Schema {
  readonly $ref?: string;
  readonly type?: string;
  readonly nullable?: boolean;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: Schema | boolean;
  readonly items?: Schema;
  readonly anyOf?: readonly Schema[];
  readonly enum?: readonly unknown[];
}

export interface Spec {
  readonly paths: Readonly<
    Record<
      string,
      Readonly<
        Record<string, { readonly responses: Readonly<Record<string, { readonly content?: { readonly "application/json"?: { readonly schema?: Schema } } }>> }>
      >
    >
  >;
  readonly components: { readonly schemas: Readonly<Record<string, Schema>> };
}

const SPEC_URL = new URL("../../../../docs/api/openapi.json", import.meta.url);

/** The OpenAPI document the repository publishes (docs/api/openapi.json, kept in step with the code by the OpenAPI test). */
export function loadSpec(): Spec {
  return JSON.parse(readFileSync(fileURLToPath(SPEC_URL), "utf8")) as Spec;
}

function resolve(spec: Spec, schema: Schema): Schema {
  if (schema.$ref === undefined) return schema;
  const name = schema.$ref.replace("#/components/schemas/", "");
  const target = spec.components.schemas[name];
  if (target === undefined) throw new Error(`The spec refers to ${schema.$ref}, which it does not define.`);
  return resolve(spec, target);
}

/** The schema the spec gives to the response of an operation, with the path as written in the spec (`/v1/customers/{id}`). */
export function responseSchema(spec: Spec, path: string, method: string, status: number): Schema {
  const schema = spec.paths[path]?.[method.toLowerCase()]?.responses[String(status)]?.content?.["application/json"]?.schema;
  if (schema === undefined) throw new Error(`The spec has no JSON response ${status} for ${method.toUpperCase()} ${path}.`);
  return schema;
}

const kind = (value: unknown): string => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);

/**
 * What differs between a value and the schema the spec gives it, as one line per difference (empty when it conforms).
 * It checks what an SDK depends on: the exact set of fields of every object (a field renamed, dropped or added shows up
 * on both sides), that none required is missing, the JSON type of each value, null only where the spec allows it, and the
 * values of an enum. It does not check formats, patterns or lengths.
 */
export function differences(spec: Spec, schema: Schema, value: unknown, at = "$"): string[] {
  const found = resolve(spec, schema);
  if (found.anyOf !== undefined) {
    const attempts = found.anyOf.map((option) => differences(spec, option, value, at));
    return attempts.some((attempt) => attempt.length === 0) ? [] : (attempts[0] ?? []);
  }
  if (value === null) return found.nullable === true ? [] : [`${at}: null, and the spec does not allow null`];

  const actual = kind(value);
  const expected = found.type === "integer" || found.type === "number" ? "number" : (found.type ?? (found.properties === undefined ? actual : "object"));
  if (actual !== expected) return [`${at}: ${actual}, the spec says ${found.type ?? "object"}`];
  if (found.enum !== undefined && !found.enum.includes(value)) return [`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(found.enum)}`];

  if (Array.isArray(value)) {
    return found.items === undefined ? [] : value.flatMap((item, index) => differences(spec, found.items as Schema, item, `${at}[${index}]`));
  }
  if (actual !== "object") return [];

  const record = value as Record<string, unknown>;
  const known = found.properties;
  const out: string[] = [];
  if (known === undefined) {
    // A free-form object: the spec types the values and names no fields.
    const values = typeof found.additionalProperties === "object" ? found.additionalProperties : undefined;
    if (values !== undefined) for (const [name, item] of Object.entries(record)) out.push(...differences(spec, values, item, `${at}.${name}`));
    return out;
  }
  for (const name of Object.keys(record)) if (!(name in known)) out.push(`${at}.${name}: a field the spec does not have`);
  for (const name of found.required ?? []) if (!(name in record)) out.push(`${at}.${name}: a required field is missing`);
  for (const [name, property] of Object.entries(known)) {
    if (name in record) out.push(...differences(spec, property, record[name], `${at}.${name}`));
  }
  return out;
}
