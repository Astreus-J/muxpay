/**
 * Shared Prettier settings. Line endings follow the checkout (`auto`) so LF in
 * CI and CRLF on Windows both pass `format:check`.
 */
export default {
  printWidth: 160,
  trailingComma: "all",
  endOfLine: "auto",
};
