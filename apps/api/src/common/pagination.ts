import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { AppException, ErrorCode } from "./errors.js";

export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;

/** `?limit=` (1 to 100) and `?cursor=`, the same for every list endpoint (docs/api/README.md). */
export const pageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT).describe("Page size, 1 to 100."),
  cursor: z.string().min(1).max(256).optional().describe("Opaque cursor from the previous page's nextCursor."),
});
export class PageQueryDto extends createZodDto(pageQuerySchema) {}
export type PageQuery = z.infer<typeof pageQuerySchema>;

/** The response schema of a list endpoint: `{ data, nextCursor }`. */
export const pageOf = <Item extends z.ZodType>(item: Item) =>
  z.object({ data: z.array(item), nextCursor: z.string().nullable().describe("Null on the last page.") });

export interface Page<Item> {
  data: Item[];
  nextCursor: string | null;
}

/** Lists are ordered by id (UUIDv7, so creation order) and the cursor is the last id seen, opaque to clients. */
export const encodeCursor = (id: string): string => Buffer.from(id, "utf8").toString("base64url");

export function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, "base64url").toString("utf8");
  if (!z.uuid().safeParse(id).success) throw new AppException(400, ErrorCode.BadRequest, "The cursor is not valid.");
  return id;
}

/** Prisma arguments for one page. It reads one row more than asked, so `toPage` knows whether another page exists. */
export function pageArgs(query: PageQuery): { take: number; orderBy: { id: "asc" }; where?: { id: { gt: string } } } {
  const base = { take: query.limit + 1, orderBy: { id: "asc" } } as const;
  return query.cursor === undefined ? base : { ...base, where: { id: { gt: decodeCursor(query.cursor) } } };
}

/** Cuts the extra row read by `pageArgs` and sets `nextCursor` when there are more rows. */
export function toPage<Row extends { id: string }, Item>(rows: Row[], limit: number, present: (row: Row) => Item): Page<Item> {
  const pageRows = rows.slice(0, limit);
  const last = pageRows.at(-1);
  return { data: pageRows.map(present), nextCursor: rows.length > limit && last !== undefined ? encodeCursor(last.id) : null };
}
