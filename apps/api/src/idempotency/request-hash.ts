import { createHash } from "node:crypto";

/** JSON with object keys in sorted order at every depth, so two bodies that differ only in key order hash alike. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Identifies a request for idempotency: the method, the target with its query, and the body. */
export function requestHash(method: string, target: string, body: unknown): string {
  return createHash("sha256")
    .update(`${method.toUpperCase()} ${target}\n${canonicalJson(body)}`)
    .digest("hex");
}
