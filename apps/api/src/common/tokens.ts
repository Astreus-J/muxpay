/** Injection tokens shared by the three entry points. */
export const APP_CONFIG = Symbol("APP_CONFIG");
export const LOGGER = Symbol("LOGGER");
export const PG_POOL = Symbol("PG_POOL");
export const REDIS_CLIENT = Symbol("REDIS_CLIENT");
export const HEALTH_PROBES = Symbol("HEALTH_PROBES");
export const SECRET_BOX = Symbol("SECRET_BOX");
