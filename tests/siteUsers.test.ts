import { describe, expect, it } from 'vitest';
import { createSiteUsers, isLocalPath, siteUsersConfigFromEnv, type SiteUsersConfig } from '../src/siteUsers.js';

const NOW = Date.parse('2026-12-22T12:00:00Z');

interface Call {
  url: string;
  init: RequestInit & { duplex?: string };
}

function setup(answer: (call: Call) => Response | Promise<Response> = () => new Response('{}', { status: 200 }), extra: Partial<SiteUsersConfig> = {}) {
  const calls: Call[] = [];
  const config: SiteUsersConfig = {
    apiUrl: 'https://api.example.com/',
    workspaceSlug: 'my-space',
    clientToken: 'marvin_sk_SECRET',
    hostedSignInUrl: 'https://marvin.example.com/site/my-space/sign-in',
    siteUrl: 'https://studio.example.com',
    fetch: (async (url: string, init: RequestInit) => {
      const call = { url, init } as Call;
      calls.push(call);
      return answer(call);
    }) as unknown as typeof fetch,
    randomState: () => 'STATE123',
    now: () => NOW,
    ...extra,
  };
  return { site: createSiteUsers(config), calls };
}

const req = (path: string, init: RequestInit & { cookie?: string; headers?: Record<string, string> } = {}) =>
  new Request(`https://studio.example.com${path}`, { ...init, headers: { ...(init.cookie ? { cookie: init.cookie } : {}), ...init.headers } });

const cookiesOf = (res: Response) => res.headers.getSetCookie();

