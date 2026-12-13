## 1.7.1 - 2026-12-13

> Requires the base SDK `langsys-js-typescript@^1.7.9`. Every Langsys SDK moves to 1.x: this release is 0.7.0's next patch, numbered 1.7.1. Nothing in the React API changes.

### Changed

- **Base SDK bumped from `^0.7.4` to `^1.7.9`.** New with the 1.x range: a string passed as a plural's count no longer renders "NaN" (`'300.4M'` shows `300.4M downloads`), though a count should still be passed as a number. A fresh install of 0.7.0 already resolved the core's 0.7.5 to 0.7.8 fixes: catalog revalidation with an `ETag`, back-off after a failed fetch on a server, one registration for a phrase rendered before and after `init()`, and plain digits for a legacy key's numbers. The base SDK's notes are on its GitHub releases page.

### Upgrading

- **If your app also depends on `langsys-js-typescript` directly** (to import the raw `writeEnabled` signal, or to call it outside React, as the README describes), move that dependency to `^1.7.9` too. A direct `^0.7.x` range can't share the 1.x copy this package now installs, so your import would reach a second copy of the core that `init()` never configured: its `writeEnabled` stays `undefined` and its `LangsysApp` is not the one the hooks read.

## 0.7.0 - 2026-11-14

> Requires the base SDK `langsys-js-typescript@^0.7.4`, which carries write gating (ticket 838), the move (`previousCategory`), the previous messages category (`messagesPreviousCategory`), `<plaintext>` among the elements that are never translated, numbers formatted for the locale inside a translation's plural or gender form, and the VAR-3 marker reader this release's transform emits for.

### Added

- **Moving content to another category (spec MOVE-1 to MOVE-5).** `<Translate>` and `<Phrase>` take `previousCategory`, and `inCategory`, `isCategoryRef`, `CategoryRef` and `CategoryMoveOptions` are re-exported for `t('Buy now', inCategory('Checkout', { previousCategory: 'Header' }))`. The binding only forwards it: the base SDK sends `previous_category` on the registration a miss triggers, keeps it out of `custom_id`, renders the previous category's translation until the new one is in the catalog, and stamps the host so hydration agrees. Verified against a local API: the four moved items came back with their own translations (`memory_translated: false`) and were not registered again after the refresh. Needs base SDK `^0.7.3`.
- **A nested `<Phrase>` or `<Translate>` that names no category takes its block's category and previous category (spec MOVE-4).** A block that holds a component renders through the core's DOM class, and a unit inside it now registers and renders under the block's `category` and `previousCategory` (a React context the block provides), on the client, in a request scope and on hydration, where it was registered with no category. A unit that names its own `category` (`''` included) takes neither and moves only with its own `previousCategory`. `category` is now absent rather than `''` when a unit names none; a unit outside any block still has none. `inCategory`, `isCategoryRef`, `CategoryRef` and `CategoryMoveOptions` are also exported from `langsys-js-react/server`, the same references as the main entry's.
- **Write gating (ticket 838).** Public keys are read-only; the server decides per session whether it may register content, and read-only sessions report the page URL only (never phrase content) so Langsys can visit and register from an allow-listed address.
  - **`useWriteEnabled()`** → `boolean | undefined`. Tri-state, and the states are distinct: `undefined` means authorization hasn't landed (and is the value throughout SSR), `false` means read-only, `true` means this session registers directly. Don't collapse it to a boolean or default `undefined` to `false`.
  - **`setWriteGrant(grant)`** → `Promise<void>`, also on `LangsysApp`. For login-walled apps: supply a short-lived JWT after `init()` and the session is re-authorized with an `X-Write-Grant` header. It re-authorizes rather than only storing the token.
  - **`writeGrant`** init option, inherited from the base config type. Prefer the function form — grants are short-lived and a static string expires while the app is still mounted.
  - **`WriteGrant`** type re-exported. The raw **`writeEnabled`** signal is deliberately *not* re-exported: it is the one signal that needs adapting, since it is `undefined` for the whole of a server render, and re-exporting it alongside `useWriteEnabled()` would offer a supported-looking way to defeat the hydration guard. Advanced consumers can import it from `langsys-js-typescript` directly.
