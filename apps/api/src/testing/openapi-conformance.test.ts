import { describe, expect, it } from "vitest";
import { differences, loadSpec, responseSchema } from "./openapi-conformance.js";
import type { Spec } from "./openapi-conformance.js";

const spec: Spec = {
  paths: {},
  components: {
    schemas: {
      Thing: {
        type: "object",
        properties: {
          id: { type: "string" },
          note: { type: "string", nullable: true },
          size: { type: "integer" },
          state: { type: "string", enum: ["open", "closed"] },
          meta: { type: "object", additionalProperties: { type: "string" } },
          tags: { type: "array", items: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
          either: { anyOf: [{ type: "string" }, { type: "integer" }] },
        },
        required: ["id", "note", "size", "state", "meta", "tags", "either"],
      },
      Page: { type: "object", properties: { data: { type: "array", items: { $ref: "#/components/schemas/Thing" } } }, required: ["data"] },
    },
  },
};
const ref = { $ref: "#/components/schemas/Thing" };
const thing = { id: "a", note: null, size: 3, state: "open", meta: { k: "v" }, tags: [{ name: "x" }], either: 7 };

describe("differences", () => {
  it("is empty for a value that conforms, through a $ref and through a page of them", () => {
    expect(differences(spec, ref, thing)).toEqual([]);
    expect(differences(spec, { $ref: "#/components/schemas/Page" }, { data: [thing, thing] })).toEqual([]);
  });

  it("names a field that was renamed on both sides: the new one is unknown and the old one is missing", () => {
    const { id, ...rest } = thing;
    expect(differences(spec, ref, { ...rest, identifier: id })).toEqual(["$.identifier: a field the spec does not have", "$.id: a required field is missing"]);
  });

  it("finds a difference inside an array of a page, with its position", () => {
    const broken = { ...thing, tags: [{ name: "x" }, { label: "y" }] };
    expect(differences(spec, { $ref: "#/components/schemas/Page" }, { data: [thing, broken] })).toEqual([
      "$.data[1].tags[1].label: a field the spec does not have",
      "$.data[1].tags[1].name: a required field is missing",
    ]);
  });

  it("checks the JSON type, null only where the spec allows it, and the values of an enum", () => {
    expect(differences(spec, ref, { ...thing, size: "3" })).toEqual(["$.size: string, the spec says integer"]);
    expect(differences(spec, ref, { ...thing, id: null })).toEqual(["$.id: null, and the spec does not allow null"]);
    expect(differences(spec, ref, { ...thing, state: "paused" })).toEqual(['$.state: "paused" is not one of ["open","closed"]']);
    expect(differences(spec, ref, { ...thing, note: "fine" })).toEqual([]);
  });

  it("accepts any alternative of anyOf and checks the values of a free-form object", () => {
    expect(differences(spec, ref, { ...thing, either: "text" })).toEqual([]);
    expect(differences(spec, ref, { ...thing, either: true })).not.toEqual([]);
    expect(differences(spec, ref, { ...thing, meta: { k: 1 } })).toEqual(["$.meta.k: number, the spec says string"]);
  });

  it("fails loudly when the spec refers to a schema it does not define", () => {
    expect(() => differences(spec, { $ref: "#/components/schemas/Nope" }, {})).toThrow(/does not define/);
  });
});

describe("the published spec", () => {
  const published = loadSpec();

  it("gives a schema to the responses the SDK reads, and refuses one it does not have", () => {
    expect(responseSchema(published, "/v1/customers/{id}", "get", 200)).toBeDefined();
    expect(() => responseSchema(published, "/v1/customers/{id}", "get", 204)).toThrow(/no JSON response 204/);
  });

  it("holds a payment of the exact shape the API returns", () => {
    const payment = {
      id: "0198f2c4-7b1a-7c3e-8d2f-5a6b7c8d9e0f",
      status: "confirmed",
      customerId: null,
      destinationId: null,
      vaultId: "0198f2c4-7b1a-7c3e-8d2f-5a6b7c8d9e01",
      assetId: "0198f2c4-7b1a-7c3e-8d2f-5a6b7c8d9e02",
      amount: "100",
      from: null,
      txHash: "ab".repeat(32),
      ledger: 1,
      eventId: "0000000000000000001-0000000000",
      occurredAt: "2026-12-20T14:03:11.000Z",
    };
    const schema = responseSchema(published, "/v1/payments", "get", 200);
    expect(differences(published, schema, { data: [payment], nextCursor: null })).toEqual([]);
    expect(differences(published, schema, { data: [{ ...payment, ledger: "1" }], nextCursor: null })).toEqual([
      "$.data[0].ledger: string, the spec says integer",
    ]);
  });
});
