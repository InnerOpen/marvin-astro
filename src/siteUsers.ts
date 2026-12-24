/**
 * Sign-in for the people who use a site, through Marvin's Site users: the part a site's own server does.
 *
 * A site that has no server of its own of any other kind (a static site on Cloudflare Pages, say) still needs one small piece: something
 * that holds its API client (the `marvin_sk_` token with the Site Sign-in permission, never sent to a browser), swaps the one-time code
 * Marvin hands back after a sign-in for a session, keeps that session in a cookie only the server reads, and passes the person's own
 * calls on to Marvin. These are plain Fetch API handlers (`Request` in, `Response` out), so they run in a Cloudflare Pages Function, an
 * Astro endpoint or anything else that speaks Fetch. Nothing here touches the DOM, Astro or the Marvin SDK.
 *
 * The flow (see Marvin's docs/manual/site-users.md, "Signing in from the site's own pages"):
 *   1. `signIn`   sends the visitor to Marvin's hosted sign-in page with where to come back to and a random `state`.
 *   2. `callback` is that address: it checks `state`, swaps `code` for a session, sets the session cookie.
 *   3. `proxy`    passes `/api/me/...` on to Marvin as the signed-in person; `me` says who that is; `signOut` ends it.
 *
 * A second tool of the same workspace (its own server, its own address, its own API client with `app:origin`) can sign the same person in
 * without a second password: it uses `signIn` and `callback` as above, with `hostedSignInUrl` set to the site's `passOn` page; the site's
 * `passOn` takes the person's site sign-in to Marvin and sends them on to the tool with a one-time code.
 */

export interface SiteUsersConfig {
  /** Marvin's API, e.g. `https://api.example.com` (no path). */
  apiUrl: string;
  /** The workspace's slug. */
  workspaceSlug: string;
  /** The site's API client token (`marvin_sk_…`, with the Site Sign-in permission). A secret: only ever on the server. */
  clientToken: string;
  /** Marvin's hosted sign-in page for the workspace, e.g. `https://marvin.example.com/site/my-workspace/sign-in`. Only the hosted hand-over needs it (`signIn`); the site's own form (`passwordSignIn`) works without. */
  hostedSignInUrl?: string;
  /** This site's own address with no path, as the workspace has it in Settings > Site users (Marvin only ever sends a sign-in back to it). */
  siteUrl: string;
  /** Where Marvin sends the visitor back to, on this site. Default `/auth/callback`. */
  callbackPath?: string;
  /** Where the visitor lands after signing in when nothing else was asked for. Default `/`. */
  afterSignIn?: string;
  /** Where the visitor lands after signing out. Default `/`. */
  afterSignOut?: string;
  /** Where a failed sign-in lands. Default `/sign-in/?error=1`. */
  signInErrorPath?: string;
  /** The site's own sign-in page, where `passOn` sends a person who is not signed in yet (with `?return=` the page to come back to). Default `/sign-in/`. */
  signInPath?: string;
  /** Prefix of the two cookies (`<prefix>_session`, `<prefix>_state`). Default `marvin_site`. */
  cookiePrefix?: string;
  /** The Fetch to use (tests). Default the global one. */
  fetch?: typeof fetch;
  /** A random string for `state` (tests). */
  randomState?: () => string;
  /** The current time in ms (tests). */
  now?: () => number;
}

/** Who is signed in, as Marvin's `/me` says. */
export interface SitePerson {
  kind: 'account' | 'user';
  id: string;
  email: string;
  fullName: string | null;
  role: string | null;
  workspaceId: string;
  expiresAt: string;
}

export interface SiteUsers {
  /** The site's own sign-in form: a POST of `{ email, password }` (JSON) from this site's pages. Works for site accounts and for the workspace's team members. */
  passwordSignIn(request: Request): Promise<Response>;
  /** The hand-over: to Marvin's hosted sign-in page and back (site accounts only; needs the site address set in Marvin). */
  signIn(request: Request): Promise<Response>;
  callback(request: Request): Promise<Response>;
  /** For another app of the workspace that asks to sign a person in: `GET ?redirect=<a page of that app>&state=<its own>`. A person signed in to this site is sent to `redirect` with a one-time code; anyone else is sent to sign in first. */
  passOn(request: Request): Promise<Response>;
  signOut(request: Request): Promise<Response>;
  me(request: Request): Promise<Response>;
  proxy(request: Request, options?: { prefix?: string }): Promise<Response>;
}