- **`useNotifyNavigation(location)`** and **`notifyNavigation()`** (re-exported by reference). Content that stays mounted across a route change — a persistent layout, a header — is not re-rendered by React when only the route changes, so the SDK never learns its phrases now appear on the new page. Pass the router's location to the hook (React Router's `useLocation().key`, Next's `usePathname()`), and every mounted translated node looks itself up again at the new URL.
- **Server messages.** `resolveServerMessages(body, { key | resolver, pieces? })` and `renderServerMessage(entry, category?)` re-exported by reference, with `DEFAULT_SERVER_MESSAGE_CATEGORY` and the `ServerMessage` / `ResolveServerMessagesOptions` / `ServerMessagePieces` types; `messagesCategory` and `messagesPreviousCategory` init options inherited from the base config. Entries are read only from where the server attached them — a configured `key` or an app `resolver` — beside the framework's own error body, which is never searched or changed; `field` and `code` are the framework's own, passed through. **`useRenderServerMessage()`** renders entries in components and re-renders them when the locale changes: the translation of the entry's `template` when the catalog has one, its `message` otherwise. Works unchanged for the entries an Inertia server hands to the page after a failed form.
- **Legacy-key migration.** The core's `legacyKeys` init option (inherited from the base config) lets an app keep calling `t()` / `useT()` with its i18next, vue-i18n or plain JSON keys: a key the files hold registers and renders as its converted value, never as the key. `LegacyFormatError` and the `LegacyKeyFile` type are re-exported; `LangsysApp.Translations.setLegacyKeys` turns the mode on or off later.
- **Catalog snapshots.** `LangsysApp.loadSnapshot(snapshot, locale?)` (the core's, by reference) loads an exported catalog synchronously before the first render; the fetched catalog still replaces it. `SnapshotError` and the `CatalogSnapshot` type are re-exported.
- **Server rendering per request — `langsys-js-react/server`.** A Node-only entry over the core's request scope: `renderInRequestScope({ locale, catalog?, url?, credentials? }, render)` renders one request inside a scope of its own and returns the HTML, the seed the client hydrates from (`LangsysApp.seedCatalog`), and `close()` for after the response; `installRequestScopeStorage()` plus the core's `createRequestScope` / `scope.enter()` serve a host that cannot wrap its render. The entry loads no React and also exports `LangsysApp` and `createLocaleStore`, the same ones as the main entry, so a server process, a Next Server Component included, calls `init()` through it; a scope fetches and registers with the project and key `init()` supplies, or with its own `credentials: { projectid, key }`, so two requests for two projects in one process never share a credential. Inside a scope every hook reads that request's locale and catalog, so concurrent requests in different locales never see each other's. `RegistrationResult` and `RegistrationReason` are re-exported.
- **`<Translate>` and `<Phrase>` render through the core's block tree.** Content made of markup and text is translated as data (`renderBlock`) and rendered by React: on a server it arrives translated with its block id on the element, it hydrates without a mismatch, a locale change re-renders it, and a translation that reorders a phrase's inline elements moves your elements with their handlers; a portal stays under the element that holds it, so its events bubble there. A new `tag` moves the unit to the element it makes, on either path. Registration goes through `registerBlock`, with no DOM walk over nodes React owns; a block is registered once however blocks nest, and a block nested in one that falls back to the DOM translation stays its own, rendered and registered with its own params. `<DontTranslate>` is the host element it renders, like any other markup. Content holding any other component, `lazy`, `Suspense` or `dangerouslySetInnerHTML` renders as written and is translated after mount, with an explicit `custom_id` on the element from the first render. Such a block is keyed and registered once its content has stopped changing for 500 ms, so a `Suspense` fallback that resolves within that time never becomes a block; a fallback still showing then is registered, and when it later resolves the SDK says so in a debug notice naming both block ids.
- **Variables become placeholders at build time (`langsys-js-react/vite`, `/babel`, `/next`).** Inside `<Translate>`, `<Phrase>` and `t()` calls, an interpolated value — `{user.firstName}`, `` `${items.length}` `` — becomes a named placeholder with its value as the param, so the sentence registers once for every user and can take plural forms. Only the `t` a `useT()` call returns is rewritten, and its values join the params where `t()` reads them, in `t(text, params)` and `t(text, category, params)` alike (a second argument the build cannot see into is read when the call runs); `+` joins as JavaScript joins it; a key built in the call (its own text has no space: `errors.${code}`, `status_${status}`) is left for legacy-key mode to look up. Names come from the expression in snake_case (`first_name`, `items_count`), derived by the SDK so they match every other Langsys SDK, and never take a name the developer wrote; an expression no name can be derived from is named `value`, a second one `value_2` even when it repeats the first, and the build warns. String, number and plain template literals stay text, a fragment's content joins the text around it, and each run of text reaches React as one string, as JSX renders the source. An expression holding JSX is left as it is, and so is `{children}` that is all the text between two elements of translated text; beside text, or in a part that is not translated, it is a value. A value that is text, a number, a boolean or a date is the param (a boolean stays a boolean, which a select can branch on), a bigint is passed as its digits, `null` or `undefined` renders nothing, on React 19 a promise or a context is read as React reads one, and anything else, such as an element, a list or a function, renders in its place as React renders it. In a `<Translate>`, a value in an attribute the SDK translates (`alt`, `title`, `placeholder`, `aria-label` and the rest, a button's `value`) is a placeholder too, written into the attribute's text as JavaScript writes it, unless it also appears in the text or as a whole attribute; a value that is the whole attribute fills it as a value fills text (`null` or `undefined` with nothing), and one on an element whose opt-out or input type is an expression is left as written, and that block registers nothing. A value right after a `%` and a word (`%s{x}`) gets its placeholder in the stored form, `{x}`, so the `%s` stays text. A `<Phrase>` holding a value marker of its own has its other values marked too (one in its translated text where no marker can stand is left as written, and that phrase registers nothing), and a name such a marker carries is never given to another value. A value inside `<DontTranslate>`, an element with `translate="no"` / `data-notrans` (in a `<Translate>`, an expression value included, since it is known only at runtime; in a `<Phrase>` a value under one is a placeholder, filled either way) or code such as `<template>` is shown as written, so it stays where it is and is marked as a value (`<span data-ls-param="name">`); Langsys never stores a marked value: a block's content holds its placeholder, and a `<Phrase>` keys the whole part as one empty piece of markup. A value inside `<script>`, `<style>` or `<plaintext>` is left as written, and so is one in a part that is not translated where no marker can stand: inside `<math>` or an excluded `<svg>`, where a `<span>` draws nothing, or in `<textarea>`, `<title>` or `<option>`, which hold text only. A `<Translate>` holding one registers nothing. One line enables it: the Vite plugin, the Babel plugin, or `withLangsys(nextConfig)`, which adds it to Turbopack and webpack with Next's compiler left on. The Vite plugin and the Next loader read TypeScript's and the standard decorators, and Flow in a `.js` file, and leave a file they cannot read as written, with a build warning, so they never fail a build your compiler passes. Adds `@babel/core` as a dependency, loaded only by these build entries.
- **A value that can't be named is not registered.** Without the build transform, a value interpolated in `<Translate>` or `<Phrase>` markup splits the text around it, and the component registers nothing for that unit rather than one phrase per value — on its own render path and when it falls back to the SDK's DOM translation — and the SDK notes it once as a debug notice. Translations already in the catalog still render. In a `<Phrase>`, a value inside a part that is not translated, or inside notation such as `<math>`, doesn't count, since the phrase's key leaves that part out, so the phrase still registers. A value that is an element's only text can't be told from literal text at runtime, so that block registers the text it renders; enable the transform for those. The transform leaves a conditional as written, so a conditional inside other text registers nothing either.
- **`localeHeaders()`** re-exported: the `Accept-Language` header for the user's chosen locale, for an app's calls to its own API.
- **`<LangsysProvider seed>` for Next.js's App Router.** The root layout opens the request's scope and passes `scope.seed()` to the provider; `useT()`, `useCurrentLocale()`, `useTranslations()`, `<Translate>` and `<Phrase>` then render the request's locale on the server, and the browser hydrates from the same catalog with no mismatch. Requires the core's `scopeFromSeed`.
- **Running without credentials.** `init()` without a project id, API key or locale store leaves the client unconfigured rather than throwing: `t()` and `<Translate>` / `<Phrase>` render source text, nothing is requested or registered (a registration resolves skipped with `RegistrationReason` `'not-configured'`), and `LangsysApp.isConfigured()` reports it. The `requireCredentials` init option, inherited from the base config, fails loudly instead: `t()` throws, so a component calling it reaches its error boundary, and a block's registration rejects, left unhandled so it surfaces; a block holding a value the transform did not name only reads and never rejects. `LangsysConfigurationError` is re-exported by reference from `langsys-js-react` and `langsys-js-react/server`.
- **`interpolate` re-exported.** `interpolate(text, params, locale)` fills a string's placeholders, ICU included, where the hooks cannot run. `langsys-js-typescript` is a plain dependency of this package rather than a peer, so importing it from there resolves under npm's hoisting and fails under pnpm, Yarn PnP or `--no-hoist`.
- **E2E testbed** (`example/Testbed.tsx` + `example/e2e/write-gating.mjs`, `npm run test:e2e`) — drives a real browser against a live API and asserts on captured request payloads *and* response status.

