import { describe, expect, it } from 'vitest';
import { createRecordsClient, describePerson, kindFrom, loadKinds, loadPerson, personFrom, RecordsError, signIn, SignInError } from '../src/siteUsersClient.js';

const answer = (status: number, body: unknown = {}) => async () => new Response(status === 204 ? null : JSON.stringify(body), { status });

describe('who is signed in', () => {
  it('comes from the site, and anything else is nobody', async () => {
    const person = { kind: 'account', email: 'a@t.test', fullName: 'Ann', role: null };
    expect(await loadPerson({ fetch: answer(200, { signedIn: true, person }) })).toEqual({ kind: 'account', email: 'a@t.test', fullName: 'Ann', role: null });
    expect(await loadPerson({ fetch: answer(200, { signedIn: false }) })).toBeNull();
    expect(await loadPerson({ fetch: answer(502) })).toBeNull();
    expect(await loadPerson({ fetch: async () => { throw new Error('offline'); } })).toBeNull();
  });

  it('makes a person safe and describes them', () => {
    expect(personFrom(null)).toBeNull();
    expect(personFrom({ email: 3 })).toBeNull();
    expect(personFrom({ email: 'a@t.test', kind: 'user', role: 'OWNER', fullName: '' })).toEqual({ kind: 'user', email: 'a@t.test', fullName: null, role: 'OWNER' });
    expect(describePerson({ email: 'a@t.test', fullName: 'Ann' })).toBe('Ann (a@t.test)');
    expect(describePerson({ email: 'a@t.test', fullName: null })).toBe('a@t.test');
  });
});

describe('signing in', () => {
  it('posts the form to the site, same-origin, and returns the person', async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const fetch = async (url: string, init?: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify({ signedIn: true, person: { email: 'a@t.test', kind: 'account' } }), { status: 200 });
    };
    const person = await signIn({ email: ' a@t.test ', password: 'pw', fetch });
    expect(person.email).toBe('a@t.test');
    expect(seen?.url).toBe('/auth/password');
    expect(seen?.init?.credentials).toBe('same-origin');
    expect(JSON.parse(String(seen?.init?.body))).toEqual({ email: 'a@t.test', password: 'pw' });
  });

  it('says why in plain words when it cannot', async () => {
    const why = (fetch: (u: string) => Promise<Response>) => signIn({ email: 'a@t.test', password: 'pw', fetch }).then(() => null, (e: SignInError) => [e.code, e.message]);
    expect(await why(answer(401))).toEqual(['invalid', "That email and password don't match."]);
    expect((await why(answer(429)))?.[0]).toBe('locked');
    expect((await why(answer(502)))?.[0]).toBe('unavailable');
    expect((await why(answer(200, { signedIn: true, person: null })))?.[0]).toBe('unavailable');
    expect((await why(async () => { throw new Error('offline'); }))?.[0]).toBe('network');
    await expect(signIn({ email: '', password: 'x', fetch: answer(200) })).rejects.toBeInstanceOf(SignInError); // nothing is sent for an empty form
  });
});

