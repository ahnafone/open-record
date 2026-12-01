import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PUBLIC_SERVER_URL } from '@open-record/models';
import { session, type Session } from 'electron';
import type { DesktopConfig } from './config';
import { SERVER_ORIGIN, SERVER_PORT, SERVER_HOST } from './server';

/**
 * Hosts the Angular app calls directly from the renderer for optional
 * iTunes/Deezer artist enrichment. Everything else the UI needs (search,
 * streams, metadata proxying, app-config) is same-origin through Fastify.
 * Keeping these explicit is stricter than `connect-src https:`.
 */
const METADATA_ORIGINS = ['https://itunes.apple.com', 'https://api.deezer.com'];

/**
 * Turnstile (the request-access bot check): its api.js loads as a
 * script and its widget renders in an iframe. The widget talks to its frame by
 * postMessage, so it needs no connect-src.
 */
const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';

/**
 * GitHub releases API, read by the renderer's UpdateStore for the in-app update
 * check (GET only, public endpoint, no credentials). The download itself is
 * done by the main process and never goes through this origin's connect-src.
 */
export const GITHUB_API_ORIGIN = 'https://api.github.com';

/** Computes a CSP builder once per launch (inline script hashes are static). */
export function createCspBuilder(
  getConfig: () => DesktopConfig,
  getLanUrl: () => string | null,
  webDir: string,
  getRemoteSupabaseOrigin: () => string | null = () => null,
): () => string {
  const hashes = inlineScriptHashes(webDir);
  return () =>
    buildContentSecurityPolicy(getConfig(), getLanUrl(), hashes, getRemoteSupabaseOrigin());
}

/** Strict CSP for the Angular build, with only the hosts the app actually uses. */
export function buildContentSecurityPolicy(
  config: DesktopConfig,
  lanUrl: string | null,
  scriptHashes: readonly string[] = [],
  remoteSupabaseOrigin: string | null = null,
): string {
  const connect = new Set<string>([
    "'self'",
    `http://${SERVER_HOST}:${SERVER_PORT}`,
    `ws://${SERVER_HOST}:${SERVER_PORT}`,
    `http://localhost:${SERVER_PORT}`,
    `ws://localhost:${SERVER_PORT}`,
    ...METADATA_ORIGINS,
    GITHUB_API_ORIGIN,
  ]);

  if (config.lanEnabled && lanUrl) {
    connect.add(lanUrl);
    connect.add(`ws://${new URL(lanUrl).host}`);
  }

  // The public server ("Use the public Open Record server") is a cross-origin
  // API from the fixed loopback renderer, so it must be explicit here. Its
  // Supabase project is read at boot (retried on later loads); sign-in goes
  // straight to that origin.
  addOrigin(connect, publicServerOrigin());
  addOrigin(connect, remoteSupabaseOrigin);

  const supabase = supabaseOrigin(config);
  if (supabase) addOrigin(connect, supabase);

  const script = ["'self'", TURNSTILE_ORIGIN, ...scriptHashes.map((hash) => `'sha256-${hash}'`)];
  const directives = [
    "default-src 'self'",
    `script-src ${script.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data: https:",
    "font-src 'self' data:",
    "media-src 'self' blob: https:",
    `connect-src ${[...connect].join(' ')}`,
    "worker-src 'self' blob:",
    `frame-src ${TURNSTILE_ORIGIN}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "manifest-src 'self'",
  ];
  return directives.join('; ');
}

/** Applies the (possibly changing) CSP to every response in the default session. */
export function installContentSecurityPolicy(csp: () => string): void {
  const { defaultSession } = session;
  defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers: Record<string, string[]> = { ...(details.responseHeaders ?? {}) };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-security-policy') delete headers[key];
    }
    headers['Content-Security-Policy'] = [csp()];
    callback({ responseHeaders: headers });
  });
}

/** Deny every permission request; the QR is displayed, never scanned. */
export function lockPermissions(target: Session): void {
  target.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  target.setPermissionCheckHandler(() => false);
}

/** True only for the exact fixed loopback origin. */
export function isLocalOrigin(url: string): boolean {
  try {
    return new URL(url).origin === SERVER_ORIGIN;
  } catch {
    return false;
  }
}

/** External navigation is allowed only through shell.openExternal and only https. */
export function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Hash every inline `<script>` in the built index.html so Angular's Beasties
 * media shuffle (and any future bootstrap snippet) can run without enabling
 * `'unsafe-inline'` for scripts.
 */
function inlineScriptHashes(webDir: string): string[] {
  let html: string;
  try {
    html = readFileSync(join(webDir, 'index.html'), 'utf8');
  } catch {
    return [];
  }

  const hashes: string[] = [];
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const attributes = match[1] ?? '';
    if (/\bsrc\s*=/i.test(attributes)) continue;
    const body = match[2] ?? '';
    if (!body) continue;
    hashes.push(createHash('sha256').update(body, 'utf8').digest('base64'));
  }
  return hashes;
}

function supabaseOrigin(config: DesktopConfig): string | null {
  if (!config.supabaseUrl) return null;
  try {
    return new URL(config.supabaseUrl).origin;
  } catch {
    return null;
  }
}

/**
 * Adds an origin and its websocket counterpart. Supabase Realtime is not used
 * today, but a future feature should not require loosening the whole CSP.
 */
function addOrigin(connect: Set<string>, origin: string | null): void {
  if (!origin) return;
  connect.add(origin);
  if (origin.startsWith('https://')) connect.add(`wss://${origin.slice('https://'.length)}`);
  else if (origin.startsWith('http://')) connect.add(`ws://${origin.slice('http://'.length)}`);
}

/**
 * A Supabase project origin the renderer may talk to, from config this app does
 * not control (the public server's `/app-config`). Only http(s) origins are
 * accepted; plain http only for loopback in development, so a hostile or broken
 * response cannot widen the CSP to `javascript:`, `data:` or another protocol.
 */
export function parseSupabaseOrigin(value: unknown, allowLoopbackHttp = false): string | null {
  if (typeof value !== 'string' || !value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  const loopback =
    url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  const loopbackHttp = allowLoopbackHttp && url.protocol === 'http:' && loopback;
  if (url.protocol !== 'https:' && !loopbackHttp) return null;
  try {
    const origin = url.origin;
    return origin && origin !== 'null' ? origin : null;
  } catch {
    return null;
  }
}

/** The public server's origin, or null when this build has none. */
function publicServerOrigin(): string | null {
  if (!PUBLIC_SERVER_URL) return null;
  try {
    return new URL(PUBLIC_SERVER_URL).origin;
  } catch {
    return null;
  }
}
