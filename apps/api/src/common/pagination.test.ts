import { describe, expect, it } from "vitest";
import { AppException } from "./errors.js";
import { decodeCursor, encodeCursor, pageArgs, pageQuerySchema, toPage } from "./pagination.js";

const ID = "0192f1c0-7b1a-7000-8000-000000000001";
const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `0192f1c0-7b1a-7000-8000-00000000000${i + 1}` }));

describe("pageQuerySchema", () => {
  it("defaults the limit and coerces it from the query string", () => {
    expect(pageQuerySchema.parse({})).toEqual({ limit: 20 });
    expect(pageQuerySchema.parse({ limit: "50" })).toEqual({ limit: 50 });
  });

  it.each(["0", "101", "-1", "1.5", "abc"])("rejects limit %s", (limit) => {
    expect(pageQuerySchema.safeParse({ limit }).success).toBe(false);
  });
});

describe("cursor", () => {
  it("round-trips an id and does not show it in the clear", () => {
    const cursor = encodeCursor(ID);
    expect(decodeCursor(cursor)).toBe(ID);
    expect(cursor).not.toContain(ID);
  });

  it.each(["", "not-base64-of-an-id", encodeCursor("not-a-uuid")])("rejects %j as a 400", (cursor) => {
    expect(() => decodeCursor(cursor)).toThrow(AppException);
  });
});

describe("pageArgs", () => {
  it("reads one extra row and starts after the cursor", () => {
    expect(pageArgs({ limit: 10 })).toEqual({ take: 11, orderBy: { id: "asc" } });
    expect(pageArgs({ limit: 10, cursor: encodeCursor(ID) })).toEqual({ take: 11, orderBy: { id: "asc" }, where: { id: { gt: ID } } });
  });
});

describe("toPage", () => {
  it("has a nextCursor pointing at the last row when more rows exist", () => {
    const page = toPage(rows(3), 2, (row) => row.id);
    expect(page.data).toHaveLength(2);
    expect(decodeCursor(page.nextCursor ?? "")).toBe(page.data[1]);
  });

  it("has no nextCursor on the last page, full or not, or when empty", () => {
    expect(toPage(rows(2), 2, (row) => row.id).nextCursor).toBeNull();
    expect(toPage(rows(1), 2, (row) => row.id).nextCursor).toBeNull();
    expect(toPage([], 2, (row: { id: string }) => row.id)).toEqual({ data: [], nextCursor: null });
  });
});
