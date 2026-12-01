import { sha256 } from "./cryptoHash.ts";

type TimingSafeSubtle = SubtleCrypto & {
  timingSafeEqual?: (left: ArrayBuffer, right: ArrayBuffer) => boolean;
};

export async function tokensMatch(provided: string, expected: string): Promise<boolean> {
  if (!provided || !expected) return false;
  const [left, right] = await Promise.all([sha256(provided), sha256(expected)]);
  const subtle: TimingSafeSubtle = crypto.subtle;
  if (subtle.timingSafeEqual) return subtle.timingSafeEqual(left, right);
  const a = new Uint8Array(left), b = new Uint8Array(right);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= a[index]! ^ b[index]!;
  }
  return difference === 0;
}

export function timingSafeBearer(request: Request, expected: string): Promise<boolean> {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("Authorization") ?? "");
  return tokensMatch(match?.[1]?.trim() ?? "", expected);
}
