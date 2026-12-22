/**
 * Local development for a site's Pages Functions: `astro dev` has no Pages Functions runtime, so this runs the same files (`functions/**`)
 * from Node, so a site needs no Cloudflare tooling to try sign-in on its own computer.
 *
 *   // astro.config.mjs
 *   import { siteUsersDev } from '@inneropen/marvin-astro/site-users/dev';
 *   export default defineConfig({ integrations: [siteUsersDev()] });
 *
 * In dev only, it starts a small server on 127.0.0.1:8788 that loads each function file (Vite compiles the TypeScript) and has Astro's dev
 * server forward `/auth/*` and `/api/me*` to it. Secrets come from `.dev.vars` (the file Pages' own dev tool reads; keep it out of git). It
 * also relaxes `trailingSlash` to "ignore" for the dev server, because under "always" Astro answers `/api/me` with a 404 before the forward.
 * The build and Pages never see any of this.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join, relative, sep } from 'node:path';

export interface FunctionRoute {
  file: string;
  /** The address: `/auth/password`, or `/api/me` for a catch-all `functions/api/me/[[path]].ts`. */
  pattern: string;
  catchAll: boolean;
}

/** The routes under a `functions` folder, exact addresses before catch-alls (`api/me.ts` before `api/me/[[path]].ts`), as on Pages. Folders and files starting with `_` are helpers. */
export function routesIn(functionsDir: string): FunctionRoute[] {
  const found: FunctionRoute[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('_')) walk(full);
      } else if (/\.(ts|js|mjs)$/.test(entry.name) && !entry.name.startsWith('_')) {
        const path = `/${relative(functionsDir, full).split(sep).join('/').replace(/\.(ts|js|mjs)$/, '')}`;
        const catchAll = path.endsWith('/[[path]]');
        found.push({ file: full, pattern: catchAll ? path.replace(/\/\[\[path\]\]$/, '') : path, catchAll });
      }
    }
  };
  if (existsSync(functionsDir)) walk(functionsDir);
  return found.sort((a, b) => Number(a.catchAll) - Number(b.catchAll));
}

export function pickRoute(table: FunctionRoute[], pathname: string): FunctionRoute | undefined {
  return table.find((r) => (r.catchAll ? pathname === r.pattern || pathname.startsWith(`${r.pattern}/`) : pathname === r.pattern));
}

/** `.dev.vars` lines (NAME=value, # comments, optional quotes) as an object. */
export function parseDevVars(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of text.split('\n')) {
    if (line.trim().startsWith('#')) continue;
    const match = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match?.[1]) vars[match[1]] = (match[2] ?? '').replace(/^["']|["']$/g, '');
  }
  return vars;
}

export interface SiteUsersDevOptions {
  /** The site's root. Default: where `astro dev` was started. */
  root?: string;
  /** Default `functions`. */
  functionsDir?: string;
  /** Default 8788. */
  port?: number;
  /** Default `.dev.vars`. */
  devVarsFile?: string;
  /** Resolve a module another way while working on it (e.g. a checkout of this library). */
  alias?: Record<string, string>;
}

/** An Astro integration: in dev only, serves the site's Pages Functions locally and forwards their addresses to them. */
export function siteUsersDev(options: SiteUsersDevOptions = {}) {
  const root = options.root ?? process.cwd();
  const functionsDir = join(root, options.functionsDir ?? 'functions');
  const port = options.port ?? 8788;
  const devVarsFile = join(root, options.devVarsFile ?? '.dev.vars');
  let vite: { ssrLoadModule(file: string): Promise<Record<string, unknown>>; close(): Promise<void> } | undefined;
  let http: Server | undefined;

  return {
    name: 'marvin-site-users-dev',
    hooks: {
      'astro:config:setup': ({ command, updateConfig }: { command: string; updateConfig: (config: Record<string, unknown>) => void }) => {
        if (command !== 'dev') return;
        updateConfig({
          trailingSlash: 'ignore',
          vite: { server: { proxy: { '/auth': `http://127.0.0.1:${port}`, '/api/me': `http://127.0.0.1:${port}` } } },
        });
      },
      'astro:server:start': async () => {
        const table = routesIn(functionsDir);
        const { createServer: createViteServer } = (await import('vite')) as unknown as {
          createServer(config: Record<string, unknown>): Promise<NonNullable<typeof vite>>;
        };
        const server = await createViteServer({
          root,
          configFile: false,
          appType: 'custom',
          server: { middlewareMode: true, fs: { strict: false } },
          resolve: { alias: options.alias ?? {} },
          logLevel: 'warn',
        });
        vite = server;
        http = createServer(async (req, res) => {
          const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
          const method = (req.method ?? 'GET').toUpperCase();
          const route = pickRoute(table, url.pathname);
          if (!route) {
            res.statusCode = 404;
            res.end('No such function');
            return;
          }
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          try {
            const request = new Request(url, {
              method,
              headers: req.headers as Record<string, string>,
              body: method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks),
            });
            const mod = await server.ssrLoadModule(route.file);
            const handler = (mod[`onRequest${method[0]}${method.slice(1).toLowerCase()}`] ?? mod.onRequest) as
              | ((context: { request: Request; env: Record<string, unknown> }) => Promise<Response>)
              | undefined;
            if (!handler) {
              res.statusCode = 405;
              res.end('Method not allowed');
              return;
            }
            const env = { ...(existsSync(devVarsFile) ? parseDevVars(readFileSync(devVarsFile, 'utf8')) : {}), ...process.env };
            const response = await handler({ request, env });
            res.statusCode = response.status;
            for (const [key, value] of response.headers) if (key !== 'set-cookie') res.setHeader(key, value);
            const cookies = response.headers.getSetCookie();
            if (cookies.length) res.setHeader('set-cookie', cookies);
            res.end(Buffer.from(await response.arrayBuffer()));
          } catch (error) {
            console.error(error);
            res.statusCode = 500;
            res.end('Function error');
          }
        });
        await new Promise<void>((resolve) => http?.listen(port, '127.0.0.1', resolve));
      },
      'astro:server:done': async () => {
        http?.close();
        await vite?.close();
      },
    },
  };
}