### Fixed

- **`useWriteEnabled()` hydration safety.** It pins `getServerSnapshot` to `undefined` rather than reusing the live signal getter. React uses that snapshot for the hydration render as well as the server render, so reading the live value there makes a session whose authorization resolved before hydration render markup disagreeing with the server HTML, and React discards the subtree.

### Docs

- **Plurals and gender: write the sentence flat.** The README showed `t('{count, plural, one {# item} other {# items}}', …)` as where `t()` calls were headed. It now says never to write ICU: write the sentence with the count or the name as a `{placeholder}`, Langsys makes each language's plural and gender forms, the base language included, and `t()` renders them with the CLDR plural rules of the loaded catalog's locale. Pass `name_gender` beside `name` to choose a gender form. Numbers and dates format for the locale inside those forms as everywhere else.
- **`translationsLoadingPromise` settles when the fetch ends, on failure as well as on success, and never rejects.** On success `t()` already returns the new locale's text when it settles, and `useCurrentLocale()` follows about 100 ms later. On failure the page renders the source text, or the catalog stored for that locale, and `useCurrentLocale()` keeps naming the last locale that loaded. The README says to treat a settled promise with a matching locale as the only sign a switch worked, and that an error state needs the app's own timeout.

## 0.6.7 - 2026-08-21

