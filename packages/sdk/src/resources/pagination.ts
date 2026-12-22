import type { Page, PageRequest } from "@muxpay/shared";

export type { Page, PageRequest } from "@muxpay/shared";

/** A cursor-paginated list: iterate every item lazily, or read one page with `page()`. */
export interface Paginated<Item> extends AsyncIterable<Item> {
  /** Reads one page. Options override the cursor or limit passed to `list()`. */
  page(options?: PageRequest): Promise<Page<Item>>;
}

/**
 * Builds a lazy async iterable over pages. Only one page is held in memory at a time, and iteration
 * stops as soon as a page reports `nextCursor: null`.
 */
export function paginated<Item>(fetchPage: (request: PageRequest) => Promise<Page<Item>>, initial: PageRequest = {}): Paginated<Item> {
  const pageRequest = (options: PageRequest = {}): PageRequest => {
    const limit = options.limit ?? initial.limit;
    const cursor = options.cursor ?? initial.cursor;
    return {
      ...(limit === undefined ? {} : { limit }),
      ...(cursor === undefined ? {} : { cursor }),
    };
  };

  return {
    page(options?: PageRequest): Promise<Page<Item>> {
      return fetchPage(pageRequest(options));
    },

    async *[Symbol.asyncIterator](): AsyncGenerator<Item, void, undefined> {
      let cursor = initial.cursor;
      for (;;) {
        const page = await fetchPage({
          ...(initial.limit === undefined ? {} : { limit: initial.limit }),
          ...(cursor === undefined ? {} : { cursor }),
        });
        for (const item of page.data) yield item;
        if (page.nextCursor === null) return;
        cursor = page.nextCursor;
      }
    },
  };
}
