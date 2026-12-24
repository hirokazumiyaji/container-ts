import { ContainerError, invalidConfig, unsupported } from "../errors.ts";
import { checkWaitOptions, poll, type WaitOptions, type WaitStrategy } from "./strategy.ts";

/** Ready once the image's own `HEALTHCHECK` reports healthy. Docker only. */
export function forHealthcheck(options: WaitOptions = {}): WaitStrategy {
  checkWaitOptions(options);
  const what = "forHealthcheck()";
  return {
    validate(backend) {
      if (backend === "apple") {
        throw unsupported("apple", "containers have no health checks");
      }
    },
    waitUntilReady: (container, signal) =>
      poll(what, container, signal, options, async (deadline) => {
        const { state, health } = await container.inspect({ signal: deadline });
        if (state === "running" && health === undefined) {
          throw invalidConfig(what, "the image defines no HEALTHCHECK");
        }
        if (health === "unhealthy") {
          throw new ContainerError("WAIT_FAILED", `${what}: the container is unhealthy`);
        }
        return health === "healthy";
      }),
  };
}
