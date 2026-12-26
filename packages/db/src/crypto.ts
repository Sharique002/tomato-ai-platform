export const API_KEY_PREFIX = "tmt_";
export const API_KEY_FORMAT_REGEX = /^tmt_[A-Za-z0-9_-]{32,128}$/;
export const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

const textEncoder = new TextEncoder();

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Generates a 256-bit cryptographically secure API key using Web Crypto.
 * Works identically in Cloudflare Workers and Node.js 22.
 */
export function generateApiKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `${API_KEY_PREFIX}${bytesToBase64Url(bytes)}`;
}

export function extractApiKeyPrefix(apiKey: string): string {
  return apiKey.slice(0, 12);
}

export function isValidApiKeyFormat(apiKey: string): boolean {
  return API_KEY_FORMAT_REGEX.test(apiKey);
}

export async function hashApiKey(apiKey: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(apiKey)
  );
  return bytesToHex(new Uint8Array(digest));
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export type BearerTokenResult =
  | { status: "ok"; token: string }
  | { status: "missing" }
  | { status: "malformed" };

export function extractBearerToken(
  authorizationHeader: string | undefined
): BearerTokenResult {
  if (authorizationHeader === undefined || authorizationHeader.length === 0) {
    return { status: "missing" };
  }
  const trimmed = authorizationHeader.trim();
  if (trimmed.length === 0) {
    return { status: "missing" };
  }
  const match = /^Bearer (\S+)$/i.exec(trimmed);
  if (!match || !match[1]) {
    return { status: "malformed" };
  }
  return { status: "ok", token: match[1] };
}
