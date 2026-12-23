/**
 * The API base URL: an explicit `VITE_MUXPAY_API_URL` when set, otherwise the page's own origin
 * (the Vite dev and preview servers proxy `/v1` to the local API). Never read an API key from
 * the environment here: Vite inlines `VITE_*` values into public JavaScript.
 */
export function resolveApiBaseUrl(configured: string | undefined, origin: string): string {
  const value = configured?.trim();
  return value === undefined || value === "" ? origin : value;
}

/** The only public build-time setting the dashboard reads. */
export interface DashboardPublicEnv {
  readonly VITE_MUXPAY_API_URL?: string | undefined;
}

export function apiBaseUrlForPage(env: DashboardPublicEnv, origin: string): string {
  return resolveApiBaseUrl(env.VITE_MUXPAY_API_URL, origin);
}