### Docs

- `%key%` guidance now names the expensive consequence, not just the mechanism. A bare `{key}` in JSX is evaluated before the SDK's walker runs, so the *value* is captured as part of the phrase and **every distinct value hashes to its own content block** — a `<Translate>` around a live counter mints a catalog entry per tick while rendering correctly in the base locale throughout. Previously documented only as "interpolation silently breaks". Verified against the shipped `tokenizeElement`/`generateCustomId`. README and `<Translate>` JSDoc.
- Same gap closed in `<Phrase>`'s JSDoc, which reaches a different identity path and needed its own measurement: `<Phrase>` keys on the encoded phrase string from `encodeRichText`, not on a token array, so a substituted value becomes part of the key directly (`"Based on 0 {m0o}reviews{m0c}"` per value, versus a stable `"Based on {n} {m0o}reviews{m0c}"`). Same outcome, different mechanism. JSDoc matters more than usual here — it ships in `dist/` and is what IDE hover renders, so for anyone who never opens the README it *is* the documentation.

## 0.6.6 - 2026-08-16

### Changed

- **Base SDK bumped to `langsys-js-typescript@^0.6.5`** — adds a debug-mode warning when a locale tag isn't valid BCP 47. Relevant here because the locale you set via `useLocaleStore` / `createLocaleStore` is exactly what reaches that check. `canonicalizeLocale` still falls back to best-effort casing rather than throwing, so behavior and return values are unchanged and it's silent in production — but a typo'd tag (`'en-USA'`, `'eng'`) previously degraded to a failed catalog lookup that renders base language, which is indistinguishable from a locale that simply has no translations yet. The warning fires where that distinction still exists.

### Docs

- **README shields standardized** under the H1, matching the other Langsys SDKs. Two defects in the previous block are fixed: the license badge queried `npm/l/all-contributors` — a *different package's* license, which rendered "MIT" correctly while reporting someone else's — and four of five badges had empty link targets that navigated nowhere. Both were invisible to inspection, since a badge is checked by looking at it and neither the wrong query nor the dead link changes how the row looks.

## 0.6.5 - 2026-08-16

### Fixed (documentation)

