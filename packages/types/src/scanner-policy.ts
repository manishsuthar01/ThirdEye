/** Maximum age of an offline vulnerability database, measured from its upstream update. */
export const MAX_DB_AGE = 24 * 3600000;

export function validateFreshness(updatedAt: string, now = Date.now()) {
    const age = now - Date.parse(updatedAt);
    if (!Number.isFinite(age) || age < 0 || age > MAX_DB_AGE) throw new Error("Invalid or stale Trivy database");
}

export const MAX_OUTPUT_BYTES = 50 * 1024 * 1024;
