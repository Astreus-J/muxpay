// Deliberately violates the no-explicit-any rule; used by eslint-config.test.mjs.
export function acceptAnything(value: any): string {
  return String(value);
}
