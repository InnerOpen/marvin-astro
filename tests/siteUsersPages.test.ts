import { describe, expect, it, vi } from 'vitest';
import { pagesFunctions } from '../src/siteUsersPages.js';

const env = { MARVIN_API_URL: 'https://api.example.com', MARVIN_WORKSPACE_SLUG: 's', MARVIN_APP_CLIENT_TOKEN: 't', MARVIN_HOSTED_SIGN_IN_URL: 'https://m.example.com/site/s/sign-in', SITE_URL: 'https://x.example.com' };

describe('pages functions', () => {
  it('say plainly that sign-in is not set up, and log why, instead of failing with a stack', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await pagesFunctions().me({ request: new Request('https://x.example.com/api/me'), env: {} });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ detail: 'Sign-in is not available on this site right now.' });
    expect(String(log.mock.calls[0]?.[1])).toContain('MARVIN_API_URL is not set');
    log.mockRestore();
  });

  it('hand each request to the matching handler with the site configuration from the environment', async () => {
    const res = await pagesFunctions({ afterSignIn: '/studio/' }).signIn({ request: new Request('https://x.example.com/auth/sign-in?return=/a/'), env });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('https://m.example.com/site/s/sign-in');
    expect(await pagesFunctions().me({ request: new Request('https://x.example.com/api/me'), env }).then((r) => r.json())).toEqual({ signedIn: false });
  });
});
