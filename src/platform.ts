/**
 * Platform-specific locations and Chrome discovery.
 *
 * macOS keeps ytm's files under ~/Library/Application Support and Chrome under
 * /Applications. Linux follows the XDG base-directory spec and can have Chrome
 * or Chromium installed under several names and profile locations, so resolve
 * both here instead of scattering `process.platform` checks through the code.
 */
import { accessSync, constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const isMac = process.platform === 'darwin';

/** Persistent ytm state (player profile, sync state, calibration). */
export function stateDir(): string {
  if (isMac) return join(homedir(), 'Library', 'Application Support', 'ytm');
  return join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'ytm');
}

/** Throwaway caches (names, credits, song info); may be deleted safely. */
export function cacheDir(): string {
  if (isMac) return join(homedir(), 'Library', 'Application Support', 'ytm');
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ytm');
}

function which(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (!dir) continue;
    const full = join(dir, name);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      /* not executable here */
    }
  }
  return null;
}

const LINUX_CHROME_NAMES = [
  'google-chrome-stable',
  'google-chrome',
  'chromium',
  'chromium-browser',
  'brave-browser',
  'microsoft-edge',
  'vivaldi-stable',
];

const LINUX_CHROME_PATHS = [
  '/opt/google/chrome/chrome',
  '/usr/lib/chromium/chromium',
  '/usr/lib/chromium-browser/chromium-browser',
];

/** The Chrome/Chromium executable to drive. */
export function chromeBinary(): string {
  if (process.env.YTM_CHROME) return process.env.YTM_CHROME;
  if (isMac) return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  for (const name of LINUX_CHROME_NAMES) {
    const found = which(name);
    if (found) return found;
  }
  for (const path of LINUX_CHROME_PATHS) {
    if (existsSync(path)) return path;
  }
  return 'google-chrome';
}

/**
 * Extra arguments passed before Chrome's own flags. Useful for wrappers such as
 * `YTM_CHROME=/usr/bin/flatpak YTM_CHROME_ARGS="run com.google.Chrome"` or for
 * containers that need `--no-sandbox`.
 */
export function chromeArgs(): string[] {
  return (process.env.YTM_CHROME_ARGS ?? '').split(/\s+/).filter(Boolean);
}

/** True when a directory looks like a Chrome profile directory. */
export function isChromeProfile(profile: string): boolean {
  return [
    join(profile, 'Local State'),
    join(dirname(profile), 'Local State'),
    join(profile, 'Cookies'),
    join(profile, 'Network', 'Cookies'),
  ].some((path) => existsSync(path));
}

/** Candidate Chrome profile directories, most likely first. */
export function chromeProfileCandidates(): string[] {
  if (isMac) {
    return [join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'Default')];
  }
  const config = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  return [
    ...new Set([
      join(config, 'google-chrome', 'Default'),
      join(config, 'google-chrome-beta', 'Default'),
      join(config, 'google-chrome-unstable', 'Default'),
      join(config, 'chromium', 'Default'),
      join(config, 'BraveSoftware', 'Brave-Browser', 'Default'),
      join(config, 'microsoft-edge', 'Default'),
      join(homedir(), '.var/app/com.google.Chrome/config/google-chrome/Default'),
      join(homedir(), '.var/app/org.chromium.Chromium/config/chromium/Default'),
      join(homedir(), 'snap/chromium/common/chromium/Default'),
    ]),
  ];
}

/** The user-data-dir that owns the default Chrome profile. */
export function defaultChromeUserDataDir(): string {
  const candidates = chromeProfileCandidates();
  const profile = candidates.find(isChromeProfile) ?? candidates[0];
  return dirname(profile);
}
