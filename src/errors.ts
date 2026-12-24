/**
 * Stable, machine-readable failure categories. Match on these instead of on
 * messages: the wording of backend CLIs changes between releases.
 */
export type ErrorCode =
  /** An option is malformed, or options contradict each other. */
  | "INVALID_CONFIG"
  /** The selected backend cannot do what was asked. */
  | "UNSUPPORTED_CAPABILITY"
  /** The backend CLI is not installed, or its daemon or service is down. */
  | "BACKEND_UNAVAILABLE"
  /** The backend CLI failed for a reason without a more specific code. */
  | "CLI_FAILED"
  | "CONTAINER_NOT_FOUND"
  | "CONTAINER_NOT_RUNNING"
  | "CONTAINER_RUNNING"
  | "IMAGE_NOT_FOUND"
  | "NETWORK_NOT_FOUND"
  | "NETWORK_IN_USE"
  | "NAME_CONFLICT"
  /** The port was not declared, or has no binding the host can reach. */
  | "PORT_NOT_EXPOSED"
  /** The existing shared container does not match the requested options. */
  | "REUSE_MISMATCH"
  /** The container can no longer become ready. */
  | "WAIT_FAILED"
  /** A time budget of this library ran out. */
  | "TIMEOUT"
  /** The process stopped, but the backend does not report its exit code. */
  | "EXIT_CODE_UNAVAILABLE"
  /** The container path is not a regular file, or exceeds the size limit. */
  | "COPY_REJECTED";

export class ContainerError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** A command of the backend CLI, or a request to the Docker API, failed. */
export class CliError extends ContainerError {
  /** The command or request, without arguments that could be sensitive. */
  readonly command: string;
  /** For a request, the HTTP status. */
  readonly exitCode: number;
  /** The end of the CLI's stderr, or what the daemon answered. */
  readonly stderr: string;

  constructor(code: ErrorCode, command: string, exitCode: number, stderr: string) {
    super(
      code,
      `${command} failed with code ${exitCode}: ${stderr.trim() || "(no stderr output)"}`,
    );
    this.command = command;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/** A started container did not become usable. Unless shared, it was removed. */
export class StartupError extends ContainerError {
  /** The redacted end of the container's logs. */
  readonly logs: string;

  constructor(cause: ContainerError, logs: string) {
    const excerpt = logs.trimEnd().split("\n").slice(-20).join("\n");
    super(
      cause.code,
      excerpt === "" ? cause.message : `${cause.message}\n--- last log lines ---\n${excerpt}`,
      { cause },
    );
    this.logs = logs;
  }
}

/**
 * Report whether `error`, or anything in its `cause` chain or in an
 * `AggregateError`, is a {@link ContainerError} (with `code`, if given).
 */
export function isContainerError(error: unknown, code?: ErrorCode): boolean {
  if (error instanceof ContainerError && (code === undefined || error.code === code)) {
    return true;
  }
  if (error instanceof AggregateError && error.errors.some((e) => isContainerError(e, code))) {
    return true;
  }
  return error instanceof Error && error.cause !== undefined && isContainerError(error.cause, code);
}

/** Clean up because of `error`, and report both if that fails, too. */
export function cleanUpAfter<T>(
  error: unknown,
  what: string,
  cleanUp: () => Promise<T>,
): Promise<T> {
  return cleanUp().catch((cleanupError: unknown) => {
    throw new AggregateError([error, cleanupError], `${what}, and so did cleaning up`);
  });
}

export function invalidConfig(option: string, reason: string): ContainerError {
  return new ContainerError("INVALID_CONFIG", `${option}: ${reason}`);
}

export function unsupported(backend: string, what: string): ContainerError {
  return new ContainerError("UNSUPPORTED_CAPABILITY", `${backend} backend: ${what}`);
}
