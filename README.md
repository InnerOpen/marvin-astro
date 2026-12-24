# @inneropen/marvin-astro

Site integration for [Marvin CMS](https://github.com/inneropen) on Astro: content repositories
with static fallbacks, site chrome from collections, and payload normalization.

Two packages, two concerns:

| Package | Concern |
|---|---|
| `@inneropen/marvin-sdk` | transport — HTTP client, entries, collections, assets |
| **`@inneropen/marvin-astro`** | **site integration — repositories, chrome, normalization, and the Astro components (forms, media embeds, entry-type renderers)** |

`@inneropen/marvin-renderers-core` has been folded in here — see
[Migrating from @inneropen/marvin-renderers-core](#migrating-from-inneropenmarvin-renderers-core).

A new site wires up to a Marvin workspace by installing one package, setting three env vars, and
writing only its own transform functions.

```bash
npm install @inneropen/marvin-astro @inneropen/marvin-sdk
```

```bash
MARVIN_API_URL=https://marvin.example.com
MARVIN_SITE_CLIENT_TOKEN=site_client_…
MARVIN_WORKSPACE_SLUG=my-workspace
```

## Quick start

```ts
// src/lib/content.ts
import { createMarvinContent } from '@inneropen/marvin-astro';
import { site as staticSite, mainNav, footerNav } from '../data/site';
import { posts as staticPosts } from '../data/posts';

export const marvin = createMarvinContent({
  site: { fallback: staticSite },
  chrome: { fallback: { mainNavigation: mainNav, footerNavigation: footerNav } },
});

const CATEGORIES = ['Making', 'Materials', 'Lessons'] as const;

export const posts = marvin.repository({
  collections: ['bench-notes', 'journal', 'blog'],   // tried in order
  hydrate: true,                                      // list items lack data_json — see below
  href: (slug) => `/bench-notes/${slug}`,
  fallback: () => staticPosts,
  sort: (a, b) => Date.parse(b.date) - Date.parse(a.date),
  transform: async (entry, f) => ({
    slug: entry.slug,
    title: entry.title ?? 'Untitled',
    date: f.string('date') ?? f.publishedAt() ?? '',
    noteNumber: f.string('noteNumber'),               // data_json → metadata_json
    category: f.oneOf('category', CATEGORIES, 'Making'),
    order: f.number('order') ?? 0,
    featured: f.bool('featured'),
    bodyHtml: await f.markdown('body'),
    image: f.image({ roles: ['hero', 'featured', 'card'] }),
    icon: f.icon(),
    href: f.href,
  }),
});
```

```astro
---
// src/pages/bench-notes/index.astro
import { posts, marvin } from '../../lib/content';

const all = await posts.all();
const { site, mainNavigation } = await marvin.getSiteChrome();
---
```

`posts.all()` · `posts.bySlug(slug)` · `posts.featured()` · `posts.allFeatured()` · `posts.reset()`

`bySlug` serves from the loaded list once `all()` has resolved — no extra request per detail
page — and only fetches the entry directly when nothing is loaded yet or the slug isn't in it.

## Why `hydrate`

The collection endpoint returns `PublishedEntryListItem`: core fields, `metadata_json` and (on
current servers) `data`, but only the *slugs* of its assets and resources — no `assets[]`
placements (so no roles, no `hero-grade` image) and no `resources[]`. The single-entry endpoint
returns `PublishedEntryRead`, which has all of it.

So if a transform reads asset roles, resources, or (on an older server, whose list items lack
`data`) any schema field, `hydrate: true` is required. A hydrated list is requested with
`expand=full`, and a Marvin server that supports it returns every entry in full in that one
request (this needs `@inneropen/marvin-sdk` 4.2 or later; older SDKs drop the option). Against an
older server or SDK the list comes back as list items, and hydrating costs one more request per
entry. Items are re-read unless they're already full entries (`isFullEntry`: `assets[]`/`resources[]`
present, no `assetSlugs`) — carrying `data` isn't enough. `bySlug()` serves a detail page from the
loaded list only when that item came from a full entry; otherwise it fetches the entry.

Those per-entry requests run at most `hydrateConcurrency` at a time (default 6) rather than all at once, and
a read that fails is retried with backoff (3 attempts) before the entry is dropped, so a single
transient failure neither loses an item nor latches the backend off for the rest of the build.

```ts
createMarvinContent({ hydrateConcurrency: 4 });
```

## Field precedence

Every reader on `f` resolves `data_json` first and `metadata_json` second. An empty string counts
as absent: an entry type that declares a field the author left blank stores `""`, and without the
fall-through a legacy value that *is* set would never surface.

| | |
|---|---|
| `f.string(key)` `f.number(key)` `f.bool(key)` `f.list(key)` | scalars; `bool` reads `"true"`/`"1"`/`"yes"` |
| `f.oneOf(key, allowed, fallback)` | enum guard — replaces per-field `normalizeStatus`-style helpers |
| `f.raw(key)` `f.data()` `f.metadata()` | untyped escape hatches |
| `f.markdown(key?, { softBreaks, embeds })` | renders to HTML, with [media embeds](#media-embeds); `undefined` when there is nothing to render |
| `f.embed(key)` | the resolved embed for an `embed` field — render with `<Embed>` |
| `f.date(key)` `f.publishedAt()` | display date ("Mon DD, YYYY") / raw ISO stamp |
| `f.image(options)` `f.images(options)` `f.icon(options)` | resolved `{src, alt, focalPoint}` |
| `f.asset(options)` `f.assetByRole(...roles)` `f.assets()` | raw asset placements |
| `f.resource(options)` `f.resources(options)` | attached resources → `{name, type, role, href}` |
| `f.collections()` `f.role(collection)` `f.href` | membership and routing context |

`f.image()` checks, in order: a hand-authored `metadata_json.featuredImage`, the exact
`preferRoles` (for derived variants like a colour-graded hero), a role/usage match over the
entry's image assets, then the list item's `featuredAsset`.

> **Role matching:** `selectEntryAsset` ORs role against usage, and an absent usage criterion is
> vacuously true — so a role-only query matches the entry's *first* asset. When you mean "the
> asset whose role is exactly this", use `f.assetByRole()` / `selectAssetByRole()`.

## Site and chrome

```ts
const site = await marvin.getSite();       // identity, SEO, logo/favicon URLs — memoized
const chrome = await marvin.getSiteChrome(); // nav, footer, legal, social, inquiry — memoized
```

`getSite()` takes `logo`, `favicon` and `seo.image` as the URLs Marvin now returns (no asset
lookups). `site.brand.<name>` collects the `site_metadata_json.brand.<name>` values that are
URLs, root-relative paths or data URIs, used as-is; bare asset slugs are left out because the
publishing API no longer serves assets by slug. `brand.logo`, `brand.favicon` and `brand.seal`
win over the top-level `logo`/`favicon`/`seal`.

`getSiteChrome()` reads `main-navigation` and `footer-navigation` collections, splits
`role: 'legal'` entries into `legalLinks`, and groups the rest into footer columns. Social links
come from a `social-links` collection when the workspace has one (each entry's label, href and
optional `icon` field, in order), otherwise from the site's `social` map.

Fallbacks follow one build-time check: did the site configuration come from Marvin
(`siteLoader.online()`)? If it did, Marvin's content is final — an empty, hidden or missing
collection renders nothing, and the static `site.fallback.social` / `chrome.fallback` links are
never mixed in. Only when Marvin is down or unconfigured does the whole chrome come from the static
fallbacks. A nav entry's
route comes from an explicit `href`/`url`/`path` field if it has one, otherwise from
`resolveHref`:

```ts
resolveHref?: (entry, context) => string
```

The default prefixes the entry's own non-navigation collection: an entry in `workshop-reference`
becomes `/workshop-reference/<slug>`, an entry in no other collection becomes `/<slug>`. Override
when routes don't mirror collections.

## Media embeds

Paste a YouTube, Vimeo, Spotify, SoundCloud, Apple Music/Podcasts, Tidal or podcast link on its
own line in a markdown field and Marvin resolves it on the server. The published entry then
carries `embeds`, keyed by the URL exactly as written, each with Marvin-built `html` for the
site's embed mode and the structured fields behind it. The stored markdown never changes, so a
site that doesn't render embeds just shows the link.

**Markdown.** `f.markdown()` passes the entry's embeds automatically. A paragraph that is exactly
a URL with an `embeds` entry renders as that embed's `html`; `<url>`, `[text](url)`, a URL inside
a sentence and anything in code stay as they are. Opt a field out with `f.markdown('body',
{ embeds: false })`. Where you call the renderer yourself, pass the embeds:

```ts
import { entryEmbeds } from '@inneropen/marvin-astro';

const bodyHtml = await marvin.renderMarkdown(body, { embeds: entryEmbeds(entry) });
```

**`embed` fields.** An `embed` field's value is the provider URL; `f.embed(key)` returns its
resolved embed. Render it with `<Embed>`, which builds the player, facade or link card from the
structured fields:

```astro
---
import { Embed } from '@inneropen/marvin-astro/components';
const site = await marvin.getSite();
---
<Embed
  embed={post.video}
  mode={site.embeds?.mode}
  consentText={site.embeds?.consentText}
  frameSources={site.embeds?.frameSources}
/>
```

**The loader and CSS.** In `click_to_load` mode (Marvin's default) an embed is a facade — a
button and a plain link — and nothing loads from the provider until the visitor clicks. Put
`<EmbedLoader />` once in your layout:

```astro
---
import { EmbedLoader } from '@inneropen/marvin-astro/components';
---
<body>
  <slot />
  <EmbedLoader />
</body>
```

On click (or Enter/Space) it swaps the button for the iframe. It builds the iframe only from the
facade's `data-marvin-embed-attrs`, keeps only `src`, `title`, `allow`, `sandbox`,
`referrerpolicy`, `loading` and `style`, refuses any `src` that isn't https on a host in
`data-marvin-embed-hosts`, and never parses HTML. It also brings the base `.marvin-embed` CSS:
responsive aspect ratio for video, fixed height for audio, facade and link-card styles. The
rules have zero specificity, so any site rule wins; theme through custom properties:

```css
.marvin-embed, .marvin-embed-link {
  --marvin-embed-radius: 0;
  --marvin-embed-bg: var(--ink);
  --marvin-embed-fg: var(--paper);
  --marvin-embed-max-width: 48rem;
}
```

The full list (`--marvin-embed-aspect`, `-height`, `-margin`, `-muted`, `-border`, `-focus`, …)
is at the top of `src/components/embeds.css`. For CSS without the loader (a `direct`-mode site),
`import '@inneropen/marvin-astro/components/embeds.css'`.

**CSP.** `site.embeds.frameSources` lists every origin the site's embeds may frame. Use it for a
`frame-src` directive:

```astro
---
const site = await marvin.getSite();
const frameSrc = ["'self'", ...(site.embeds?.frameSources ?? [])].join(' ');
---
<meta http-equiv="Content-Security-Policy" content={`frame-src ${frameSrc}`} />
```

The loader script is small enough that Astro inlines it; if your CSP forbids inline scripts, hash
it or set `vite.build.assetsInlineLimit: 0` so Astro emits it as a file.

The embed types (`MarvinEmbed`, `MarvinSiteEmbeds`, …) are declared in this package, so none of
this needs a newer SDK.

## Components

`@inneropen/marvin-astro/components` ships Astro source, compiled by your site's build.

| Component | Use |
|---|---|
| `FormRenderer` | a public form from a submittable entry type's `formSchema`; unstyled, progressive-enhancement submit. Pass the published form's `metadata.captcha` as `captcha` and it shows that form's Turnstile or hCaptcha widget and sends the answer as `captchaToken` (switch the CAPTCHA on for the form in Marvin and give it the site key). `captcha` also takes Turnstile's `appearance` (`interaction-only` shows the box only to a visitor who has to do something), `theme` and `size`; the box is drawn inside Cloudflare's iframe, so those are its only looks |
| `Embed`, `LinkCard`, `EmbedLoader` | media embeds (above) |
| `PrivacyPolicy`, `CookieTable`, `ProcessorTable` | privacy & cookie policy rendering ([below](#privacy--cookies)) |
| `ConsentBanner`, `CookieSettingsLink` | cookie-consent banner and settings link ([below](#consent-banner)) |
| `EntryRenderer` | picks the renderer for an entry from its entry type's `rendering` |
| `PageRenderer`, `ArticleRenderer`, `FaqRenderer`, `NavigationRenderer` | unstyled, semantic core renderers with `data-renderer`/`data-role` hooks |

Page and Article render the markdown body (with embeds); pass `renderMarkdown={marvin.renderMarkdown}`
to use your site's markdown options.

The registry and logic: `getRenderer`, `astroRegistry`, `coreRendererPackage` from
`@inneropen/marvin-astro/components` (or `/components/registry`), and the framework-agnostic
helpers — `resolveRendererName`, `resolveRendererConfig`, `extractBody`, `extractField`,
`getFeaturedAsset`, `createRegistry`, `createPackageRegistry`, `createRendererPackage`,
`validateRenderers`, … — from `@inneropen/marvin-astro/renderers`.

Build-time check that every rendered entry type has a renderer:

```js
// astro.config.mjs
import { marvinIntegration } from '@inneropen/marvin-astro/components/integration';
import { astroRegistry } from '@inneropen/marvin-astro/components/registry';

export default defineConfig({
  integrations: [marvinIntegration({ registry: astroRegistry })],
});
```

Options: `registry` (required), `apiUrl`, `siteToken` (default to the `MARVIN_*` env vars),
`strict` (throw instead of warn), `ignore` (entry-type slugs to skip).

Marvin's system entry types name their renderer package `@inneropen/marvin-renderers-core`; the
core renderers still answer to that name (and to `@inneropen/marvin-astro`).

## Privacy & cookies

Marvin keeps the facts a privacy/cookie policy needs (`site.privacy`: the controller, processors and
the cookies/storage the site sets). `site.privacy` is read tolerantly (typed field or
`metadata.privacy`, camelCase or snake_case), so it needs no SDK bump; it is `undefined` until a
workspace configures it. Not legal advice: you decide the text and the classification.

```astro
---
import { PrivacyPolicy } from '@inneropen/marvin-astro/components';
const site = await marvin.getSite();
const entry = await policies.bySlug('privacy'); // your policy entry (prose)
---
<PrivacyPolicy privacy={site.privacy} headingLevel={2}>
  <Fragment set:html={entry.bodyHtml} />
</PrivacyPolicy>
```

| Component | Renders |
|---|---|
| `PrivacyPolicy` | the entry prose (default slot), controller block, processors, cookies, "Last reviewed" |
| `CookieTable` | `cookies`, one table per category (`category` narrows it); adds the `marvin-consent` storage row as necessary when a banner is required (`includeConsentEntry={false}` to skip) |
| `ProcessorTable` | `processors`: region, transfer basis, DPA/privacy links (http(s) only) |

All server-rendered with zero JavaScript. Styling is `privacy.css`: zero-specificity `:where()` rules
you override freely, themed with `--marvin-privacy-gap | -border | -head-bg | -muted | -pad`; tables
stack below 600px. Every string has a neutral English default; pass `labels={{ ... }}` to change it.

`sitePrivacy(raw)` and `consentVersion(privacy)` are exported from the package root. The version is
a hash of the sorted non-necessary `category|name|provider` triples, so rewording a purpose or
moving `lastReviewed` never re-asks, while adding, removing or re-categorising a cookie does.

### Consent banner

`<ConsentBanner>` asks only when it has to. It renders **nothing, and ships no script or CSS**, unless
`site.privacy.bannerRequired` (at least one listed cookie/storage entry is not `necessary`), so a site
with no optional cookies carries zero banner bytes.

```astro
---
// src/layouts/BaseLayout.astro
import { ConsentBanner, CookieSettingsLink } from '@inneropen/marvin-astro/components';
const site = await marvin.getSite();
---
<html>
  <body>
    <ConsentBanner privacy={site.privacy} policyHref="/privacy" />
    <main>...</main>
    <footer>
      <CookieSettingsLink href="/privacy" privacy={site.privacy} />
    </footer>
  </body>
</html>
```

- **Fail closed.** The markup is `hidden` and the runtime reveals it only when the visitor has no valid
  choice; without JavaScript there is no dead banner and nothing optional loads. The link in
  `<CookieSettingsLink>` is a real link to your policy page; with JavaScript it opens the dialog.
- **Equal choices.** Accept all and Reject all share one class and size; Customise opens a native
  `<dialog>` with one unticked checkbox per category listed in `site.privacy.cookies`. A non-modal bottom
  bar, no focus stealing; after a choice focus moves to `<main>`, and the dialog returns it to its opener.
- **Remembered for 6 months**, refusals too (`maxAgeDays`, default 180), in
  `localStorage['marvin-consent']`. The choice is bound to `consentVersion(privacy)`: adding, removing or
  re-categorising an optional cookie asks everyone again; rewording does not. `consent.version` in
  Marvin's privacy block is a manual re-ask bump. Safari caps script-written storage at 7 days without
  interaction, so some visitors are asked sooner.
- **Disclosure.** `marvin-consent` is listed automatically by `<CookieTable>` / `<PrivacyPolicy>`.

Gate optional scripts and markup so they ship inert and run only after consent:

```html
<script type="text/plain" data-consent="analytics" data-src="https://stats.example/script.js" defer></script>
<script type="text/plain" data-consent="analytics">window.track?.();</script>
<template data-consent="marketing"><iframe src="https://ads.example/widget"></iframe></template>
```

`data-consent` takes one or more categories (`preferences`, `analytics`, `marketing`; all must be
allowed). Other attributes on the script are copied over, `data-type="module"` restores a module type.
An unknown category never runs. A site whose `bannerRequired` is false never activates anything, so a
gated script with no matching entry in Marvin stays inert; a dev build logs a console warning for that.
Prefer `data-src` over inline code if you use a CSP (inline gated code needs a hash or `unsafe-inline`).

```ts
window.marvinConsent.get();            // { v, version, choices, at } | null while undecided
window.marvinConsent.has('analytics'); // 'necessary' is always true
window.marvinConsent.set({ analytics: true });
window.marvinConsent.open();           // the Customise dialog
document.addEventListener('marvin:consent', (e) => e.detail); // { choices, version, initial }
```

`marvin:consent` fires on load when a valid choice exists (`initial: true`, after the page's module
scripts have run, so late listeners see it) and on every change. Withdrawing a category deletes the
site's listed first-party cookies for it (a trailing `*` is a prefix: `_ga*`; the host and its parent
domains) and reloads the page so nothing keeps running.

**Embeds** stay click-to-load: the click on a facade is the visitor's consent, and they do not make
`bannerRequired` true. Opt in to auto-loading them after a category is allowed with
`<ConsentBanner embeds="marketing" ... />` (off by default; needs `<EmbedLoader />`).

Text defaults to neutral English: override per site with `labels={{ title, body, acceptAll, rejectAll,
customise, save, settingsLink, policyLink, dialogTitle, dialogBody, categories, categoryDescriptions }}`.
Theme with `--marvin-consent-bg | -fg | -accent | -radius | -font | -shadow | -z` (zero-specificity
`consent.css`; dark mode follows `prefers-color-scheme`). No consent log is kept anywhere.

`consent.css` is inlined as a `<style>` next to the banner markup, and the runtime `<script>` is only
emitted with it, so a page without a banner carries neither (Astro 5 ships a component's `<script>` only
where it renders but ships imported stylesheets wherever the component is merely imported, hence the
inline style). Under a CSP without `style-src 'unsafe-inline'`, pass `inlineStyles={false}` and import
`@inneropen/marvin-astro/components/consent.css` yourself. Check your build output on other Astro versions.

## Migrating from @inneropen/marvin-renderers-core

The components and logic moved here with their names unchanged. Swap the import paths, then
remove `@inneropen/marvin-renderers-core` from `package.json`:

| Before (`@inneropen/marvin-renderers-core…`) | After (`@inneropen/marvin-astro…`) |
|---|---|
| `/astro` | `/components` |
| `/astro/registry` | `/components/registry` |
| `/astro/integration` | `/components/integration` |
| `/astro/renderers/PageRenderer.astro` (etc.) | `/components/renderers/PageRenderer.astro` |
| `/logic` | `/renderers` |

```diff
-import { FormRenderer } from '@inneropen/marvin-renderers-core/astro';
+import { FormRenderer } from '@inneropen/marvin-astro/components';
```

Behaviour changes: Page/Article now render the body as markdown instead of injecting it raw, and
`EntryRenderer` renders core entry types without a custom registry (it silently rendered only
its slot before).

## Deploy builds: require the backend

A deploy build should never publish the static fallbacks over a live site. With `requireBackend` on, the first network
failure, a rejected site token (401/403: expired, revoked or missing a permission) or missing configuration throws `MarvinUnavailableError` instead of falling back, so the build fails and the
host (Cloudflare Pages, Netlify…) keeps serving the last good deployment. Application errors (a 404 on one entry) are
handled as usual.

```ts
createMarvinContent({ requireBackend: process.env.CF_PAGES === '1' }); // or MARVIN_REQUIRE_BACKEND=true
```

Leave it off for local development and previews that should still build offline.

## The failure latch

A static build asks for content once per path. When the backend is down that means N failed
requests with N timeouts. The latch trips on the first *network* failure — not a 404, which says
nothing about the next entry — and short-circuits the rest.

It expires after `retryAfterMs`, so a dev server recovers on its own when the backend comes back
instead of serving stale static data until someone restarts it. Defaults: **30s in dev**,
**`Infinity` in production**, since a build should fail fast and consistently rather than
half-succeed with some pages live and some static.

```ts
createMarvinContent({ retryAfterMs: 5_000 });
marvin.backend.isLatched();
marvin.backend.clearLatch();
```

## SEO head (optional)

`SeoHead` ships behind its own export path (as do the [components](#components)), so the core
package stays pure TypeScript and Astro stays an optional peer dependency.

```astro
---
import { SeoHead } from '@inneropen/marvin-astro/astro';
import { marvin } from '../lib/content';

const { seo } = await marvin.getSite();
---
<head>
  <SeoHead {seo} pageTitle="Bench Notes" pageType="article" />
</head>
```

It emits title, description, robots, canonical, Open Graph, Twitter and search-engine
verification tags. No styling, no site coupling.

## Sign-in for the people who use the site (Marvin Site users)

`@inneropen/marvin-astro/site-users` is the one piece of server a site needs to let people sign in through Marvin's Site users: plain Fetch API handlers (`Request` in, `Response` out) that run in a Cloudflare Pages Function, an Astro endpoint, or anything else that speaks Fetch. They hold the site's API client (the `marvin_sk_` token with the Site Sign-in permission, never sent to a browser), swap the one-time code Marvin sends back after a sign-in for a session, keep it in an HttpOnly cookie, and pass the person's own calls on to Marvin. A site can sign people in with its own form (`passwordSignIn`: works for site accounts and for the workspace's team members) or send them to Marvin's hosted sign-in page and take the sign-in over when they come back (`signIn` and `callback`: site accounts only, and the site's address must be set in Marvin under Settings > Site users, because that is the only place Marvin sends a sign-in back to). With no site address set, invitation and reset emails link to Marvin's own pages, so a site can start with only `passwordSignIn`.

Four small entry points, so a site holds only one-line wrappers:

| Import | What it is |
|---|---|
| `@inneropen/marvin-astro/site-users` | `createSiteUsers(config)`: the Fetch handlers (`passwordSignIn`, `signIn`, `callback`, `passOn`, `signOut`, `me`, `proxy`) and `siteUsersConfigFromEnv`. |
| `@inneropen/marvin-astro/site-users/pages` | `pagesFunctions()`: the same handlers as Cloudflare Pages Functions, configured from the Pages environment; a site that has not set it up answers 503 with a plain message. |
| `@inneropen/marvin-astro/site-users/client` | What a page's script uses: `loadPerson()`, `signIn()`, `loadKinds()` (what the workspace lets a person keep: each kind's route, title, order and fields), `createRecordsClient({ route, kind })` (list, get, remove, file, and `create`, `update`, `upload` and `removeFile` for a person's own records and files; a refusal of the data is a `RecordsError` "invalid" carrying Marvin's own sentence) and `describePerson`. All go to the site's own address; none carries a token. |
| `@inneropen/marvin-astro/site-users/dev` | `siteUsersDev()`: an Astro integration that runs the site's `functions/` from Node during `astro dev` (no Cloudflare tooling needed). |

```ts
// functions/auth/password.ts   (one line each; the same shape for sign-in, callback, sign-out, me and the proxy)
import { pagesFunctions } from '@inneropen/marvin-astro/site-users/pages';
export const onRequest = pagesFunctions({ afterSignIn: '/studio/' }).passwordSignIn;
// functions/auth/sign-out.ts     -> .signOut        (POST)
// functions/api/me/[[path]].ts   -> .proxy          (/api/me/... as the signed-in person; /api/me itself answers { signedIn, person })
// (a separate functions/api/me.ts -> .me also works locally, but on Cloudflare the catch-all answers /api/me first: one file is enough)
// functions/auth/sign-in.ts + callback.ts -> .signIn / .callback  (only for the hand-over to Marvin's hosted page)

// astro.config.mjs (local development only; the build and Pages never see it)
import { siteUsersDev } from '@inneropen/marvin-astro/site-users/dev';
export default defineConfig({ integrations: [siteUsersDev()] });

// in a page's script
import { createRecordsClient, loadKinds, loadPerson, signIn } from '@inneropen/marvin-astro/site-users/client';
const person = await loadPerson();
const kinds = await loadKinds(); // what this workspace offers, from its packages: build the tabs from this, not from assumptions
const projects = createRecordsClient({ route: kinds.find((k) => k.slug === 'project')?.route ?? 'projects' });
```

Environment: `MARVIN_API_URL`, `MARVIN_WORKSPACE_SLUG`, `MARVIN_APP_CLIENT_TOKEN` (a secret), `SITE_URL`, and optionally `MARVIN_HOSTED_SIGN_IN_URL` (the workspace's sign-in page, shown on Marvin's Site users page; only the hosted hand-over needs it, the site's own form works without). The proxy passes on only the calls a person's own pages make (`me`, `me/password`, `my/...`), only with a session, and a change only from the site's own origin; the browser never sees the session token or the API client.

### A second tool that signs the same people in (no second password)

A workspace can have another tool with its own server and address (Pattern Studio's cutter next to its site). Give it its **own** API client with the Site Sign-in permission and `app:origin` set to its address, and its own `SITE_URL`, token and `functions/` (`signIn`, `callback`, `signOut`, `proxy` as above). Then:

- On the tool, set `MARVIN_HOSTED_SIGN_IN_URL` to the **site's** hand-over page (for example `https://site.example.com/hand-over`). The tool's `signIn` sends the visitor there with `redirect` (a page of the tool) and its own `state`, and its `callback` checks the `state` and spends the code with the tool's own client.
- On the site, add `functions/hand-over.ts`: `export const onRequest = pagesFunctions().passOn;`. A person signed in to the site is sent on to the tool with a one-time code; anyone else goes to the site's sign-in page (`signInPath`, default `/sign-in/`) with `?return=` this address, so the site's sign-in page must send them back to `return` afterwards. The site's own sign-in is untouched.

Marvin only sends a code to an address an enabled client of the workspace has given as its `app:origin`.

## Exports

| Path | Contents |
|---|---|
| `@inneropen/marvin-astro` | `createMarvinContent` and every helper below it |
| `@inneropen/marvin-astro/types` | resolved types only (`ApiSite`, `ApiSeo`, `ApiSiteChrome`, …) |
| `@inneropen/marvin-astro/astro` | `SeoHead` |
| `@inneropen/marvin-astro/components` | `FormRenderer`, `Embed`, `LinkCard`, `EmbedLoader`, `PrivacyPolicy`, `CookieTable`, `ProcessorTable`, `ConsentBanner`, `CookieSettingsLink`, `EntryRenderer`, the core renderers, registry, `marvinIntegration` |
| `@inneropen/marvin-astro/components/registry` | `getRenderer`, `astroRegistry`, `coreRendererPackage` |
| `@inneropen/marvin-astro/components/integration` | `marvinIntegration` (for `astro.config.mjs`) |
| `@inneropen/marvin-astro/components/*` | individual components, `renderers/*.astro`, `embeds.css` |
| `@inneropen/marvin-astro/renderers` | renderer logic (compiled): resolve, registry, validation |

Beyond `createMarvinContent`, the pieces are usable on their own: `createBackend`,
`createFetcher`, `createRepository`, `createSiteLoader`, `createChromeLoader`,
`createFieldAccessor`, `createMarkdownRenderer`, `entryEmbeds`, `findEmbed`, `siteEmbeds`, `sitePrivacy`, `consentVersion`,
`formatDisplayDate`, `selectValuesForPage`, and the whole `normalize` surface.

## Development

```bash
npm install
npm run typecheck
npm test          # vitest, fixture-driven, no network; .astro components via Astro's Container API
npm run build     # tsup → dist/ with .d.ts
```

Fixtures under `tests/fixtures/` are captured from a live workspace rather than hand-written —
payload-shape drift is the class of bug they exist to catch.

Two live checks need a running Marvin (`MARVIN_*` in the environment):

```bash
# End-to-end wiring: env, auth, chrome, a repository, one entry.
npx vite-node examples/smoke.ts [collection-slug]

# Field-level diff against a site's existing hand-rolled integration.
npx vite-node -c examples/parity/vite.config.ts examples/parity/mashandburnco.ts
```

## License

MIT