- **`<Translate>`'s attribute-harvesting docs were wrong in two ways.** No behavior change — the SDK always did the right thing; the README under-described it. Verified against the published `langsys-js-typescript@0.6.4` bundle.
    - **The attribute list named 4 of the 15 harvested.** Missing were `label`, four more ARIA strings (`aria-placeholder`, `aria-description`, `aria-valuetext`, `aria-roledescription`), and six `data-*` validation messages. The ARIA omissions mattered most: those strings are invisible on the page, so nobody notices they *are* translated — or would notice if they weren't.
    - **"button/input `value`" over-promised.** `value` is translated on `<button>` and on `<input type="submit">` / `<input type="button">` — and no other input type. The exclusion is deliberate: `value` is translated where it's a *label* and left alone where it's *data*, so a text field's value is never rewritten. The old wording implied the SDK would mangle what a user typed.

  The line was inherited from a shared ancestor by all three framework bindings; Svelte and Vue fixed theirs before publishing, and the Vue agent flagged that this package had shipped it.

## 0.6.4 - 2026-08-16

### Fixed

- **Base SDK bumped to `langsys-js-typescript@^0.6.4` — fixes raw ICU message source rendering to the page.** Unlike the recent bumps, this one changes what your users see. When an ICU argument was missing, the base SDK fell back to the simple `{key}` interpolator, whose pattern deliberately can't match an ICU slot — so the entire construct passed through untouched:

  ```
  before: {name_gender, select, male {Bienvenido} female {Bienvenida} other {Bienvenide}} Sarah
  after:  Bienvenide Sarah
  ```

  **This is reachable without any mistake on your part**, which is why it's worth upgrading for: langsys-ai's ICU promoter can *introduce* a `select` argument the source phrase never had — a plain `%name%` / `{name}` becomes `{name_gender, select, …}` in gendered target locales. Your app can't supply `name_gender`, because it doesn't exist in the phrase you wrote and nothing tells you the translation grew one. Any React app translating into a gendered locale could hit this, through either `t()` or `<Translate params>` / `<Phrase params>`.

  Recovery is aligned with `langsys-php` so a shared catalog can't render two different sentences: a missing `select` argument takes the `other` branch (a correct sentence — `other` is what an unknown gender should render), and a missing `plural` argument takes `other` with `#` rendered as `{count}` (nothing can be inferred for a count, so the sentence survives with a visible gap).

- **A `null` param now counts as missing rather than coercing to `0`.** Previously `{count, plural, …}` with `count: null` rendered `0 items` — identical to a genuine `count: 0`, so a failure to pass the value and an empty cart produced the same string on screen, in screenshots, and in bug reports. A real `0` still renders `0 items`; only `null` now takes the recovery path.

## 0.6.3 - 2026-08-16

### Changed

- **Base SDK bumped to `langsys-js-typescript@^0.6.3`** — fixes `<select>` option text being harvested twice by the tokenizer. Inherited; no wrapper API change.

  **What this means if you put a `<select>` inside `<Translate>`** (which this README documents as a supported pattern — `<option>` text is harvested):
    - **Content without a `<select>` is unaffected** and does not rebase.
    - **Affected blocks re-key**, because the token list feeds the `custom_id`. Migration is automatic and lookup-only: the base SDK tries the corrected id, then the 0.6.0–0.6.2 id, then the pre-0.6.0 legacy id, and always *registers* the corrected one — so the older keys only shrink and nothing loses its translations.
    - **If you render with `langsys-php` and hydrate with this SDK**, affected blocks may appear to *gain* translations after upgrading. That's expected: the ids previously diverged from PHP's and now converge on them, so blocks PHP had already translated start resolving here.

## 0.6.2 - 2026-08-16

### Changed

