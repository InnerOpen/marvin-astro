/**
 * The site's handlers as Cloudflare Pages Functions: each file under `functions/` is one line.
 *
 *   // functions/auth/password.ts
 *   import { pagesFunctions } from '@inneropen/marvin-astro/site-users/pages';
 *   export const onRequest = pagesFunctions().passwordSignIn;
 *
 * The configuration comes from the Pages environment (see `siteUsersConfigFromEnv`); a site that has not set it up answers 503 with a plain
 * message and a note in the log, not a stack trace. Nothing here is Cloudflare-specific beyond the `{ request, env }` argument.
 */

import { createSiteUsers, siteUsersConfigFromEnv, type SiteUsers, type SiteUsersConfig } from './siteUsers.js';

export interface PagesContext {
  request: Request;
  env: Record<string, unknown>;
}

export type PagesHandler = (context: PagesContext) => Promise<Response>;

const notAvailable = () =>
  new Response(JSON.stringify({ detail: 'Sign-in is not available on this site right now.' }), {
    status: 503,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

/** The handlers for a site. `extra` overrides the defaults a site wants (where to land after signing in or out, the error page). */
export function pagesFunctions(extra: Partial<SiteUsersConfig> = {}): Record<'passwordSignIn' | 'signIn' | 'callback' | 'passOn' | 'signOut' | 'me' | 'proxy', PagesHandler> {
  const guarded =
    (run: (site: SiteUsers, request: Request) => Promise<Response>): PagesHandler =>
    async ({ request, env }) => {
      try {
        return await run(createSiteUsers(siteUsersConfigFromEnv(env, extra)), request);
      } catch (error) {
        console.error('site sign-in is not set up:', error instanceof Error ? error.message : error);
        return notAvailable();
      }
    };
  return {
    passwordSignIn: guarded((site, request) => site.passwordSignIn(request)),
    signIn: guarded((site, request) => site.signIn(request)),
    callback: guarded((site, request) => site.callback(request)),
    passOn: guarded((site, request) => site.passOn(request)),
    signOut: guarded((site, request) => site.signOut(request)),
    me: guarded((site, request) => site.me(request)),
    proxy: guarded((site, request) => site.proxy(request)),
  };
}
