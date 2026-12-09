import { execFileSync } from 'node:child_process';
import { createDecipheriv, pbkdf2Sync } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  chromeProfileCandidates,
  isChromeProfile,
  isMac,
} from './platform.js';

const SAME_SITE: Record<number, 'None' | 'Lax' | 'Strict'> = {
  0: 'None',
  1: 'Lax',
  2: 'Strict',
};

/** Keyring entry name used by Chrome/Chromium on Linux. */
function keyringApplication(profile: string): string {
  if (/chromium/i.test(profile)) return 'chromium';
  if (/brave/i.test(profile)) return 'brave';
  if (/edge/i.test(profile)) return 'microsoft-edge';
  return 'chrome';
}

/**
 * The password Chrome used for its cookie key. macOS keeps it in the Keychain;
 * Linux keeps it in the login keyring (libsecret/KWallet), falling back to
 * Chrome's hardcoded "peanuts" password when no keyring is available.
 */
function safeStoragePassword(profile: string): string {
  if (process.env.YTM_COOKIE_PASSWORD) return process.env.YTM_COOKIE_PASSWORD;

  if (isMac) {
    return execFileSync('security', [
      'find-generic-password',
      '-w',
      '-s',
      'Chrome Safe Storage',
      '-a',
      'Chrome',
    ])
      .toString()
      .trim();
  }

  const app = keyringApplication(profile);
  const schema = `${app}_libsecret_os_crypt_password_v2`;
  const lookups = [
    ['lookup', 'application', app],
    ['lookup', 'xdg:schema', schema],
  ];
  for (const args of lookups) {
    try {
      const out = execFileSync('secret-tool', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (out) return out;
    } catch {
      /* tool missing or no matching entry: try the next lookup */
    }
  }

  try {
    const label = app === 'chromium' ? 'Chromium Safe Storage' : 'Chrome Safe Storage';
    const out = execFileSync('kwallet-query', ['-r', label, 'kdewallet'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) return out;
  } catch {
    /* KWallet is not installed or has no entry */
  }

  return 'peanuts';
}

function cookieKey(profile: string): Buffer {
  // Chrome uses 1003 PBKDF2 rounds on macOS and a single round on Linux.
  return pbkdf2Sync(safeStoragePassword(profile), 'saltysalt', isMac ? 1003 : 1, 16, 'sha1');
}

function decryptValue(encrypted: Buffer, key: Buffer): string {
  if (encrypted.length === 0) return '';
  const prefix = encrypted.subarray(0, 3).toString('latin1');
  if (prefix !== 'v10' && prefix !== 'v11') {
    return encrypted.toString('utf8');
  }
  const iv = Buffer.alloc(16, 0x20);
  const decipher = createDecipheriv('aes-128-cbc', key, iv);
  let plain = Buffer.concat([
    decipher.update(encrypted.subarray(3)),
    decipher.final(),
  ]);
  // Newer Chrome builds prefix the plaintext with a 32-byte domain hash.
  if (plain.length > 32 && !/^[\x09\x0a\x0d\x20-\x7e]*$/.test(plain.toString('latin1'))) {
    plain = plain.subarray(32);
  }
  return plain.toString('utf8');
}

export interface ChromeCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  /** Expiry in Unix seconds; undefined means a session cookie. */
  expires?: number;
  sameSite?: 'None' | 'Lax' | 'Strict';
}

export function chromeProfileDir(): string {
  if (process.env.YTM_CHROME_PROFILE) return process.env.YTM_CHROME_PROFILE;
  const candidates = chromeProfileCandidates();
  return candidates.find(isChromeProfile) ?? candidates[0];
}

/**
 * The `--user-data-dir` that owns a Chrome profile directory. ytm works with
 * `.../Chrome/Default`, while Chrome itself is launched with `.../Chrome`.
 */
export function chromeUserDataDir(profile = chromeProfileDir()): string {
  return /(?:^|\/)(?:Default|Profile \d+|Guest Profile|System Profile)$/.test(profile)
    ? dirname(profile)
    : profile;
}

function cookieDatabase(profile: string): string {
  for (const path of [join(profile, 'Network', 'Cookies'), join(profile, 'Cookies')]) {
    if (existsSync(path)) return path;
  }
  return join(profile, 'Cookies');
}

export function readChromeCookies(hostLike = '%youtube.com'): ChromeCookie[] {
  const profile = chromeProfileDir();
  const dbPath = cookieDatabase(profile);
  if (!existsSync(dbPath)) {
    throw new Error(`Chrome cookie database not found at ${dbPath}`);
  }
  const tmp = mkdtempSync(join(tmpdir(), 'ytm-cookies-'));
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      const src = dbPath + suffix;
      if (existsSync(src)) copyFileSync(src, join(tmp, 'Cookies' + suffix));
    }
    const db = new DatabaseSync(join(tmp, 'Cookies'));
    const rows = db
      .prepare(
        'SELECT host_key, name, path, is_secure, is_httponly, samesite, ' +
          'CAST(expires_utc / 1000000 - 11644473600 AS INTEGER) AS expires_s, ' +
          'encrypted_value FROM cookies WHERE host_key LIKE ?',
      )
      .all(hostLike) as Array<{
      host_key: string;
      name: string;
      path: string;
      is_secure: number;
      is_httponly: number;
      samesite: number;
      expires_s: number;
      encrypted_value: Uint8Array;
    }>;
    const key = cookieKey(profile);
    const out: ChromeCookie[] = [];
    for (const row of rows) {
      const value = decryptValue(Buffer.from(row.encrypted_value), key);
      if (!value) continue;
      out.push({
        name: row.name,
        value,
        domain: row.host_key,
        path: row.path || '/',
        secure: Boolean(row.is_secure),
        httpOnly: Boolean(row.is_httponly),
        expires: row.expires_s > 0 ? row.expires_s : undefined,
        sameSite: SAME_SITE[row.samesite],
      });
    }
    db.close();
    return out;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function cookieHeader(cookies = readChromeCookies()): string {
  const byName = new Map<string, string>();
  for (const c of cookies) byName.set(c.name, c.value);
  return [...byName.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

if (process.argv[1]?.endsWith('chrome-cookies.ts')) {
  const cookies = readChromeCookies();
  console.log('cookies', cookies.length);
  console.log(
    'has SAPISID',
    cookies.some((c) => c.name === '__Secure-3PAPISID' || c.name === 'SAPISID'),
  );
  const s = cookies.find((c) => c.name === 'SAPISID');
  console.log('SAPISID sample', s ? s.value.slice(0, 12) + '…' : 'missing');
}
