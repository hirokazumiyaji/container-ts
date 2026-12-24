/** Shorter values would redact ordinary text such as "1" or "dev". */
const MIN_SECRET_LENGTH = 4;

/** Replaces known secret values, so diagnostics are safe to print in CI. */
export function createRedactor(secrets: Iterable<string>): (text: string) => string {
  const values = [...new Set(secrets)]
    .filter((value) => value.length >= MIN_SECRET_LENGTH)
    // A secret that contains another one must be replaced first.
    .toSorted((a, b) => b.length - a.length);
  return (text) => values.reduce((result, value) => result.replaceAll(value, "[REDACTED]"), text);
}