describe('a person own records', () => {
  const record = (id: string) => ({ id, type: 'project', data: { name: id }, createdAt: '2026-12-22T00:00:00Z', updateAt: null });

  it('lists every page of one kind through the proxy and reads, deletes and fetches files', async () => {
    const calls: string[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method} ${url}`);
      if (url.includes('offset=0')) return new Response(JSON.stringify({ items: Array.from({ length: 100 }, (_, i) => record(`r${i}`)) }));
      if (url.includes('offset=100')) return new Response(JSON.stringify({ items: [record('last')] }));
      if (url.includes('/my/files/')) return new Response(new Uint8Array([1, 2, 3]));
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      return new Response(JSON.stringify(record('one')));
    };
    const client = createRecordsClient({ route: 'projects', fetch });
    expect((await client.list()).map((r) => r.id).slice(-2)).toEqual(['r99', 'last']);
    expect((await client.get('one')).data).toEqual({ name: 'one' });
    await client.remove('one');
    expect(await client.file('f 1')).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls).toContain('GET /api/me/my/projects?limit=100&offset=0');
    expect(calls).toContain('DELETE /api/me/my/projects/one');
    expect(calls).toContain('GET /api/me/my/files/f%201');
  });

  it('names a sign-out, a missing record and a failure, and a file that cannot be fetched is only null', async () => {
    const code = (status: number) => createRecordsClient({ route: 'projects', fetch: answer(status) }).get('x').then(() => null, (e: RecordsError) => e.code);
    expect(await code(401)).toBe('signed-out');
    expect(await code(404)).toBe('missing');
    expect(await code(500)).toBe('server');
    expect(await createRecordsClient({ route: 'projects', fetch: async () => { throw new Error('offline'); } }).get('x').then(() => null, (e: RecordsError) => e.code)).toBe('network');
    expect(await createRecordsClient({ route: 'projects', fetch: answer(500) }).file('f')).toBeNull();
  });
});


describe('a person own records: making and changing them', () => {
  const made = { id: 'n1', type: 'fabric-item', data: { name: 'Navy' }, createdAt: null, updateAt: null };

  it('makes a record and changes only the fields given, sending JSON through the proxy', async () => {
    const seen: { method?: string; url: string; body?: unknown; type?: string | null }[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      seen.push({ method: init?.method, url, body: init?.body, type: (init?.headers as Record<string, string>)?.['Content-Type'] ?? null });
      return new Response(JSON.stringify(made), { status: init?.method === 'POST' ? 201 : 200 });
    };
    const client = createRecordsClient({ route: 'fabric', fetch });
    expect((await client.create({ name: 'Navy' })).id).toBe('n1');
    expect((await client.update('n 1', { color: null })).type).toBe('fabric-item');
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/api/me/my/fabric', type: 'application/json' });
    expect(JSON.parse(String(seen[0].body))).toEqual({ data: { name: 'Navy' } });
    expect(seen[1]).toMatchObject({ method: 'PATCH', url: '/api/me/my/fabric/n%201' });
    expect(JSON.parse(String(seen[1].body))).toEqual({ data: { color: null } });
  });

  it("gives Marvin's own words when the data is refused, as a plain sentence or a list", async () => {
    const refused = (detail: unknown, status = 422) => createRecordsClient({ route: 'fabric', fetch: async () => new Response(JSON.stringify({ detail }), { status }) }).create({}).then(() => null, (e: RecordsError) => e);
    const text = await refused("Field 'name': Required field is missing or null");
    expect(text).toMatchObject({ code: 'invalid', message: "Field 'name': Required field is missing or null", status: 422 });
    expect((await refused([{ msg: 'Too long' }]))?.message).toBe('Too long');
    expect(await refused('x', 413)).toMatchObject({ code: 'invalid', status: 413 });
    expect(await refused(undefined, 422)).toMatchObject({ code: 'invalid', message: 'The site answered 422.' });
  });

  it('keeps a file for the kind as multipart under the kind, and gives back its id; deletes one not used', async () => {
    const seen: { method?: string; url: string; body?: unknown }[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      seen.push({ method: init?.method, url, body: init?.body });
      return init?.method === 'DELETE' ? new Response(null, { status: 204 }) : new Response(JSON.stringify({ id: 'file-1' }), { status: 201 });
    };
    const client = createRecordsClient({ route: 'projects', kind: 'project', fetch });
    expect(await client.upload(new Blob(['%PDF'], { type: 'application/pdf' }), 'pattern.pdf')).toEqual({ id: 'file-1' });
    const form = seen[0].body as FormData;
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/api/me/my/files?type=project' });
    expect((form.get('file') as File).name).toBe('pattern.pdf');
    await client.removeFile('file-1');
    expect(seen[1]).toMatchObject({ method: 'DELETE', url: '/api/me/my/files/file-1' });
    await expect(createRecordsClient({ route: 'projects', fetch }).upload(new Blob(['x']))).rejects.toMatchObject({ code: 'invalid' });
    await expect(createRecordsClient({ route: 'projects', kind: 'project', fetch: async () => new Response('{}', { status: 201 }) }).upload(new Blob(['x']))).rejects.toMatchObject({ code: 'server' });
  });
});

describe('what the workspace lets a person keep', () => {
  const reply = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });
  it('reads the kinds from the site, in the package order, and fills in what a package left out', async () => {
    const seen: string[] = [];
    const kinds = await loadKinds({
      fetch: async (url: string) => {
        seen.push(String(url));
        return new Response(
          JSON.stringify([
            { slug: 'fabric-item', name: 'Fabric', route: 'fabric', title: 'Fabric shelf', order: 30, takesFiles: true, fields: [{ key: 'name', label: 'Name', type: 'text', required: true }, { key: 'bad' }] },
            { slug: 'project', name: 'Project', route: 'projects', fields: [] },
            { slug: 'x', name: 'X', route: 'Bad Route', fields: [] },
          ]),
          { status: 200 },
        );
      },
    });
    expect(seen).toEqual(['/api/me/my/types']);
    expect(kinds.map((k) => [k.route, k.title, k.order])).toEqual([['fabric', 'Fabric shelf', 30], ['projects', 'Project', 100]]);
    expect(kinds[0]?.fields).toEqual([{ key: 'name', label: 'Name', type: 'text', required: true, options: null, helpText: null }]);
    expect(kinds[0]?.takesFiles).toBe(true);
  });
  it('is an empty list when nothing is installed, and names a sign-out or a failure', async () => {
    expect(await loadKinds({ fetch: reply([]) })).toEqual([]);
    await expect(loadKinds({ fetch: reply({}, 401) })).rejects.toMatchObject({ code: 'signed-out' });
    await expect(loadKinds({ fetch: reply({}, 500) })).rejects.toMatchObject({ code: 'server' });
    await expect(loadKinds({ fetch: async () => { throw new Error('x'); } })).rejects.toMatchObject({ code: 'network' });
    expect(kindFrom('nope')).toBeNull();
  });
});
