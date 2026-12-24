/**
 * The browser side of Marvin's Site users for a site: who is signed in, the site's own sign-in form, and a client for the person's own
 * records. Every call goes to the site's own address (the handlers in `@inneropen/marvin-astro/site-users`, running as Pages Functions or
 * an endpoint), never to Marvin, and none of them carries a token: the sign-in is a cookie only the server reads. `fetch` is a parameter so
 * tests run against a stand-in. No imports, nothing Node or Astro: it runs in a page's script.
 */

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

/** Who is signed in, as the site shows it. `kind` "user" is a team member of the workspace, "account" a site account. */
export interface SitePerson {
  kind: 'account' | 'user';
  email: string;
  fullName: string | null;
  role: string | null;
}

/** A person made safe from whatever the server said (null when it is not one). */
export function personFrom(raw: unknown): SitePerson | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.email !== 'string') return null;
  return {
    kind: r.kind === 'user' ? 'user' : 'account',
    email: r.email,
    fullName: typeof r.fullName === 'string' && r.fullName ? r.fullName : null,
    role: typeof r.role === 'string' ? r.role : null,
  };
}

/** "Name (email)" or just the email, for a header or an account page. */
export const describePerson = (person: Pick<SitePerson, 'email' | 'fullName'>): string =>
  person.fullName ? `${person.fullName} (${person.email})` : person.email;

/** Who is signed in, or null. A server that cannot answer is "nobody", so a page falls back to its signed-out state. */
export async function loadPerson(options: { fetch?: FetchLike; endpoint?: string } = {}): Promise<SitePerson | null> {
  const doFetch = options.fetch ?? defaultFetch;
  try {
    const response = await doFetch(options.endpoint ?? '/api/me', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { signedIn?: boolean; person?: unknown };
    return body?.signedIn && body.person ? personFrom(body.person) : null;
  } catch {
    return null;
  }
}

/** One field of a kind, as a site could draw a form or a list from it. */
export interface SiteKindField {
  key: string;
  label: string;
  type: string;
  required: boolean;
  options: string[] | null;
  helpText: string | null;
}

/**
 * One kind of thing this workspace lets a person keep (a project, a fabric, a measurement set), as its package declared it: where it lives
 * (`route`), what to call it and say about it, and its fields. A site builds its pages from these instead of assuming them.
 */
export interface SiteKind {
  slug: string;
  name: string;
  route: string;
  /** The tab or page heading: the package's title, else its name. */
  title: string;
  intro: string | null;
  emptyText: string | null;
  icon: string | null;
  order: number;
  takesFiles: boolean;
  fields: SiteKindField[];
}

const text = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** A kind made safe from whatever the server said (null when it is not one). */
export function kindFrom(raw: unknown): SiteKind | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.slug !== 'string' || typeof r.route !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(r.route)) return null;
  const name = text(r.name) ?? r.slug;
  const fields = Array.isArray(r.fields) ? r.fields : [];
  return {
    slug: r.slug,
    name,
    route: r.route,
    title: text(r.title) ?? name,
    intro: text(r.intro),
    emptyText: text(r.emptyText),
    icon: text(r.icon),
    order: typeof r.order === 'number' ? r.order : 100,
    takesFiles: r.takesFiles === true,
    fields: fields.flatMap((f): SiteKindField[] => {
      if (!f || typeof f !== 'object') return [];
      const x = f as Record<string, unknown>;
      if (typeof x.key !== 'string' || typeof x.type !== 'string') return [];
      return [
        {
          key: x.key,
          label: text(x.label) ?? x.key,
          type: x.type,
          required: x.required === true,
          options: Array.isArray(x.options) ? x.options.filter((o): o is string => typeof o === 'string') : null,
          helpText: text(x.helpText),
        },
      ];
    }),
  };
}

/**
 * What this workspace lets the signed-in person keep, in the order its packages gave. Ask once after sign-in and build the pages from it.
 * Nothing installed is an empty list; a sign-out or a failure is told apart so a page can say which (see {@link RecordsError}).
 */
