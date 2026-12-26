/** Injection tokens of the indexer module. */
export const EVENT_SOURCE = Symbol("EVENT_SOURCE");
export const ASSET_REGISTRY = Symbol("ASSET_REGISTRY");
export const PAGE_SINK = Symbol("PAGE_SINK");
/** What runs inside the page transaction for events stored for the first time (the matcher, I-03). */
export const NEW_EVENTS_HANDLER = Symbol("NEW_EVENTS_HANDLER");
