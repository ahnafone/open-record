import { PUBLIC_SERVER_URL } from '@open-record/models';
import { describe, expect, it, vi } from 'vitest';
import type { DesktopConfig } from './config';
import {
  buildContentSecurityPolicy,
  createCspBuilder,
  GITHUB_API_ORIGIN,
  parseSupabaseOrigin,
} from './security';

vi.mock('electron', () => ({ session: {} }));

/** The source list of one CSP directive (for example `connect-src`); empty when absent. */
function directiveSources(csp: string, name: string): string[] {
  const directive = csp.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name} `));
  return directive ? directive.slice(name.length + 1).split(' ') : [];
}

describe('buildContentSecurityPolicy', () => {
  const config = { lanEnabled: false } as DesktopConfig;

  it('allows the renderer to read GitHub releases for the in-app update check', () => {
    const csp = buildContentSecurityPolicy(config, null);
    expect(GITHUB_API_ORIGIN).toBe('https://api.github.com');
    expect(directiveSources(csp, 'connect-src')).toContain('https://api.github.com');
  });

  it('allows the public server, so the renderer can read its app-config', () => {
    const csp = buildContentSecurityPolicy(config, null);
    const publicOrigin = new URL(PUBLIC_SERVER_URL).origin;
    expect(directiveSources(csp, 'connect-src')).toContain(publicOrigin);
    expect(directiveSources(csp, 'connect-src')).toContain(
      `wss://${publicOrigin.slice('https://'.length)}`,
    );
  });

  it("allows the public server's Supabase project, read at boot, for sign-in", () => {
    const supabase = 'https://example.supabase.co';
    const csp = buildContentSecurityPolicy(config, null, [], supabase);
    expect(directiveSources(csp, 'connect-src')).toContain(supabase);
    expect(directiveSources(csp, 'connect-src')).toContain('wss://example.supabase.co');
  });

  it('leaves the Supabase origin out when the public config was not read', () => {
    const csp = buildContentSecurityPolicy(config, null, [], null);
    expect(directiveSources(csp, 'connect-src')).not.toContain('https://example.supabase.co');
  });

  it('reads the remote Supabase origin through the builder getter', () => {
    const csp = createCspBuilder(
      () => config,
      () => null,
      '',
      () => 'https://built.supabase.co',
    )();
    expect(directiveSources(csp, 'connect-src')).toContain('https://built.supabase.co');
  });
});

describe('parseSupabaseOrigin', () => {
  it('accepts an https project URL and returns its origin', () => {
    expect(parseSupabaseOrigin('https://abc.supabase.co/auth/v1')).toBe('https://abc.supabase.co');
  });

  it('accepts http only for loopback projects, and only when development allows it', () => {
    expect(parseSupabaseOrigin('http://127.0.0.1:54321', true)).toBe('http://127.0.0.1:54321');
    expect(parseSupabaseOrigin('http://localhost:54321', true)).toBe('http://localhost:54321');
    expect(parseSupabaseOrigin('http://[::1]:54321', true)).toBe('http://[::1]:54321');
    expect(parseSupabaseOrigin('http://example.com', true)).toBeNull();
    // Packaged builds talk to the public server over https only.
    expect(parseSupabaseOrigin('http://127.0.0.1:54321')).toBeNull();
  });

  it('rejects values that would widen the CSP to another scheme', () => {
    expect(parseSupabaseOrigin('javascript:alert(1)')).toBeNull();
    expect(parseSupabaseOrigin('data:text/html,<script>')).toBeNull();
    expect(parseSupabaseOrigin('file:///etc/passwd')).toBeNull();
  });

  it('rejects malformed values, credentials and non-strings', () => {
    expect(parseSupabaseOrigin('not a url')).toBeNull();
    expect(parseSupabaseOrigin('https://user:pass@abc.supabase.co')).toBeNull();
    expect(parseSupabaseOrigin('')).toBeNull();
    expect(parseSupabaseOrigin(null)).toBeNull();
    expect(parseSupabaseOrigin(42)).toBeNull();
  });
});
