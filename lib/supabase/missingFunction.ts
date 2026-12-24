/**
 * Whether an rpc failed only because the function is not in the database yet.
 * Migrations here are applied by a person and can lag the deploy, so a caller
 * with another way to the same answer takes it. Any other error is real.
 */
export function isMissingFunction(error: { code?: string } | null): boolean {
  return error?.code === "PGRST202" || error?.code === "42883";
}
