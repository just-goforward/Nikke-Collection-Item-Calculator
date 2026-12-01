export { tokensMatch } from "../../shared/constantTimeAuth.ts";

// A format check is not an entropy check. Provision 32 random bytes as unpadded base64url.
export function validProbeSecret(value: string | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43,}$/.test(value);
}