describe('sign in', () => {
  it('without the hosted page address the hand-over says so plainly, and the site own form still works', async () => {
    const { site, calls } = setup(() => new Response(JSON.stringify({ sessionToken: 'marvin_ap_X', expiresAt: '2030-01-01T00:00:00Z', me: { email: 'a@b.test' } }), { status: 200 }), { hostedSignInUrl: undefined });
    const handOver = await site.signIn(req('/auth/sign-in'));
    expect(handOver.status).toBe(503);
    expect(calls).toHaveLength(0);
    const own = await site.passwordSignIn(req('/auth/password', { method: 'POST', headers: { origin: 'https://studio.example.com', 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.test', password: 'pw' }) }));
    expect(own.status).toBe(200);
  });

  it('sends the visitor to Marvin with where to come back to and a state, kept in a cookie only the server reads', async () => {
    const { site } = setup();
    const res = await site.signIn(req('/auth/sign-in'));
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get('location') ?? '');
    expect(`${to.origin}${to.pathname}`).toBe('https://marvin.example.com/site/my-space/sign-in');
    expect(to.searchParams.get('redirect')).toBe('https://studio.example.com/auth/callback');
    expect(to.searchParams.get('state')).toBe('STATE123');
    const [state] = cookiesOf(res);
    expect(state).toMatch(/^marvin_site_state=STATE123\.%2F;/);
    expect(state).toMatch(/HttpOnly/);
    expect(state).toMatch(/SameSite=Lax/);
    expect(state).toMatch(/Secure/);
    expect(state).toMatch(/Max-Age=600/);
  });

  it('remembers a page of this site to return to, and ignores anything else', async () => {
    const { site } = setup();
    const ok = cookiesOf(await site.signIn(req('/auth/sign-in?return=/studio/projects/')))[0];
    expect(decodeURIComponent(ok?.split(';')[0]?.split('.')[1] ?? '')).toBe('/studio/projects/');
    for (const bad of ['https://evil.test/', '//evil.test', '/\\evil', 'javascript:1']) {
      const c = cookiesOf(await site.signIn(req(`/auth/sign-in?return=${encodeURIComponent(bad)}`)))[0];
      expect(decodeURIComponent(c?.split(';')[0]?.split('.')[1] ?? '')).toBe('/');
    }
  });
});

describe('the site own sign-in form', () => {
  const form = (body: unknown, headers: Record<string, string> = { origin: 'https://studio.example.com' }) =>
    req('/auth/password', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
  const ok = () =>
    new Response(JSON.stringify({ sessionToken: 'marvin_ap_TOKEN', expiresAt: '2026-12-29T12:00:00Z', me: { kind: 'user', email: 'a@t.test', role: 'OWNER' } }), { status: 200 });

  it('signs a person in with the API client, keeps the session in a cookie and hands back who they are, never the token', async () => {
    const { site, calls } = setup(ok);
    const res = await site.passwordSignIn(form({ email: ' a@t.test ', password: 'pw' }, { origin: 'https://studio.example.com', 'cf-connecting-ip': '203.0.113.9' }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ signedIn: true, person: { kind: 'user', email: 'a@t.test', role: 'OWNER' } });
    expect(text).not.toContain('marvin_ap_'); // the browser is never given the session token
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ email: 'a@t.test', password: 'pw' });
    expect(calls[0]?.url).toBe('https://api.example.com/api/app-users/my-space/sign-in');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer marvin_sk_SECRET');
    expect(headers['x-app-visitor-ip']).toBe('203.0.113.9');
    expect(res.headers.get('set-cookie')).toMatch(/^marvin_site_session=marvin_ap_TOKEN;.*HttpOnly.*Max-Age=604800/);
  });

  it('answers a wrong password and a lock plainly, and sets no session', async () => {
    const wrong = setup(() => new Response('{}', { status: 401 }));
    const a = await wrong.site.passwordSignIn(form({ email: 'a@t.test', password: 'no' }));
    expect(a.status).toBe(401);
    expect(a.headers.get('set-cookie')).toBeNull();
    const locked = setup(() => new Response('{}', { status: 429, headers: { 'retry-after': '900' } }));
    const b = await locked.site.passwordSignIn(form({ email: 'a@t.test', password: 'no' }));
    expect(b.status).toBe(429);
    expect(b.headers.get('retry-after')).toBe('900');
    expect(b.headers.get('set-cookie')).toBeNull();
  });

  it('takes only a POST from this site with a small body of an email and a password', async () => {
    const { site, calls } = setup(ok);
    expect((await site.passwordSignIn(req('/auth/password'))).status).toBe(405);
    expect((await site.passwordSignIn(form({ email: 'a@t.test', password: 'pw' }, {}))).status).toBe(403);
    expect((await site.passwordSignIn(form({ email: 'a@t.test', password: 'pw' }, { origin: 'https://evil.test' }))).status).toBe(403);
    expect((await site.passwordSignIn(form({ email: '', password: 'pw' }))).status).toBe(422);
    expect((await site.passwordSignIn(form({ email: 'a@t.test' }))).status).toBe(422);
    expect((await site.passwordSignIn(form({ email: 'a@t.test', password: 'p'.repeat(2000) }))).status).toBe(422);
    expect((await site.passwordSignIn(form({ email: 'a@t.test', password: 'pw' }, { origin: 'https://studio.example.com', 'content-length': '999999' }))).status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it('answers 502 when Marvin cannot be reached', async () => {
    const { site } = setup(() => {
      throw new Error('network');
    });
    expect((await site.passwordSignIn(form({ email: 'a@t.test', password: 'pw' }))).status).toBe(502);
  });
});

describe('callback', () => {
  const callback = (extra = '') => `/auth/callback?code=CODE1&state=STATE123${extra}`;
  const good = () => new Response(JSON.stringify({ sessionToken: 'marvin_ap_TOKEN', expiresAt: '2026-12-29T12:00:00Z', me: {} }), { status: 200 });

  it('swaps the code for a session with the API client, keeps it in a cookie and goes where the visitor was going', async () => {
    const { site, calls } = setup(good);
    const res = await site.callback(req(callback(), { cookie: 'marvin_site_state=STATE123.%2Fstudio%2Fprojects%2F', headers: { 'cf-connecting-ip': '203.0.113.9' } }));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.example.com/api/app-users/my-space/exchange');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer marvin_sk_SECRET');
    expect(headers['x-app-visitor-ip']).toBe('203.0.113.9');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ code: 'CODE1', redirectUri: 'https://studio.example.com/auth/callback' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/studio/projects/');
    const [session, state] = cookiesOf(res);
    expect(session).toMatch(/^marvin_site_session=marvin_ap_TOKEN;/);
    expect(session).toMatch(/HttpOnly/);
    expect(session).toMatch(/Max-Age=604800/); // a week, from the answer's own expiry
    expect(state).toMatch(/^marvin_site_state=;.*Max-Age=0/);
  });

  it('refuses a missing or different state without asking Marvin anything', async () => {
    const { site, calls } = setup(good);
    for (const cookie of [undefined, 'marvin_site_state=OTHER.%2F', 'marvin_site_state=.%2F']) {
      const res = await site.callback(req(callback(), { cookie }));
      expect(res.headers.get('location')).toBe('/sign-in/?error=1');
      expect(cookiesOf(res).some((c) => c.startsWith('marvin_site_session=') && !c.includes('Max-Age=0'))).toBe(false);
    }
    expect((await site.callback(req('/auth/callback?state=STATE123', { cookie: 'marvin_site_state=STATE123.%2F' }))).headers.get('location')).toBe('/sign-in/?error=1');
    expect(calls).toHaveLength(0);
  });

  it('sends the visitor to the sign-in error page when Marvin refuses the code or cannot be reached, and sets no session', async () => {
    const refused = setup(() => new Response('{"detail":"nope"}', { status: 400 }));
    const a = await refused.site.callback(req(callback(), { cookie: 'marvin_site_state=STATE123.%2F' }));
    expect(a.headers.get('location')).toBe('/sign-in/?error=1');
    expect(cookiesOf(a).every((c) => !c.startsWith('marvin_site_session=marvin_ap'))).toBe(true);
    const down = setup(() => {
      throw new Error('network');
    });
    expect((await down.site.callback(req(callback(), { cookie: 'marvin_site_state=STATE123.%2F' }))).headers.get('location')).toBe('/sign-in/?error=1');
  });

  it('does not take a return address that is not a page of this site from the cookie', async () => {
    const { site } = setup(good);
    const res = await site.callback(req(callback(), { cookie: `marvin_site_state=STATE123.${encodeURIComponent('//evil.test')}` }));
    expect(res.headers.get('location')).toBe('/');
  });
});

describe('passing a person on to another app of the workspace', () => {
  const asked = '/hand-over?redirect=https%3A%2F%2Fcutter.example.com%2Fauth%2Fcallback&state=S9';
  const location = 'https://cutter.example.com/auth/callback?code=CODE1&state=S9';

  it('sends a person who is signed in on to the app with the code Marvin made, asking as the site and as that person', async () => {
    const { site, calls } = setup(() => new Response(JSON.stringify({ location }), { status: 200 }));
    const res = await site.passOn(req(asked, { cookie: 'marvin_site_session=marvin_ap_ME' }));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(location);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.example.com/api/app-users/my-space/pass-on');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer marvin_sk_SECRET');
    expect(headers['x-app-session']).toBe('marvin_ap_ME');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ redirectUri: 'https://cutter.example.com/auth/callback', state: 'S9' });
  });

  it('sends a person who is not signed in to sign in first, and back to this address afterwards, asking Marvin nothing', async () => {
    const { site, calls } = setup();
    const res = await site.passOn(req(asked));
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get('location') ?? '', 'https://studio.example.com');
    expect(to.pathname).toBe('/sign-in/');
    expect(to.searchParams.get('return')).toBe(asked);
    expect(calls).toHaveLength(0);
    const named = await setup(undefined, { signInPath: '/account/' }).site.passOn(req(asked));
    expect(new URL(named.headers.get('location') ?? '', 'https://studio.example.com').pathname).toBe('/account/');
  });

  it('forgets a sign-in Marvin says has ended and asks to sign in again', async () => {
    const { site } = setup(() => new Response('{}', { status: 401 }));
    const res = await site.passOn(req(asked, { cookie: 'marvin_site_session=marvin_ap_OLD' }));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toMatch(/^\/sign-in\/\?return=/);
    expect(cookiesOf(res)[0]).toMatch(/^marvin_site_session=;.*Max-Age=0/);
  });

  it('says only that the app cannot be opened when Marvin refuses the address, and never sends the visitor anywhere on its own', async () => {
    const { site } = setup(() => new Response(JSON.stringify({ detail: 'That address is not a page of an app of this site.' }), { status: 422 }));
    const res = await site.passOn(req(asked.replace('cutter.example.com', 'evil.test'), { cookie: 'marvin_site_session=marvin_ap_ME' }));
    expect(res.status).toBe(404);
    expect(res.headers.get('location')).toBeNull();
    const none = await setup().site.passOn(req('/hand-over?state=S9', { cookie: 'marvin_site_session=marvin_ap_ME' }));
    expect(none.status).toBe(404);
  });

  it('answers 502 when Marvin cannot be reached', async () => {
    const { site } = setup(() => {
      throw new Error('down');
    });
    expect((await site.passOn(req(asked, { cookie: 'marvin_site_session=marvin_ap_ME' }))).status).toBe(502);
  });
});

