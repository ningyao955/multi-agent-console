/**
 * In-memory credential vault for the mock adapter.
 * Secrets stay here. Project records only keep a credentialRef.
 * There is intentionally no getter that returns the secret.
 */

const secrets = new Map<string, string>();

export function putSecret(credentialRef: string, secret: string): void {
  secrets.set(credentialRef, secret);
}

export function hasSecret(credentialRef: string): boolean {
  return secrets.has(credentialRef);
}

export function revokeSecret(credentialRef: string): void {
  secrets.delete(credentialRef);
}

/** Test and refresh stand-in: the vault does not survive a reload. */
export function clearSecrets(): void {
  secrets.clear();
}

export function peekLast4(credentialRef: string): string | null {
  const secret = secrets.get(credentialRef);
  if (!secret) return null;
  return secret.slice(-4);
}

export function dataContainsSecret(data: unknown): boolean {
  const json = JSON.stringify(data);
  for (const secret of secrets.values()) {
    if (secret.length > 0 && json.includes(secret)) return true;
  }
  return false;
}
