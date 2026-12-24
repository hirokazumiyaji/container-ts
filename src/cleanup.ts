/** The part of a test context that `node:test` or Vitest provides. */
export type TestContext =
  | { after(callback: () => Promise<void>): unknown }
  | { onTestFinished(callback: () => Promise<void>): unknown };

/**
 * Dispose of a container or network at the end of a test, for runtimes and
 * compilers without `await using`.
 *
 * @example `const redis = cleanup(t, await run("redis:7-alpine"));`
 */
export function cleanup<T extends AsyncDisposable>(t: TestContext, resource: T): T {
  const dispose = async (): Promise<void> => resource[Symbol.asyncDispose]();
  if ("after" in t) {
    t.after(dispose);
  } else {
    t.onTestFinished(dispose);
  }
  return resource;
}
