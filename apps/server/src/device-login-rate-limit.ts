import { createHash } from "node:crypto";
import { RateLimiterMemory } from "rate-limiter-flexible";
import { scaledPoints } from "./rate-limit.js";

const wrongCodes = new RateLimiterMemory({
  keyPrefix: "device:wrong",
  points: scaledPoints(10),
  duration: 600,
});
/** Successful lookups do not spend guessing budget. Codes are never retained as limiter keys. */
export async function limitDeviceLogin(
  ip: string,
  userId: string,
  userCode: string,
  failed: boolean,
): Promise<boolean> {
  const keys = [
    `ip:${ip}`,
    `user:${userId}`,
    `code:${createHash("sha256").update(userCode).digest("hex")}`,
  ];
  try {
    if (failed) await Promise.all(keys.map((key) => wrongCodes.consume(key)));
    else {
      const states = await Promise.all(keys.map((key) => wrongCodes.get(key)));
      if (states.some((state) => state && state.remainingPoints <= 0)) return false;
    }
    return true;
  } catch {
    return false;
  }
}