/** Which of the person's own calls the proxy passes on (path after the workspace). Everything else answers 404. */
const PROXIED = [/^me$/, /^me\/password$/, /^my\/privacy$/, /^my\/export$/, /^my\/files(\/[0-9a-fA-F-]{36})?$/, /^my\/records(\/[0-9a-fA-F-]{36})?$/, /^my\/[a-z][a-z0-9-]{0,62}(\/[0-9a-fA-F-]{36})?$/];
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const STATE_SECONDS = 600;

/** The values the config takes from a Cloudflare Pages environment (or any `{ NAME: value }`). Throws, naming what is missing. */
export function siteUsersConfigFromEnv(env: Record<string, unknown>, extra: Partial<SiteUsersConfig> = {}): SiteUsersConfig {
  const need = (name: string): string => {
    const value = env[name];
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is not set (needed for site sign-in).`);
    return value.trim();
  };
  return {
    apiUrl: need('MARVIN_API_URL'),
    workspaceSlug: need('MARVIN_WORKSPACE_SLUG'),
    clientToken: need('MARVIN_APP_CLIENT_TOKEN'),
    hostedSignInUrl: typeof env.MARVIN_HOSTED_SIGN_IN_URL === 'string' && env.MARVIN_HOSTED_SIGN_IN_URL.trim() ? env.MARVIN_HOSTED_SIGN_IN_URL.trim() : undefined,
    siteUrl: need('SITE_URL'),
    ...extra,
  };
}

/** A path on this site (one leading slash, not `//host`, no backslash or control characters): the only kind a `return` may be. */
export function isLocalPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
  if (/[\\\u0000-\u001f\u007f-\u009f]/.test(value)) return false;
  try {
    return new URL(value, 'http://site.invalid').origin === 'http://site.invalid';
  } catch {
    return false;
  }
}

function cookie(name: string, value: string, options: { maxAge?: number; secure: boolean; path?: string }): string {
  const parts = [`${name}=${value}`, `Path=${options.path ?? '/'}`, 'HttpOnly', 'SameSite=Lax'];
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=') || null;
  }
  return null;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
}

