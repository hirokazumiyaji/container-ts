import { connect, resolveTarget } from "../../src/backend/connect.ts";
import type { BackendKind } from "../../src/options.ts";

/** From a mirror of Docker Hub that has no pull limit for anonymous users. */
export const ALPINE = "public.ecr.aws/docker/library/alpine:3.20";
export const NGINX = "public.ecr.aws/docker/library/nginx:alpine";
export const REDIS = "public.ecr.aws/docker/library/redis:7-alpine";

/**
 * The backends to test against: those that respond, or exactly the one that
 * `CONTAINERTS_BACKEND` names, so that CI cannot pass by skipping it.
 */
export async function availableBackends(): Promise<BackendKind[]> {
  const required = process.env["CONTAINERTS_BACKEND"] as BackendKind | undefined;
  if (required !== undefined) {
    return [required];
  }
  const all: BackendKind[] = ["apple", "docker"];
  const responds = await Promise.all(
    all.map(async (backend) => {
      try {
        await connect(await resolveTarget({ backend })).list();
        return true;
      } catch {
        return false;
      }
    }),
  );
  return all.filter((_, index) => responds[index]);
}