export async function loadKinds(options: { fetch?: FetchLike; base?: string } = {}): Promise<SiteKind[]> {
  const doFetch = options.fetch ?? defaultFetch;
  const base = (options.base ?? '/api/me').replace(/\/+$/, '');
  let response: Response;
  try {
    response = await doFetch(`${base}/my/types`, { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
  } catch {
    throw new RecordsError('network', 'Could not reach the site.');
  }
  if (response.status === 401) throw new RecordsError('signed-out', 'You are signed out. Sign in again.', 401);
  if (!response.ok) throw new RecordsError('server', `The site answered ${response.status}.`, response.status);
  const body = await response.json().catch(() => null);
  const kinds = (Array.isArray(body) ? body : []).map(kindFrom).filter((k): k is SiteKind => k !== null);
  return kinds.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
}

export type SignInErrorCode = 'invalid' | 'locked' | 'unavailable' | 'network';

export class SignInError extends Error {
  readonly code: SignInErrorCode;
  constructor(code: SignInErrorCode, message: string) {
    super(message);
    this.name = 'SignInError';
    this.code = code;
  }
}

/** Sign in with the site's own form. Resolves to the person; a SignInError says plainly why not. */
export async function signIn(options: { email: string; password: string; fetch?: FetchLike; endpoint?: string }): Promise<SitePerson> {
  const doFetch = options.fetch ?? defaultFetch;
  const email = String(options.email ?? '').trim();
  if (!email || !options.password) throw new SignInError('invalid', 'Enter your email and password.');
  let response: Response;
  try {
    response = await doFetch(options.endpoint ?? '/auth/password', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: options.password }),
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch {
    throw new SignInError('network', "Could not reach the site's sign-in. Check your connection and try again.");
  }
  if (response.status === 401) throw new SignInError('invalid', "That email and password don't match.");
  if (response.status === 429) throw new SignInError('locked', 'Too many attempts. Try again in a few minutes.');
  if (!response.ok) throw new SignInError('unavailable', 'Sign-in is not available right now.');
  const body = (await response.json().catch(() => null)) as { signedIn?: boolean; person?: unknown } | null;
  const person = body?.signedIn ? personFrom(body.person) : null;
  if (!person) throw new SignInError('unavailable', 'Sign-in is not available right now.');
  return person;
}

export type RecordsErrorCode = 'signed-out' | 'missing' | 'invalid' | 'server' | 'timeout' | 'network';

export class RecordsError extends Error {
  readonly code: RecordsErrorCode;
  readonly status: number | null;
  constructor(code: RecordsErrorCode, message: string, status: number | null = null) {
    super(message);
    this.name = 'RecordsError';
    this.code = code;
    this.status = status;
  }
}

/** A record as Marvin gives it: its id, the kind, the fields the package declared, and when it was made and last changed. */
export interface SiteRecord {
  id: string;
  type: string;
  data: Record<string, unknown>;
  createdAt: string | null;
  updateAt: string | null;
}

export interface RecordsClient {
  /** Every record of this kind the person has (pages of 100, at most 20 pages). */
  list(): Promise<SiteRecord[]>;
  get(id: string): Promise<SiteRecord>;
  /** Delete one (and the files it holds). */
  remove(id: string): Promise<void>;
  /** A file the person owns, as bytes; null when it cannot be fetched (a picture is a courtesy). */
  file(fileId: string): Promise<Uint8Array | null>;
  /** Make a record of this kind from its fields (a file field holds the id `upload` gave). A refusal of the data is a RecordsError "invalid" with Marvin's own words. */
  create(data: Record<string, unknown>): Promise<SiteRecord>;
  /** Change only the fields given; `null` removes a field (and a file it stops naming is deleted with it). */
  update(id: string, data: Record<string, unknown>): Promise<SiteRecord>;
  /** Keep a file for a record of this kind (needs the `kind` option: the kind's slug). Returns the file's id, to put in a file field. */
  upload(file: Blob, name?: string): Promise<{ id: string }>;
  /** Delete a file that no record names (one that was uploaded and not used). */
  removeFile(fileId: string): Promise<void>;
}

/**
 * The person's own records of one kind, by the route the package gave it (`projects`). `base` is where the site's proxy is (`/api/me`).
 * A 401 is "signed-out", a 404 "missing", anything else a plain message; nothing leaks a token because there is none to leak.
 */
export function createRecordsClient(options: { route: string; kind?: string; fetch?: FetchLike; base?: string; timeoutMs?: number }): RecordsClient {
  const doFetch = options.fetch ?? defaultFetch;
  const base = (options.base ?? '/api/me').replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 20_000;
  const PAGE = 100;
  const MAX_PAGES = 20;

  /** Marvin's own words for a refusal: `detail` is a sentence, or a list of `{ msg }`. */
  async function reason(response: Response): Promise<string> {
    const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
    const detail = body?.detail;
    if (typeof detail === 'string' && detail.trim()) return detail.trim().slice(0, 300);
    if (Array.isArray(detail)) {
      const first = detail.map((d) => (d && typeof d === 'object' ? (d as { msg?: unknown }).msg : null)).find((m) => typeof m === 'string');
      if (typeof first === 'string') return first.slice(0, 300);
    }
    return `The site answered ${response.status}.`;
  }

  async function call(method: string, path: string, as: 'json' | 'bytes' = 'json', send?: { json?: unknown; form?: FormData; timeout?: number }): Promise<unknown> {
    const control = new AbortController();
    const timer = setTimeout(() => control.abort(), send?.timeout ?? timeoutMs);
    try {
      const headers: Record<string, string> = { Accept: as === 'json' ? 'application/json' : '*/*' };
      if (send?.json !== undefined) headers['Content-Type'] = 'application/json';
      const response = await doFetch(`${base}/${path}`, {
        method,
        headers,
        body: send?.json !== undefined ? JSON.stringify(send.json) : send?.form,
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: control.signal,
      });
      if (response.status === 401) throw new RecordsError('signed-out', 'You are signed out. Sign in again.', 401);
      if (response.status === 404) throw new RecordsError('missing', 'That is not in your space.', 404);
      if ([400, 409, 411, 413, 415, 422].includes(response.status)) throw new RecordsError('invalid', await reason(response), response.status);
      if (!response.ok) throw new RecordsError('server', `The site answered ${response.status}.`, response.status);
      if (response.status === 204) return null;
      if (as === 'bytes') return new Uint8Array(await response.arrayBuffer());
      return await response.json().catch(() => null);
    } catch (error) {
      if (error instanceof RecordsError) throw error;
      if ((error as { name?: string })?.name === 'AbortError') throw new RecordsError('timeout', 'The site took too long to answer.');
      throw new RecordsError('network', 'Could not reach the site.');
    } finally {
      clearTimeout(timer);
    }
  }

  const route = encodeURIComponent(options.route);
  const asRecord = (raw: unknown): SiteRecord => {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    return {
      id: String(r.id ?? ''),
      type: String(r.type ?? ''),
      data: r.data && typeof r.data === 'object' ? (r.data as Record<string, unknown>) : {},
      createdAt: typeof r.createdAt === 'string' ? r.createdAt : null,
      updateAt: typeof r.updateAt === 'string' ? r.updateAt : null,
    };
  };

  return {
    async list() {
      const records: SiteRecord[] = [];
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const batch = (await call('GET', `my/${route}?limit=${PAGE}&offset=${page * PAGE}`)) as { items?: unknown[] } | null;
        const items = Array.isArray(batch?.items) ? batch.items : [];
        records.push(...items.map(asRecord));
        if (items.length < PAGE) break;
      }
      return records;
    },
    async get(id) {
      return asRecord(await call('GET', `my/${route}/${encodeURIComponent(id)}`));
    },
    async remove(id) {
      await call('DELETE', `my/${route}/${encodeURIComponent(id)}`);
    },
    async file(fileId) {
      try {
        return (await call('GET', `my/files/${encodeURIComponent(fileId)}`, 'bytes')) as Uint8Array;
      } catch {
        return null;
      }
    },
    async create(data) {
      return asRecord(await call('POST', `my/${route}`, 'json', { json: { data } }));
    },
    async update(id, data) {
      return asRecord(await call('PATCH', `my/${route}/${encodeURIComponent(id)}`, 'json', { json: { data } }));
    },
    async upload(file, name) {
      if (!options.kind) throw new RecordsError('invalid', 'This client was made without the kind to keep files for.');
      const form = new FormData();
      form.append('file', file, name ?? (file as { name?: string }).name ?? 'file');
      const answer = (await call('POST', `my/files?type=${encodeURIComponent(options.kind)}`, 'json', { form, timeout: 120_000 })) as { id?: unknown } | null;
      if (typeof answer?.id !== 'string' || !answer.id) throw new RecordsError('server', "The site's answer to an upload was not what was expected.");
      return { id: answer.id };
    },
    async removeFile(fileId) {
      await call('DELETE', `my/files/${encodeURIComponent(fileId)}`);
    },
  };
}
