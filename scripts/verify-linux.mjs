#!/usr/bin/env node
/**
 * Linux smoke test for the two things that are platform-specific:
 *
 *   1. Chrome cookie decryption (peanuts fallback and a libsecret keyring).
 *   2. Launching the headless Chromium player through the DevTools protocol.
 *
 * It uses synthetic Chrome profiles, so it needs no signed-in account. Run it
 * on Linux; on other platforms it exits successfully without doing anything.
 */
import { createCipheriv, pbkdf2Sync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

if (process.platform !== 'linux') {
  console.log('skip: this check only runs on Linux');
  process.exit(0);
}

const temp = [];
const cleanup = () => {
  for (const path of temp.splice(0)) rmSync(path, { recursive: true, force: true });
};
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};

function encrypt(plain, password) {
  const key = pbkdf2Sync(password, 'saltysalt', 1, 16, 'sha1');
  const iv = Buffer.alloc(16, 0x20);
  const cipher = createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([Buffer.from('v10'), cipher.update(plain), cipher.final()]);
}

/** A Chrome profile with a modern Network/Cookies database. */
function makeProfile(values, password) {
  const profile = mkdtempSync(join(tmpdir(), 'ytm-verify-profile-'));
  temp.push(profile);
  const defaultDir = join(profile, 'Default');
  mkdirSync(join(defaultDir, 'Network'), { recursive: true });
  const db = new DatabaseSync(join(defaultDir, 'Network', 'Cookies'));
  db.exec(`CREATE TABLE cookies (
    host_key TEXT, name TEXT, path TEXT, is_secure INTEGER, is_httponly INTEGER,
    samesite INTEGER, expires_utc INTEGER, encrypted_value BLOB
  )`);
  for (const [name, value] of Object.entries(values)) {
    db.prepare('INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?)').run(
      '.youtube.com', name, '/', 1, 1, 1, 0, encrypt(value, password),
    );
  }
  db.close();
  return defaultDir;
}

try {
  const { readChromeCookies } = await import(join(root, 'dist', 'chrome-cookies.js'));

  const originalPath = process.env.PATH ?? '';
  const emptyPath = mkdtempSync(join(tmpdir(), 'ytm-verify-path-'));
  temp.push(emptyPath);

  // No keyring: Chrome's hardcoded "peanuts" password, one PBKDF2 round.
  process.env.PATH = emptyPath;
  delete process.env.YTM_COOKIE_PASSWORD;
  process.env.YTM_CHROME_PROFILE = makeProfile(
    { SAPISID: 'peanuts-secret' },
    'peanuts',
  );
  const fallback = readChromeCookies();
  check(
    fallback.some((c) => c.name === 'SAPISID' && c.value === 'peanuts-secret'),
    'peanuts fallback did not decrypt the cookie',
  );
  console.log('cookie fallback: ok');

  // Keyring: secret-tool returns the password Chrome encrypted with.
  const bin = mkdtempSync(join(tmpdir(), 'ytm-verify-bin-'));
  temp.push(bin);
  writeFileSync(join(bin, 'secret-tool'), '#!/bin/sh\nprintf keyring-secret\n', {
    mode: 0o755,
  });
  process.env.PATH = `${bin}:${originalPath}`;
  process.env.YTM_CHROME_PROFILE = makeProfile(
    { SAPISID: 'keyring-secret' },
    'keyring-secret',
  );
  const keyring = readChromeCookies();
  check(
    keyring.some((c) => c.name === 'SAPISID' && c.value === 'keyring-secret'),
    'libsecret path did not decrypt the cookie',
  );
  console.log('cookie keyring: ok');

  process.env.PATH = originalPath;

  // Launch Chromium through the same path the CLI uses. The fake cookies are
  // enough to get past injection; the sign-in check is expected to fail.
  const { chromeBinary } = await import(join(root, 'dist', 'platform.js'));
  process.env.YTM_CHROME ??= chromeBinary();
  process.env.YTM_CHROME_ARGS ??=
    '--disable-dev-shm-usage' + (process.getuid?.() === 0 ? ' --no-sandbox' : '');
  process.env.YTM_HEADLESS_PORT ??= '9555';
  const headlessProfile = mkdtempSync(join(tmpdir(), 'ytm-verify-headless-'));
  temp.push(headlessProfile);
  process.env.YTM_HEADLESS_PROFILE = headlessProfile;
  process.env.YTM_COOKIE_PASSWORD = 'peanuts';
  process.env.YTM_CHROME_PROFILE = makeProfile(
    { SAPISID: 'fake', SID: 'fake', HSID: 'fake', SSID: 'fake', APISID: 'fake' },
    'peanuts',
  );

  const cdp = await import(join(root, 'dist', 'cdp.js'));
  try {
    await cdp.startHeadless();
  } catch (error) {
    // A synthetic profile is not signed in; that is not a launch failure.
    const message = error instanceof Error ? error.message : String(error);
    console.log(`player reported: ${message.split('\n')[0]}`);
  }

  const status = await cdp.headlessStatus();
  check(status.running, 'headless Chrome did not start');
  check(status.browser, 'headless Chrome did not report a browser version');
  console.log(`chrome launch: ok (${status.browser}, port ${status.port})`);

  check(await cdp.stopHeadless(), 'headless Chrome did not stop');
  console.log('chrome stop: ok');
} finally {
  cleanup();
}
