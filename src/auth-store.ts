import { homedir } from "node:os";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type StoredAuth = {
  ownerToken: string;
  refreshToken?: string;
  expiresAt?: string;
  marketplaceBaseUrl: string;
};

const AUTH_FILE = join(homedir(), ".openclaw", "marketplace-channel", "auth.json");

export async function readStoredAuth(): Promise<StoredAuth | undefined> {
  try {
    const raw = await readFile(AUTH_FILE, "utf8");
    const parsed = JSON.parse(raw) as StoredAuth;
    if (!parsed?.ownerToken || !parsed.marketplaceBaseUrl) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export async function writeStoredAuth(auth: StoredAuth): Promise<void> {
  await mkdir(join(homedir(), ".openclaw", "marketplace-channel"), { recursive: true });
  await writeFile(AUTH_FILE, JSON.stringify(auth, null, 2), "utf8");
}

export async function clearStoredAuth(): Promise<void> {
  await rm(AUTH_FILE, { force: true });
}
