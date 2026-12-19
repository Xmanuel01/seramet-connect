/**
 * The record identifier namespace of an installation (ORD-<NS>-00001), derived from its
 * enrollment. The till derives it at bootstrap (node:crypto, `recordNamespaceFor`) and the cloud
 * derives it again for every replayed command, so the namespace is never taken from a request.
 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export async function installationRecordNamespace(tenantId: string, deviceId: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${tenantId}\u0000${deviceId}`)),
  );
  let value = "L";
  for (let index = 0; index < 7; index += 1) value += ALPHABET[digest[index]! % 32];
  return value;
}