- **Base SDK bumped to `langsys-js-typescript@^0.6.2`** — cross-SDK exclusion fixes, inherited with no wrapper API change. `data-notrans` (langsys-php's author-facing alias for `translate="no"`) is now honored, so on SSR handoff content an author marked do-not-translate isn't harvested by whichever SDK walks the DOM first; `translate="no"` is matched case-insensitively; and phrase-marker values are trimmed to match a normalization on the PHP side.

### Fixed (documentation)

- **`<DontTranslate>` docs corrected.** The 0.2.0 entry claimed `translate="no"` and `data-ls-dont-translate` were "both already honored by the base SDK" — only the first is. Checked against every published base version from 0.1.0 through 0.6.2: `data-ls-dont-translate` appears nowhere in the SDK runtime and never has. **No behavior change and nothing to do** — the component always worked, because exclusion rests on `translate="no"`, which is honored (now case-insensitively). `data-ls-dont-translate` is a wrapper-level styling/debugging hook; it keeps being emitted so existing CSS selectors don't break, and is now documented as such in the component.

## 0.6.1 - 2026-08-15

### Changed

- **Base SDK bumped to `langsys-js-typescript@^0.6.1`** — completes the `langsys-php` SSR interop from 0.6.0. `data-langsys-phrase="false"` and `="0"` are explicit author opt-outs, but 0.6.0 matched on attribute *presence* alone, so an author who deliberately un-marked a subtree got it skipped by this SDK and un-translated by PHP too — content translated by neither. No wrapper API change; inherited through the base SDK.

## 0.6.0 - 2026-08-15

### Changed

- **Base SDK bumped to `langsys-js-typescript@^0.6.0`.** No wrapper API change; both fixes are inherited through the base SDK classes these components delegate to.
    - **`custom_id` correctness** — the base `md5` packed UTF-16 code units into byte lanes, so it only matched a real MD5 for ASCII. Non-ASCII content diverged from `langsys-php` and could rarely collide with itself. Pure-ASCII ids are byte-identical to before, so **only non-ASCII content blocks rebase**, and migration is automatic and lookup-only: the corrected id is tried first with the legacy id as fallback, and registration always writes the corrected id.
    - **SSR handoff with `langsys-php`** — the tokenizer now recognises PHP's `data-langsys-phrase` keep-together marker alongside our `data-ls-phrase`. Previously, on a DOM walked by both SDKs, ours recursed into subtrees PHP had kept whole and **split phrases at tag boundaries** — the exact failure `<Phrase>` exists to prevent.

### Internal

- `<Phrase>` now emits its marker via the base SDK's exported `PHRASE_MARKER_ATTR` instead of a hardcoded `'data-ls-phrase'` string. Rendered output is byte-identical (covered by the existing component test); this removes the chance of silent drift if the marker is ever renamed upstream.

## 0.5.0 - 2026-08-14

### Breaking (compile-time only)

- **`<Phrase params>` no longer accepts non-primitive values.** `PhraseProps.params` narrows from `Record<string, unknown>` to `Record<string, ParamPrimitive>` (`string | number | Date | boolean`), matching `<Translate params>` and `t()`. **If you pass an object, array, or function as a param value, it stops compiling** — e.g. `params={{ user: someUser }}`. That code was already rendering `[object Object]` at runtime, so this surfaces a latent bug rather than causing one, but it surfaces at build time. Pass the primitive you actually want interpolated (`params={{ name: user.name }}`). Code that *forwards* a `Record<string, unknown>` into the prop also needs its own type narrowed. Runtime behavior is unchanged.

### Changed

- **Base SDK bumped to `langsys-js-typescript@^0.5.0`**, which narrows `PhraseOptions.params` the same way and adds `undefined` to `Phrase.setParams()` (no effect here — this wrapper always passes its defaulted `{}`). 0.5.0 also documents the `Phrase` class in the base README for the first time, plus the `<Translate>` per-text-node splitting caveat and a template-literal catalog-pollution warning.

## 0.4.3 - 2026-08-08

### Changed

- **Base SDK bumped to `langsys-js-typescript@^0.4.3`** — corrects the debug diagnostic's wording to be framework-neutral (it previously hardcoded "the framework compiler (Svelte/JSX)" and the `{key}` spelling, which misdiagnosed Vue's `{{ key }}`). Behavior is unchanged; React users just get clearer text. The README's quotation of the warning elides that sentence, so no doc change was needed.

## 0.4.2 - 2026-08-08

### Changed

- **Base SDK bumped to `langsys-js-typescript@^0.4.2`** — adds a debug-mode diagnostic that catches a mistaken bare `{key}` in `<Translate>`/`<Phrase>` JSX markup: if `params` keys match no placeholder in the captured content, the SDK warns and names the fix (`write %count% instead`). Silent in production, treats ICU slots as legitimate, and only re-warns when the param key-set changes. Documented in the README `%key%` guidance. No wrapper code change — the components inherit it through the base SDK.

## 0.4.1 - 2026-07-08

