import { execFileSync } from 'node:child_process';
import { createDecipheriv, pbkdf2Sync } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_PROFILE = join(
  homedir(),
  'Library/Application Support/Google/Chrome/Default',
);

function safeStoragePassword(): string {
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

function cookieKey(): Buffer {
  return pbkdf2Sync(safeStoragePassword(), 'saltysalt', 1003, 16, 'sha1');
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
}

export function readChromeCookies(hostLike = '%youtube.com'): ChromeCookie[] {
  const profile = process.env.YTM_CHROME_PROFILE ?? DEFAULT_PROFILE;
  const dbPath = join(profile, 'Cookies');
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
        'SELECT host_key, name, encrypted_value FROM cookies WHERE host_key LIKE ?',
      )
      .all(hostLike) as Array<{
      host_key: string;
      name: string;
      encrypted_value: Uint8Array;
    }>;
    const key = cookieKey();
    const out: ChromeCookie[] = [];
    for (const row of rows) {
      const value = decryptValue(Buffer.from(row.encrypted_value), key);
      if (value) out.push({ name: row.name, value, domain: row.host_key });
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
