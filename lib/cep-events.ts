import "server-only";
import { getRedis } from "@/lib/redis";

export type CepPackEventType = "pack.created" | "pack.updated" | "pack.deleted";

export type CepPackEventPayload = {
  type: CepPackEventType;
  id: string;
  name: string;
  pack_name: string;
  host: "AE" | "PR";
  version?: string | null;
  image_url?: string | null;
  visible?: boolean;
  ts: number;
  author_id: number;
};

export function cepEventsChannel(authorId: number): string {
  return `cep:events:${authorId}`;
}

/** Global fan-out for CEP extension releases (all connected panels; filter by `product`). */
export const CEP_EXTENSION_CHANNEL = "cep:extension";

export type CepExtensionUpdatePayload = {
  type: "extension.update";
  version: string;
  zxp_url: string;
  changelog?: string;
  channel: "stable" | "beta";
  published_at: string;
  /** Which brand ZXP was published (`spunkram` | `gal`). Older notifies omit this. */
  product?: "spunkram" | "gal" | "odin" | "motionflow";
  ts: number;
};

/**
 * Fan-out pack lifecycle to CEP WebSocket subscribers via Redis.
 * Custom server.mjs subscribes and broadcasts to connected panels.
 */
export async function publishCepPackEvent(
  event: CepPackEventPayload,
): Promise<void> {
  try {
    const redis = getRedis();
    await redis.connect().catch(() => {});
    const channel = cepEventsChannel(event.author_id);
    await redis.publish(channel, JSON.stringify(event));
  } catch (err) {
    console.warn("[cep-events] publish failed", err);
  }
}

/** Notify open CEP panels that a new ZXP is on the CDN. Returns false if Redis is down. */
export async function publishCepExtensionUpdate(
  event: Omit<CepExtensionUpdatePayload, "type" | "ts"> & { ts?: number },
): Promise<boolean> {
  try {
    const redis = getRedis();
    await redis.connect().catch(() => {});
    const payload: CepExtensionUpdatePayload = {
      type: "extension.update",
      version: event.version,
      zxp_url: event.zxp_url,
      changelog: event.changelog || "",
      channel: event.channel,
      published_at: event.published_at,
      product: event.product,
      ts: event.ts ?? Date.now(),
    };
    await redis.publish(CEP_EXTENSION_CHANNEL, JSON.stringify(payload));
    return true;
  } catch (err) {
    console.warn("[cep-events] extension publish failed", err);
    return false;
  }
}

/** Invalidate old sockets after a device change has been committed. */
export const CEP_DEVICE_CHANNEL = "cep:device";

export type CepDeviceRevokedPayload = {
  type: "device.revoked";
  user_id: number;
  device_id: number;
  ts: number;
};

type CepDeviceRotatedPayload = {
  type: "device.rotated";
  device_id: number;
  ts: number;
};

async function publishDeviceChange(
  event: CepDeviceRevokedPayload | CepDeviceRotatedPayload,
): Promise<void> {
  try {
    const redis = getRedis();
    await redis.connect().catch(() => {});
    await redis.publish(CEP_DEVICE_CHANNEL, JSON.stringify(event));
  } catch {
    console.warn("[cep-events] publish failed", event.type, event.device_id);
  }
}

export function publishCepDeviceRevoked(opts: {
  userId: number;
  deviceId: number;
}): Promise<void> {
  return publishDeviceChange({
    type: "device.revoked",
    user_id: opts.userId,
    device_id: opts.deviceId,
    ts: Date.now(),
  });
}

export function publishCepDeviceRotated(opts: { deviceId: number }): Promise<void> {
  return publishDeviceChange({
    type: "device.rotated",
    device_id: opts.deviceId,
    ts: Date.now(),
  });
}

export function packSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "pack";
}
