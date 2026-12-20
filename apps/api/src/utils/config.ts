export const DEFAULT_MAX_FILE_SIZE_MB = 25;

/**
 * Parses MAX_FILE_SIZE_MB defensively.
 * Invalid, non-finite or non-positive values fall back to the default,
 * so a typo in the environment can never silently disable the limit.
 */
export function getMaxFileSizeBytes(env: { MAX_FILE_SIZE_MB?: string }): number {
  const parsed = Number(env.MAX_FILE_SIZE_MB);
  const megabytes = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_FILE_SIZE_MB;
  return Math.floor(megabytes * 1024 * 1024);
}