### Changed

- **Base SDK bumped to `langsys-js-typescript@^0.4.1`** — adds the compile-safe `%key%` markup placeholder spelling.
- **`<Translate>` / `<Phrase>` docs now use `%count%` placeholders** instead of the `{'{count}'}` JSX escape. A bare `{key}` in JSX is a JavaScript expression React evaluates before the SDK's DOM walker sees the text, silently breaking interpolation; `%key%` passes through as literal text and the SDK normalizes it to canonical `{key}` at capture — so translators and the catalog still only ever see `{key}`, and both spellings share the same content-block id. Keys are identifier-shaped (`%[A-Za-z_][A-Za-z0-9_]*%`), so a stray `%` in prose is untouched; an unknown `%key%` renders as `{key}`. `t()` and the hooks keep `{key}` (JS strings, no collision). The prior brace-collision warning is replaced with `%key%` guidance. No wrapper API change — the normalization lives in the base SDK tokenizer the components already delegate to.

### Added

- **`example/` params demo** — a `<Translate params>` card using `%count%` with +/− buttons, showing the block re-render via `setParams` on param change.

## 0.4.0 - 2026-07-08

### Added

- **`<Translate params>`** — the React `<Translate>` component now accepts a `params?: Record<string, ParamPrimitive>` prop for `{key}` interpolation (same single-brace syntax as `t()`), mirroring the base SDK's new `TranslateOptions.params` / `Translate.setParams`. Params are applied to the resolved text of content-block nodes, translatable attributes, `<option>` text, and single-token content (untranslated fallbacks included); Number/Date values get CLDR locale formatting. Changing `params` after mount re-renders the block. Brings `<Translate>` to parity with `<Phrase>` and the Svelte wrapper.

### Changed

- **Base SDK bumped to `langsys-js-typescript@^0.4.0`** (adds `TranslateOptions.params` + `Translate.setParams`).

## 0.3.0 - 2026-07-03

### Changed

- **Base SDK bumped to `langsys-js-typescript@^0.3.0`** (CLDR compliance, matching the backend migration). No public signatures changed, but behavior did:
    - Locale identifiers are canonicalized to BCP 47 everywhere (`en-us` → `en-US` on the wire, in cache keys, and in `currentlyLoadedLocale` / `useCurrentLocale()` emissions). Lowercase input still works.
    - `detectPreferredLocale` matching is script-aware via CLDR likely-subtags (`zh-TW` matches `zh-Hant`, never falls back to `zh-Hans`) and returns canonical identifiers.
    - `{name}` interpolation now locale-formats `number` params via `Intl.NumberFormat` and `Date` params via `Intl.DateTimeFormat` (medium date style; previously ISO 8601). String values opt out. Formatting uses the catalog locale, never the host default, so SSR and client output match.
    - Style-less ICU arguments (`{n, number}`, `{d, date}`, `{t, time}`) now format instead of rendering literally.
- **`createLocaleStore` / `useLocaleStore` default is now `'en-US'`** (was `'en-us'`). If you relied on the default and compare the store value against `'en-us'`, update the comparison — or pass an explicit initial value.

### Added

- **`canonicalizeLocale(locale)`** re-export — normalize a locale identifier to canonical BCP 47 the same way the SDK does, for comparing your own values against `useCurrentLocale()` / `detectPreferredLocale()`.

## 0.2.1 - 2026-06-24

> Reconstructed from git history on 2026-08-15 — this release shipped without a changelog entry.

### Changed

- **Base SDK range bumped to `langsys-js-typescript@^0.2.2`** (from `^0.2.0`). No React wrapper API change. What that picked up:
    - *base 0.2.1* — migration off deprecated API routes (reads via `GET /translations`, writes via `POST /translatable-items` with a unified body); missing-phrase registration now chunks into batches of 200.
    - *base 0.2.2* — SSR-only fix: switching **back** to the initial/SSR locale left the previous language on screen, because every return to the initial locale skipped the store updates that rebuild the `t` signal.
    - Because `^0.2.2` also admits later 0.2.x patches, installs of this release resolve *base 0.2.3* as well — an SSR-only fix where `ready()` never settled on a seeded catalog. In this wrapper that presented as `<Translate>` / `<Phrase>` mounting but never rendering a translation on an SSR-seeded page.

### Tooling

