/** Whether to leave containers and networks behind for debugging. */
export function keepsResources(): boolean {
  return process.env["CONTAINERTS_KEEP"] === "1";
}
