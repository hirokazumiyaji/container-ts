import { isIP } from "node:net";
import { posix } from "node:path";
import { invalidConfig } from "./errors.ts";

// A leading "-" would be parsed as a flag by the backend CLI, and control
// characters could forge lines in env files and diagnostics.
const CONTROL = /\p{Cc}/u;

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const IMAGE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/;
const PLATFORM = /^[a-z0-9]+(?:\/[a-z0-9_-]+){1,2}$/;
const LABEL_KEY = /^[a-zA-Z0-9](?:[a-zA-Z0-9_./-]*[a-zA-Z0-9])?$/;
const DNS_LABEL = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const BYTE_SIZE = /^[1-9][0-9]*[KMGTP]?$/;
const USER = /^[a-zA-Z0-9._][a-zA-Z0-9._-]*(?::[a-zA-Z0-9._-]+)?$/;
const SIGNAL = /^(?:[1-9][0-9]?|(?:SIG)?[A-Z][A-Z0-9]*(?:[+-][0-9]+)?)$/;
const CAPABILITY = /^(?:CAP_)?[A-Z][A-Z0-9_]*$/;
const ULIMIT = /^[a-z]+$/;

function matching(pattern: RegExp, description: string) {
  return (option: string, value: string): string => {
    if (!pattern.test(value)) {
      throw invalidConfig(option, `${JSON.stringify(value)} is not ${description}`);
    }
    return value;
  };
}

type Check = (option: string, value: string) => string;

export const checkName: Check = matching(NAME, "a valid name (1-63 of [a-zA-Z0-9_.-])");
export const checkImage: Check = matching(IMAGE, "a valid image reference");
export const checkPlatform: Check = matching(PLATFORM, "a platform such as linux/arm64");
export const checkLabelKey: Check = matching(LABEL_KEY, "a valid label key");
export const checkDnsLabel: Check = matching(DNS_LABEL, "a valid host name label");
export const checkByteSize: Check = matching(BYTE_SIZE, "a positive size such as 512M");
export const checkUser: Check = matching(USER, "a user[:group]");
export const checkSignal: Check = matching(SIGNAL, "a signal name or number");
export const checkCapability: Check = matching(CAPABILITY, "a capability such as NET_ADMIN");
export const checkUlimitName: Check = matching(ULIMIT, "a ulimit name such as nofile");

/** Free text that becomes its own argv element, e.g. a label value. */
export function checkText(option: string, value: string): string {
  if (CONTROL.test(value)) {
    throw invalidConfig(option, "must not contain control characters");
  }
  return value;
}

export function checkArgument(option: string, value: string): string {
  if (value === "" || value.startsWith("-")) {
    throw invalidConfig(option, 'must not be empty or start with "-"');
  }
  return checkText(option, value);
}

/** Command arguments may hold anything but NUL, which argv cannot carry. */
export function checkCommand(option: string, command: readonly string[]): readonly string[] {
  if (command.some((argument) => argument.includes("\0"))) {
    throw invalidConfig(option, "must not contain NUL characters");
  }
  return [...command];
}

export function checkContainerPath(option: string, path: string): string {
  if (!posix.isAbsolute(path) || CONTROL.test(path)) {
    throw invalidConfig(option, `${JSON.stringify(path)} is not an absolute container path`);
  }
  return path;
}

/** `--mount` values are comma-separated key=value lists without escaping. */
export function checkMountField(option: string, value: string): string {
  if (/[,=]/.test(value)) {
    throw invalidConfig(option, 'must not contain "," or "="');
  }
  return checkArgument(option, value);
}

export function checkIp(option: string, value: string): string {
  if (isIP(value) === 0) {
    throw invalidConfig(option, `${JSON.stringify(value)} is not an IP address`);
  }
  return value;
}

export function checkEnv(option: string, env: Readonly<Record<string, string>>): void {
  for (const [key, value] of Object.entries(env)) {
    if (key === "" || key.startsWith("#") || /[=\s\p{Cc}\uFEFF]/u.test(key)) {
      throw invalidConfig(option, `${JSON.stringify(key)} is not a valid variable name`);
    }
    // One line of the env file is one variable; the value is not echoed.
    if (/[\0\r\n]/.test(value)) {
      throw invalidConfig(option, `the value of ${key} must not contain line breaks or NUL`);
    }
  }
}

export function checkPositive(option: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw invalidConfig(option, "must be a positive number");
  }
  return value;
}

export function checkNonNegativeInteger(option: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalidConfig(option, "must be a non-negative integer");
  }
  return value;
}
