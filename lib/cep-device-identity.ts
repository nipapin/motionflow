/**
 * Match a CEP login request to an already-occupied device seat.
 * Keep this aligned with CEP `src/js/lib/utils/device-session.ts` (MAC hex).
 */

export type CepDeviceFingerprint = {
  mac?: string;
  user?: string;
  os?: string;
};

export type OccupiedCepDevice = {
  name?: string | null;
  user_fingerprint?: string | null;
};

/** 6-byte MAC as 12 hex chars. Hashed fingerprints (32+ hex) are not MACs. */
export function realMacHex(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const hex = raw.trim().replace(/[:.-]/g, "").toLowerCase();
  return /^[a-f0-9]{12}$/.test(hex) && hex !== "000000000000" && hex !== "ffffffffffff"
    ? hex
    : null;
}

export function parseDeviceFingerprint(
  json: string | null | undefined,
): CepDeviceFingerprint | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as unknown;
    if (value && typeof value === "object") return value as CepDeviceFingerprint;
  } catch {
    /* ignore */
  }
  return null;
}

/** A shared OS username does not identify a machine, even at the seat limit. */
export function findReusableOccupiedDevice<T extends OccupiedCepDevice>(
  incoming: CepDeviceFingerprint | null,
  occupied: T[],
): T | undefined {
  const incomingMac = realMacHex(incoming?.mac);
  if (!incomingMac) return undefined;
  return occupied.find(
    (device) => realMacHex(parseDeviceFingerprint(device.user_fingerprint)?.mac) === incomingMac,
  );
}