describe('who and sign out', () => {
  it('says nobody without a cookie, and who with one', async () => {
    const { site, calls } = setup(() => new Response(JSON.stringify({ kind: 'account', email: 'a@t.test' }), { status: 200 }));
    expect(await (await site.me(req('/api/me'))).json()).toEqual({ signedIn: false });
    expect(calls).toHaveLength(0);
    const signedIn = await (await site.me(req('/api/me', { cookie: 'marvin_site_session=marvin_ap_T' }))).json();
    expect(signedIn).toEqual({ signedIn: true, person: { kind: 'account', email: 'a@t.test' } });
    expect((calls[0]?.init.headers as Record<string, string>)['x-app-session']).toBe('marvin_ap_T');
  });

  it('forgets a sign-in Marvin says has ended', async () => {
    const { site } = setup(() => new Response('{}', { status: 401 }));
    const res = await site.me(req('/api/me', { cookie: 'marvin_site_session=marvin_ap_T' }));
    expect((await res.json()).signedIn).toBe(false);
    expect(res.headers.get('set-cookie')).toMatch(/marvin_site_session=;.*Max-Age=0/);
  });

  it('ends the sign-in at Marvin and in the browser', async () => {
    const { site, calls } = setup();
    const res = await site.signOut(req('/auth/sign-out', { method: 'POST', cookie: 'marvin_site_session=marvin_ap_T' }));
    expect(calls[0]?.url).toBe('https://api.example.com/api/app-users/my-space/sign-out');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    expect(res.headers.get('set-cookie')).toMatch(/marvin_site_session=;.*Max-Age=0/);
  });
});