- CI and publish workflows moved to Node 24 (`checkout@v4→v5`, `setup-node@v4→v5`), clearing the Node 20 runtime deprecation warnings.
- Corrected the npm-bundling comment in `publish.yml`: Node 24 ships npm 11.3.x, still below the 11.5.1 floor for OIDC trusted publishing.

## 0.2.0 - 2026-06-12

### Added

- **`<Phrase>`** — React component wrapping the base SDK's vanilla `Phrase` rich-text handler. Keeps a markup-bearing run as ONE translatable phrase (so a count variable stays next to the noun it pluralizes), encoding inline markup as neutral tokens and reconstituting the real framework-owned elements at render. Props: `category?`, `params?`, `tag?` (default `span`), `className?`, `children`. Brings the React SDK to parity with `langsys-js-svelte`.
- **`<DontTranslate>`** — marks a region as never-translated (renders `translate="no"` + `data-ls-dont-translate`, both already honored by the base SDK tokenizer/renderer), preserved verbatim. Props: `tag?` (default `span`), `className?`, `children`.
    > **Correction (2026-08-16):** "both already honored" was wrong — only `translate="no"` is honored by the base SDK, and `data-ls-dont-translate` never was, in any version. The component has always worked, because `translate="no"` carries it. See the 0.6.2 entry.

## 0.1.0 - 2026-06-11

Initial release. `langsys-js-react` is a thin React binding over the framework-agnostic [`langsys-js-typescript`](https://github.com/langsys/langsys-js-typescript) package — the React sibling of `langsys-js-svelte`. The base SDK owns the API client, translation lifecycle, token discovery, DOM tokenizer, and SSR-aware token strategies; this package adds only the React-native concerns.

### Added

- **`LangsysApp`** — wrapper whose `init` accepts a `Signal<string>` as `UserLocaleStore` and delegates every other method to the base SDK singleton.
- **Hooks** built on `useSyncExternalStore`:
    - `useT()` — returns the current `TFunction`; re-renders the component whenever translations or the loaded locale change. Signature `t(phrase, category?, params?)`.
    - `useCurrentLocale()` — the locale whose translations are currently loaded.
    - `useTranslations()` — the raw translation catalog.
    - `useLocaleStore(initial?)` — creates one stable user-locale `Signal<string>`, reads it reactively, and returns `[locale, setLocale, store]`.
    - `useSignal(signal)` — low-level bridge from any base-SDK `Signal<T>` to a reactive value.
- **`createLocaleStore(initial?)`** — make a user-locale store outside React (the analog of Svelte's `writable`).
- **`<Translate>`** — React component wrapping the base SDK's vanilla DOM `Translate` class via a ref + mount/destroy effect. Props: `category?`, `custom_id?`, `label?`, `tag?` (default `translate`), `className?`, `children`.
- **Raw signal re-exports** — `t` (the base SDK's `tSignal`), `currentlyLoadedLocale`, `sTranslations`, plus `createSignal`, for direct subscription outside React.
- **`{name}`-style placeholder interpolation** with compile-time-checked params via template-literal types. Allowed value types: `string | number | Date | boolean`; `Date` serializes to ISO 8601.
- **Type re-exports** sourced from `langsys-js-typescript`: `TFunction`, `TranslationParams`, `ParamPrimitive`, `ExtractParamKeys`, `ParamsFor`, `TArgs`, `Signal`, `iLangsysInitConfig` (React-flavored), `iLangsysResponse`, `iCategories`, `iTranslations`, `iContentBlock`, `iCountry`, `iCountryDialCode`, `iCountryList`, `iCurrency`, `iCurrencyList`, `iLanguageName`, `iLocaleData`, `iLocaleDefault`, `iLocaleFlat`, `iProject`.
- **`LangsysAppAPI`** re-export for direct (vanilla) API access.
- **`README-SSR.md`** documenting Next.js App Router and Pages Router usage.
- **`example/`** — a Vite playground (`npm run dev`) demonstrating `useT`, interpolation, categorization, locale switching, and `<Translate>`.

### Tooling

- Built with `tsup` (ESM + CJS + `.d.ts`), matching `langsys-js-typescript`.
- `react` (`^18 || ^19`) is a peer dependency.
- CI (`typecheck` + `test`) and trusted-publishing release workflow mirror the Langsys SDK family.
