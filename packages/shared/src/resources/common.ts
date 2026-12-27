import { z } from "zod";

/** Default and maximum page sizes shared by every cursor-paginated list endpoint. */
export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;

/** `?limit=` (1 to 100, default 20) and `?cursor=`, the same for every list endpoint (docs/api/README.md). */
export const pageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT).describe("Page size, 1 to 100."),
  cursor: z.string().min(1).max(256).optional().describe("Opaque cursor from the previous page's nextCursor."),
});

/** The response schema of a list endpoint: `{ data, nextCursor }`. */
export const pageOf = <Item extends z.ZodType>(item: Item) =>
  z.object({ data: z.array(item), nextCursor: z.string().nullable().describe("Null on the last page.") });

/** One page of a cursor-paginated list. */
export interface Page<Item> {
  data: Item[];
  nextCursor: string | null;
}

/** Caller-supplied pagination options. */
export interface PageRequest {
  limit?: number;
  cursor?: string;
}