describe('proxy', () => {
  it('answers the bare /api/me itself (a catch-all file takes it on Cloudflare), for a GET only', async () => {
    const { site, calls } = setup();
    const res = await site.proxy(req('/api/me'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedIn: false });
    expect(calls).toHaveLength(0);
    expect((await site.proxy(req('/api/me', { method: 'POST', headers: { origin: 'https://studio.example.com' } }))).status).toBe(405);
  });

  const signedIn = { cookie: 'marvin_site_session=marvin_ap_T' };

  it('does not pass on a content-length that belonged to the compressed body fetch already decoded', async () => {
    const { site } = setup(() => new Response('[]', { status: 200, headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '21' } }));
    const res = await site.proxy(req('/api/me/my/types', signedIn));
    expect(res.headers.get('content-length')).toBeNull();
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(await res.json()).toEqual([]);
  });

  it('still passes the length of a body that was not compressed (a file download)', async () => {
    const { site } = setup(() => new Response('abc', { status: 200, headers: { 'content-type': 'application/pdf', 'content-length': '3' } }));
    expect((await site.proxy(req('/api/me/my/files', signedIn))).headers.get('content-length')).toBe('3');
  });

  it('passes a person own calls to Marvin with the API client and their session, never with what the browser sent as authority', async () => {
    const { site, calls } = setup(() => new Response('{"items":[]}', { status: 200, headers: { 'content-type': 'application/json' } }));
    const res = await site.proxy(req('/api/me/my/projects?limit=5', { ...signedIn, headers: { authorization: 'Bearer EVIL', 'x-app-session': 'EVIL', 'cf-connecting-ip': '203.0.113.9' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [] });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(calls[0]?.url).toBe('https://api.example.com/api/app-users/my-space/my/projects?limit=5');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer marvin_sk_SECRET');
    expect(headers['x-app-session']).toBe('marvin_ap_T');
    expect(headers['x-app-visitor-ip']).toBe('203.0.113.9');
  });

  it('needs a sign-in', async () => {
    const { site, calls } = setup();
    expect((await site.proxy(req('/api/me/my/projects'))).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('only passes on the calls a person own pages make', async () => {
    const { site, calls } = setup();
    for (const path of ['exchange', 'sign-in', 'accept-invite', 'refresh', 'claim', 'handoff', 'about', 'my', 'my/', 'my/projects/not-an-id', '../x', 'my/../exchange', 'my//projects', 'my/%2e%2e/exchange', 'my/projects%2Fx', 'my/a/b/c']) {
      expect((await site.proxy(req(`/api/me/${path}`, signedIn))).status, path).toBe(404);
    }
    expect((await site.proxy(req('/elsewhere', signedIn))).status).toBe(404);
    expect(calls).toHaveLength(0);
    for (const path of ['me', 'me/password', 'my/privacy', 'my/export', 'my/files', 'my/records', 'my/projects', `my/projects/${'a'.repeat(8)}-aaaa-aaaa-aaaa-${'b'.repeat(12)}`]) {
      expect((await site.proxy(req(`/api/me/${path}`, signedIn))).status, path).toBe(200);
    }
  });

  it('lets a change through only from this site own pages', async () => {
    const { site, calls } = setup();
    const body = JSON.stringify({ data: { name: 'x' } });
    const post = (origin?: string) => site.proxy(req('/api/me/my/projects', { method: 'POST', body, ...signedIn, headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) } }));
    expect((await post()).status).toBe(403);
    expect((await post('https://evil.test')).status).toBe(403);
    expect(calls).toHaveLength(0);
    expect((await post('https://studio.example.com')).status).toBe(200);
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.duplex).toBe('half'); // the body is streamed through, not held
    expect((calls[0]?.init.headers as Record<string, string>)['content-type']).toBe('application/json');
  });

  it('forgets the cookie when Marvin says the sign-in is over, and passes a download through', async () => {
    const ended = setup(() => new Response('{"detail":"Not signed in."}', { status: 401 }));
    const res = await ended.site.proxy(req('/api/me/my/export', signedIn));
    expect(res.status).toBe(401);
    expect(res.headers.get('set-cookie')).toMatch(/marvin_site_session=;.*Max-Age=0/);
    const file = setup(() => new Response('PDFBYTES', { status: 200, headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="a.pdf"', 'set-cookie': 'x=y', 'x-secret': 'no' } }));
    const download = await file.site.proxy(req(`/api/me/my/files/${'a'.repeat(8)}-aaaa-aaaa-aaaa-${'b'.repeat(12)}`, signedIn));
    expect(await download.text()).toBe('PDFBYTES');
    expect(download.headers.get('content-disposition')).toBe('attachment; filename="a.pdf"');
    expect(download.headers.get('set-cookie')).toBeNull();
    expect(download.headers.get('x-secret')).toBeNull();
  });

  it('answers 502 when Marvin cannot be reached', async () => {
    const { site } = setup(() => {
      throw new Error('network');
    });
    expect((await site.proxy(req('/api/me/me', signedIn))).status).toBe(502);
  });
});

describe('helpers', () => {
  it('knows a page of this site from anything else', () => {
    for (const ok of ['/', '/studio/projects/?a=1']) expect(isLocalPath(ok), ok).toBe(true);
    for (const bad of ['', 'studio', '//evil.test', '/\\evil', 'https://evil.test', '/a\nb', null, 3]) expect(isLocalPath(bad), String(bad)).toBe(false);
  });

  it('reads its configuration from the environment and names what is missing', () => {
    const env = { MARVIN_API_URL: 'https://api.example.com', MARVIN_WORKSPACE_SLUG: 's', MARVIN_APP_CLIENT_TOKEN: 't', MARVIN_HOSTED_SIGN_IN_URL: 'https://m.example.com/site/s/sign-in', SITE_URL: 'https://x.example.com' };
    expect(siteUsersConfigFromEnv(env, { afterSignIn: '/studio/' })).toMatchObject({ apiUrl: 'https://api.example.com', clientToken: 't', afterSignIn: '/studio/' });
    expect(() => siteUsersConfigFromEnv({ ...env, MARVIN_APP_CLIENT_TOKEN: ' ' })).toThrow('MARVIN_APP_CLIENT_TOKEN is not set');
    // the hosted page address is only for the hand-over: without it the config still builds
    const { MARVIN_HOSTED_SIGN_IN_URL: _unused, ...withoutHosted } = env;
    expect(siteUsersConfigFromEnv(withoutHosted).hostedSignInUrl).toBeUndefined();
    expect(siteUsersConfigFromEnv({ ...env, MARVIN_HOSTED_SIGN_IN_URL: ' https://m.example.com/site/x/sign-in ' }).hostedSignInUrl).toBe('https://m.example.com/site/x/sign-in');
  });
});
