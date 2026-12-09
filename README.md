# Andrew Alangcao

**Software Engineer** · [Live site](https://andrewhmir.github.io/) · [GitHub](https://github.com/andrewhmir) · [LinkedIn](https://www.linkedin.com/in/andrew-alangcao/)

A one-page portfolio: a vertical profile painted with two Fernando Amorsolo
landscapes, with the work, leadership, honours and contact details laid out as
one ordinary scroll. The hero is its own sheet of paper: move the pointer
across it and the painting tears open to a third Amorsolo, then heals behind
the pointer.

![Andrew Alangcao — Software Engineer, over Amorsolo's Planting Rice](files/og-card.jpg)

## What's on the page

| Section | What you'll find |
|---|---|
| Hero | The torn-paper reveal — drag, tap or move the pointer to rip the painting open to *Fisherman at Early Dawn II*; it heals behind you |
| About | A short bio, a portrait, and links to GitHub and LinkedIn |
| Recently | Dated updates — roles, talks and firsts, newest first |
| Work | Three categories — Applications, DSH Plugins and Robotics — with three projects each |
| Leadership | Roles and organisations, with photographs |
| Honours | Awards and recognitions; entries with photographs open them |
| Contact | Email (click to copy) and the other links |

Clicking a project card opens that project's own full-screen panel. Project,
leadership and honour records all share one accessible dialog — with a video or
a photo gallery — that closes on Escape and returns focus to the card that
opened it.

## Built with

- Plain HTML, CSS and JavaScript. No framework, no bundler, no build step, and
  no package install.
- Content lives in [`js/data.js`](js/data.js); the page is rendered by
  [`js/main.js`](js/main.js).
- Two saved Amorsolo paintings supply the art, cropped per section with CSS
  `background-position`. A direction-aware scrim keeps the copy side dark while
  the far side of the painting stays bright.
- The hero is a WebGL torn-paper reveal ([`js/rip.js`](js/rip.js)) with no
  dependencies. Its canvas is a transparent overlay over the panel's own CSS
  art, so the tear only shades where it changes the picture: one under-painting
  streams in, the tear heals behind the pointer, and the CSS painting is the
  fallback whenever WebGL is unavailable. The tear follows a weighted brush with
  a little mass — it drags behind a flick, glides in when you stop — and it tears
  even when the cursor is over the masthead or the rail, because the pointer is
  captured on `window` and hit-tested against the panel. It keeps a small
  scissored draw and backs the tear's raster off if frames run long, so the hero
  stays responsive on weak GPUs.
- [Lenis](js/vendor/) is vendored locally and adds the smooth wheel glide. Touch,
  the keyboard and reduced motion stay native, and clicking a nav link scrolls
  without changing the URL.
- Newsreader and Courier Prime are vendored locally under the SIL Open Font
  License. Nothing is fetched from a third-party host at runtime.

## Run it locally

Open `index.html` directly, or serve the folder when checking video playback or
fonts:

```powershell
node tools/serve.mjs 3333
# http://127.0.0.1:3333/
```

No install and no build. `npm test` runs the static checks; a change to a CSS or
JS file needs a page refresh (there is no live reload).

## Repository layout

| Path | What's in it |
|---|---|
| `index.html` | The page shell: masthead, journey rail, mount, dialog and footer |
| `css/` | `styles.css` (all styling) and the generated `fonts.css` |
| `js/data.js` | `PORTFOLIO` — every project, role, award and news item |
| `js/main.js` | The renderer, rail, project view and shared dialog |
| `js/rip.js` | The torn-paper hero effect (WebGL, no dependencies) |
| `js/vendor/` | Lenis 1.3.26, vendored (MIT) |
| `files/` | Paintings, portrait, photographs, films, posters, fonts and favicon |
| `tests/` | The static guard and the data checks |
| `tools/` | Dev-only scripts: static server, image/font generators, validators |
| `docs/` | Component notes and the design record |

## Deploying

GitHub Pages serves the repository root from `main`: there is no pipeline and no
build, so pushing the working tree publishes it. `.nojekyll` stops Jekyll from
processing the files.

## Search visibility

The page is rendered by `js/main.js`, so a crawler sees an empty `#page` until
it runs the renderer. These files describe the page before — and without — that
pass:

| File | What it does |
|---|---|
| `robots.txt` | Allows the whole site and points at the sitemap. |
| `sitemap.xml` | The one indexable URL, the homepage. No `<lastmod>`: there is no build step, so it could only go stale. |
| `index.html`, `application/ld+json` | A `WebSite` ← `ProfilePage` → `Person` graph. `Person.sameAs` is the point: it ties this page to the LinkedIn and GitHub profiles that already answer for the name. |
| `indexnow-2026-12-08.txt` | IndexNow key for Bing. After pushing new content, ping `https://api.indexnow.org/indexnow` with this key and the URL. |

`npm test` runs `tests/seo.test.mjs`, which fails if the graph drifts from
`PORTFOLIO`, if a file disappears, or if the head's title/description/canonical
stop agreeing.

### First-run steps (owner only)

1. **Search Console** — <https://search.google.com/search-console> → *Add
   property* → *URL prefix* → `https://andrewhmir.github.io/` → *HTML tag*.
   Paste the `google-site-verification` meta tag into `index.html`'s `<head>`
   (the comment there marks the spot), push, then click *Verify*. Then submit
   `sitemap.xml` under *Sitemaps*, and use *URL inspection → Request indexing*
   for the homepage.
2. **LinkedIn** — add `https://andrewhmir.github.io/` to *Contact info →
   Website*. The LinkedIn profile already ranks for the name, so a link from it
   is the strongest crawl path this site can get.
3. **Bing Webmaster Tools** (optional) — <https://www.bing.com/webmasters>;
   import from Search Console, or submit the sitemap there.

After *Request indexing*, first indexing usually takes a few days. Check with
`site:andrewhmir.github.io`; that query returning the page is the signal that
the name-plus-portfolio query has a chance.

## Design notes

- **Two paintings, not one.** A single painting repeated down the page reads as
  wallpaper; alternating a bright field with a darker harvest gives the page a
  rhythm without a third asset.
- **A sheet of paper, briefly.** The hero can be torn open to a third painting
  and heals, so the reveal stays an invitation instead of becoming a second
  page to maintain.
- **Readability first.** Copy sits on a gradient scrim that is near-opaque on the
  text side and all but clear on the art side. Measured contrast is 8.3–9.8:1
  across section copy and 12.4:1 on the contact card.
- **One scroll, real navigation.** On desktop a journey rail tracks the section
  in the middle of the viewport and doubles as the page's progress meter. Below
  1024px it is hidden rather than shrunk onto the copy.
- **One dialog.** Project, leadership and honour records share a single modal
  with a focus trap, Escape-to-close and focus restore, instead of three
  one-off overlays.

The design record — why the page moved from a horizontal gallery to a vertical
profile, and how the scrims and rail were measured — is in
[`docs/superpowers/`](docs/superpowers/).

## Credits

- Paintings by Fernando Amorsolo y Cueto (1892–1972): *Planting Rice* (1949) and
  a 1934 harvest scene.
- *Fisherman at Early Dawn II*, the painting the hero tear reveals, is in the
  Far Eastern University Art Collection — image from the
  [FEU collection](https://www.feu.edu.ph/feu-art-collection/fisherman-at-early-dawn-ii/).
- Newsreader and Courier Prime are vendored under the SIL Open Font License 1.1;
  the licence texts are in [`files/fonts/`](files/fonts/).
- Lenis 1.3.26 is vendored under the MIT licence in [`js/vendor/`](js/vendor/).

## License

All rights reserved.