export function createSiteUsers(config: SiteUsersConfig): SiteUsers {
  const doFetch = config.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const now = config.now ?? Date.now;
  const site = new URL(config.siteUrl);
  const apiBase = `${config.apiUrl.replace(/\/+$/, '')}/api/app-users/${encodeURIComponent(config.workspaceSlug)}`;
  const callbackPath = config.callbackPath ?? '/auth/callback';
  const redirectUri = `${site.origin}${callbackPath}`;
  const prefix = config.cookiePrefix ?? 'marvin_site';
  const sessionName = `${prefix}_session`;
  const stateName = `${prefix}_state`;
  const secure = site.protocol === 'https:';
  const randomState = config.randomState ?? (() => [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join(''));

  const redirect = (location: string, cookies: string[] = []): Response => {
    const headers = new Headers({ location, 'cache-control': 'no-store' });
    for (const c of cookies) headers.append('set-cookie', c);
    return new Response(null, { status: 302, headers });
  };
  const clearSession = () => cookie(sessionName, '', { maxAge: 0, secure });
  const clearState = () => cookie(stateName, '', { maxAge: 0, secure });
  const fail = () => redirect(config.signInErrorPath ?? '/sign-in/?error=1', [clearState()]);

  /** A call to Marvin as the site (its API client), and as the person when a session is given. */
  const marvin = (method: string, path: string, init: { session?: string | null; json?: unknown; visitorIp?: string | null } = {}) => {
    const headers: Record<string, string> = { authorization: `Bearer ${config.clientToken}`, accept: 'application/json' };
    if (init.session) headers['x-app-session'] = init.session;
    if (init.visitorIp) headers['x-app-visitor-ip'] = init.visitorIp;
    if (init.json !== undefined) headers['content-type'] = 'application/json';
    return doFetch(`${apiBase}${path}`, { method, headers, body: init.json !== undefined ? JSON.stringify(init.json) : undefined });
  };
  const visitorIp = (request: Request) => request.headers.get('cf-connecting-ip');

  const sessionCookieFor = (token: string, expiresAt: string): string | null => {
    const lasts = (Date.parse(expiresAt) - now()) / 1000;
    return Number.isFinite(lasts) && lasts > 0 ? cookie(sessionName, token, { maxAge: lasts, secure }) : null;
  };

  const handlers: SiteUsers = {
    async passwordSignIn(request) {
      if (request.method.toUpperCase() !== 'POST') return json({ detail: 'Method not allowed.' }, 405);
      if (request.headers.get('origin') !== site.origin) return json({ detail: 'Not allowed from there.' }, 403);
      const length = Number(request.headers.get('content-length') ?? '0');
      if (Number.isFinite(length) && length > 4096) return json({ detail: 'Too large.' }, 413);
      const given = (await request.json().catch(() => null)) as { email?: unknown; password?: unknown } | null;
      const email = typeof given?.email === 'string' ? given.email.trim() : '';
      const password = typeof given?.password === 'string' ? given.password : '';
      if (!email || !password || email.length > 254 || password.length > 1024) return json({ detail: 'Enter your email and password.' }, 422);
      let answer: Response;
      try {
        answer = await marvin('POST', '/sign-in', { json: { email, password }, visitorIp: visitorIp(request) });
      } catch {
        return json({ detail: 'Marvin could not be reached.' }, 502);
      }
      if (answer.status === 429) return json({ detail: 'Too many attempts. Try again in a few minutes.' }, 429, { 'retry-after': answer.headers.get('retry-after') ?? '60' });
      if (answer.status === 401 || answer.status === 403) return json({ detail: "That email and password don't match." }, 401);
      if (!answer.ok) return json({ detail: 'Sign-in is not available right now.' }, 502);
      const body = (await answer.json().catch(() => null)) as { sessionToken?: string; expiresAt?: string; me?: SitePerson } | null;
      const set = body?.sessionToken && body.expiresAt ? sessionCookieFor(body.sessionToken, body.expiresAt) : null;
      if (!set || !body?.me) return json({ detail: 'Sign-in is not available right now.' }, 502);
      return json({ signedIn: true, person: body.me }, 200, { 'set-cookie': set });
    },

    async signIn(request) {
      if (!config.hostedSignInUrl) return json({ detail: 'Sign-in on the hosted page is not available on this site right now.' }, 503);
      const wanted = new URL(request.url).searchParams.get('return');
      const back = isLocalPath(wanted) ? wanted : config.afterSignIn ?? '/';
      const state = randomState();
      const target = new URL(config.hostedSignInUrl);
      target.searchParams.set('redirect', redirectUri);
      target.searchParams.set('state', state);
      // The state and where to go after travel in one short-lived cookie the server alone reads.
      return redirect(target.toString(), [cookie(stateName, `${state}.${encodeURIComponent(back)}`, { maxAge: STATE_SECONDS, secure })]);
    },

    async callback(request) {
      const params = new URL(request.url).searchParams;
      const code = params.get('code');
      const state = params.get('state');
      const kept = readCookie(request, stateName);
      const [expected, back = ''] = (kept ?? '').split('.');
      if (!code || !state || !expected || state !== expected) return fail();
      let answer: Response;
      try {
        answer = await marvin('POST', '/exchange', { json: { code, redirectUri }, visitorIp: visitorIp(request) });
      } catch {
        return fail();
      }
      if (!answer.ok) return fail();
      const body = (await answer.json().catch(() => null)) as { sessionToken?: string; expiresAt?: string } | null;
      if (!body?.sessionToken || !body.expiresAt) return fail();
      const lasts = (Date.parse(body.expiresAt) - now()) / 1000;
      if (!Number.isFinite(lasts) || lasts <= 0) return fail();
      let landing = config.afterSignIn ?? '/';
      try {
        const decoded = decodeURIComponent(back);
        if (isLocalPath(decoded)) landing = decoded;
      } catch {
        // a malformed value: the default
      }
      return redirect(landing, [cookie(sessionName, body.sessionToken, { maxAge: lasts, secure }), clearState()]);
    },

    async passOn(request) {
      const url = new URL(request.url);
      const wanted = url.searchParams.get('redirect');
      const state = url.searchParams.get('state');
      // Not signed in here (yet): sign in first, then come back to this same address.
      const signInFirst = (cookies: string[] = []) => {
        const page = new URL(config.signInPath ?? '/sign-in/', site.origin);
        page.searchParams.set('return', `${url.pathname}${url.search}`);
        return redirect(`${page.pathname}${page.search}`, cookies);
      };
      const session = readCookie(request, sessionName);
      if (!session) return signInFirst();
      if (!wanted || wanted.length > 1000 || (state ?? '').length > 500) return json({ detail: 'Not found.' }, 404);
      let answer: Response;
      try {
        answer = await marvin('POST', '/pass-on', { session, json: { redirectUri: wanted, state }, visitorIp: visitorIp(request) });
      } catch {
        return json({ detail: 'Marvin could not be reached.' }, 502);
      }
      if (answer.status === 401) return signInFirst([clearSession()]); // the sign-in here has ended
      if (!answer.ok) return json({ detail: 'That app cannot be opened from here.' }, 404);
      const body = (await answer.json().catch(() => null)) as { location?: string } | null;
      if (!body?.location) return json({ detail: 'That app cannot be opened from here.' }, 502);
      return redirect(body.location);
    },

    async signOut(request) {
      const session = readCookie(request, sessionName);
      if (session) {
        try {
          await marvin('POST', '/sign-out', { session, visitorIp: visitorIp(request) });
        } catch {
          // the cookie goes either way
        }
      }
      return redirect(config.afterSignOut ?? '/', [clearSession()]);
    },

    async me(request) {
      const session = readCookie(request, sessionName);
      if (!session) return json({ signedIn: false });
      let answer: Response;
      try {
        answer = await marvin('GET', '/me', { session, visitorIp: visitorIp(request) });
      } catch {
        return json({ signedIn: false, error: 'unreachable' }, 502);
      }
      if (answer.status === 401 || answer.status === 404 || answer.status === 403) return json({ signedIn: false }, 200, { 'set-cookie': clearSession() });
      if (!answer.ok) return json({ signedIn: false, error: 'unavailable' }, 502);
      return json({ signedIn: true, person: (await answer.json()) as SitePerson });
    },

    async proxy(request, options = {}) {
      const base = options.prefix ?? '/api/me/';
      const url = new URL(request.url);
      // On Cloudflare Pages a catch-all file (`api/me/[[path]].ts`) also answers `/api/me` itself, ahead of an `api/me.ts`: so the
      // proxy hands the bare address to `me` rather than a 404.
      if (url.pathname === base.slice(0, -1) || url.pathname === base) {
        if (request.method.toUpperCase() !== 'GET') return json({ detail: 'Method not allowed.' }, 405);
        return handlers.me(request);
      }
      if (!url.pathname.startsWith(base)) return json({ detail: 'Not found.' }, 404);
      const raw = url.pathname.slice(base.length);
      // Nothing tricky in the path: no empty or dot segments, no encoded slashes or dots, only the calls a person's own pages make.
      if (!raw || /(^|\/)\.{1,2}(\/|$)|\/\/|%2e|%2f|%5c/i.test(raw) || !PROXIED.some((re) => re.test(raw))) return json({ detail: 'Not found.' }, 404);
      const method = request.method.toUpperCase();
      if (!['GET', 'HEAD', ...BODY_METHODS].includes(method)) return json({ detail: 'Method not allowed.' }, 405);
      // A change must come from this site's own pages (the cookie is SameSite=Lax, and this is the second lock).
      if (method !== 'GET' && method !== 'HEAD' && request.headers.get('origin') !== site.origin) return json({ detail: 'Not allowed from there.' }, 403);
      const session = readCookie(request, sessionName);
      if (!session) return json({ detail: 'Not signed in.' }, 401);

      const headers: Record<string, string> = { authorization: `Bearer ${config.clientToken}`, 'x-app-session': session };
      const ip = visitorIp(request);
      if (ip) headers['x-app-visitor-ip'] = ip;
      for (const name of ['content-type', 'content-length', 'accept', 'range']) {
        const value = request.headers.get(name);
        if (value) headers[name] = value;
      }
      const hasBody = BODY_METHODS.has(method) && request.body !== null;
      let answer: Response;
      try {
        answer = await doFetch(`${apiBase}/${raw}${url.search}`, {
          method,
          headers,
          body: hasBody ? request.body : undefined,
          ...(hasBody ? { duplex: 'half' } : {}),
        } as RequestInit);
      } catch {
        return json({ detail: 'Marvin could not be reached.' }, 502);
      }
      const out = new Headers({ 'cache-control': 'no-store' });
      // fetch hands over the body already decoded, so Marvin's content-length (of the compressed bytes) would no longer match it: a
      // client, or the platform, then fails on the mismatch. Pass the length on only for a body that was not compressed.
      const decoded = answer.headers.has('content-encoding');
      for (const name of ['content-type', 'content-disposition', 'content-length', 'content-range', 'accept-ranges', 'retry-after']) {
        if (decoded && (name === 'content-length' || name === 'content-range')) continue;
        const value = answer.headers.get(name);
        if (value) out.set(name, value);
      }
      if (answer.status === 401) out.append('set-cookie', clearSession()); // the sign-in ended: forget it
      return new Response(answer.body, { status: answer.status, headers: out });
    },
  };
  return handlers;
}
