/** Readiness strategies for `run`'s `waitFor` option. */
export { forFunc } from "./custom.ts";
export { type ExecWaitOptions, forExec } from "./exec.ts";
export { type ExitWaitOptions, forExit } from "./exit.ts";
export { forHealthcheck } from "./healthcheck.ts";
export { forHttp, type HttpWaitOptions } from "./http.ts";
export { forLog, type LogWaitOptions } from "./log.ts";
export { forAll, forAny, type MultiWaitOptions } from "./multi.ts";
export { forExposedPort, forListeningPort, type PortWaitOptions } from "./port.ts";
export type { WaitOptions, WaitStrategy, WaitTarget } from "./strategy.ts";
