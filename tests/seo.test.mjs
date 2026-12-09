/* Static guard for search visibility.
   Run: node tests/seo.test.mjs — exits non-zero on the first failed assertion.

   The page is rendered by js/main.js, so a crawler that does not run the
   renderer sees an empty #page. These are the signals that describe the page
   before (and without) that render pass: robots.txt, sitemap.xml, the head's
   title/description/canonical/robots meta, and the JSON-LD entity graph.

   The graph is hand-written in index.html rather than generated, so this guard
   is what keeps it honest: every name, title and profile URL is compared with
   PORTFOLIO in js/data.js, and the test fails on drift. */
import fs from 'node:fs';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const read = (p) => fs.readFileSync(p, 'utf8');
const SITE = 'https://andrewhmir.github.io/';
const INDEXNOW_KEY = 'indexnow-2026-12-08';

const html = read('index.html');
const robots = read('robots.txt');
const sitemap = read('sitemap.xml');
const pkg = JSON.parse(read('package.json'));
const htmlNoComments = html.replace(/<!--[\s\S]*?-->/g, '');

/* The page's own data: the graph and the no-JS fallback must agree with it. */
const ctx = {};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(read('js/data.js'), ctx);
const P = ctx.PORTFOLIO;
const GITHUB = P.social.find((s) => s.label === 'GitHub').url;
const LINKEDIN = P.social.find((s) => s.label === 'LinkedIn').url;

/* ── robots.txt ────────────────────────────────────────────────────── */

assert.match(robots, /^User-agent: \*$/m);
assert.match(robots, /^Allow: \/$/m);
assert.equal(/^Disallow: \/\s*$/m.test(robots), false, 'robots.txt must not block the site');
assert.match(robots, new RegExp('^Sitemap: ' + SITE.replace(/\./g, '\\.') + 'sitemap\\.xml$', 'm'));
console.log('ok  robots.txt: allows the whole site and points at the sitemap');

/* ── sitemap.xml ───────────────────────────────────────────────────── */

const sitemapNoComments = sitemap.replace(/<!--[\s\S]*?-->/g, '');
assert.match(sitemapNoComments, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
assert.match(sitemapNoComments, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
const locs = [...sitemapNoComments.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
assert.deepEqual(locs, [SITE], 'the sitemap lists the one indexable URL, the homepage');
// Without a build step a last-modified date could only go stale, so the sitemap
// omits it. (The comment in the file names the tag, so strip comments first.)
assert.equal(/<lastmod>/.test(sitemapNoComments), false, 'no lastmod without a build step to keep it true');
console.log('ok  sitemap.xml: exactly one absolute URL; no stale <lastmod>');

/* ── the head: title, description, canonical, robots meta ─────────── */

assert.match(htmlNoComments, /<title>Andrew Alangcao — Software Engineer \| Portfolio<\/title>/);
assert.match(htmlNoComments, new RegExp('<link rel="canonical" href="' + SITE.replace(/\./g, '\\.') + '">'));
assert.match(htmlNoComments, /<meta name="robots" content="index, follow, max-image-preview:large">/);
assert.match(htmlNoComments, new RegExp('<meta name="author" content="' + P.name + '">'));

const description = (htmlNoComments.match(/<meta name="description" content="([^"]+)">/) || [])[1] || '';
assert.ok(description.length > 0, 'the head has a meta description');
assert.ok(/portfolio/i.test(description), 'the description names the page a portfolio: ' + description);
assert.ok(description.includes(P.name), 'the description names the person: ' + description);
assert.ok(description.length <= 170, 'the description stays short enough to survive the SERP cut: ' + description.length);
// The shell must not ship the literal address (page.test.mjs also guards this);
// a description is a natural place for one to sneak in.
assert.equal(description.includes(P.email), false, 'the description leaks the email');
console.log('ok  head: name-first title with "Portfolio", canonical, index/follow robots meta, author, bounded description');

/* ── Open Graph mirrors the title and description ─────────────────── */

const ogTitle = (htmlNoComments.match(/<meta property="og:title" content="([^"]+)">/) || [])[1] || '';
const ogDesc = (htmlNoComments.match(/<meta property="og:description" content="([^"]+)">/) || [])[1] || '';
const pageTitle = (htmlNoComments.match(/<title>([^<]+)<\/title>/) || [])[1] || '';
assert.equal(ogTitle, pageTitle, 'og:title and <title> must not drift apart');
assert.equal(ogDesc, description, 'og:description and the description must not drift apart');
assert.match(htmlNoComments, /<meta property="og:url" content="https:\/\/andrewhmir\.github\.io\/">/);
assert.match(htmlNoComments, /<meta property="og:locale" content="en_US">/);
console.log('ok  Open Graph mirrors the title/description and points at the canonical URL');

/* ── the JSON-LD entity graph ─────────────────────────────────────── */

const block = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
assert.ok(block, 'the head carries one JSON-LD block');
const ld = JSON.parse(block[1]);
assert.equal(ld['@context'], 'https://schema.org');
assert.ok(Array.isArray(ld['@graph']), 'the graph is an @graph, not a bare node');

const byType = (type) => ld['@graph'].find((n) => n['@type'] === type);
const person = byType('Person');
const site = byType('WebSite');
const profile = byType('ProfilePage');
assert.ok(person, 'the graph has a Person');
assert.ok(site, 'the graph has a WebSite');
assert.ok(profile, 'the graph has a ProfilePage');

for (const node of [person, site, profile]) {
  assert.match(node['@id'], /^https:\/\/andrewhmir\.github\.io\/#/, 'every @id is an absolute fragment URL');
  assert.equal(node.url, SITE, node['@type'] + '.url is the canonical URL');
}

// The Person is the entity a searcher is looking for; its name and job title
// must be PORTFOLIO's, not a second copy that can rot.
assert.equal(person.name, P.name);
assert.equal(person.jobTitle, P.title);
assert.equal(person.mainEntityOfPage['@id'], profile['@id']);

// `sameAs` is the whole point: it ties this site to the profiles that already
// answer for the name. It must list the real profile URLs and nothing else.
for (const url of [GITHUB, LINKEDIN]) {
  assert.ok(person.sameAs.includes(url), 'sameAs is missing ' + url);
}
assert.equal(person.sameAs.some((u) => u.includes('drive.google.com')), false, 'the resume file is not a profile URL');
assert.equal(person.sameAs.some((u) => u.includes('github.io')), false, 'sameAs is for other sites, not this one');

// The image is an absolute URL of a local file; a relative path here would be
// resolved against the search result page and break.
assert.match(person.image, /^https:\/\/andrewhmir\.github\.io\/files\/[^/]+\.jpg$/);

// The page and site nodes must wire to the Person, or the graph is three
// unconnected islands and Google reads none of them as a profile.
assert.equal(profile.mainEntity['@id'], person['@id']);
assert.equal(profile.isPartOf['@id'], site['@id']);
assert.equal(site.publisher['@id'], person['@id']);
assert.equal(person.alumniOf['@type'], 'EducationalOrganization');
assert.ok(Array.isArray(person.knowsAbout) && person.knowsAbout.length > 1, 'knowsAbout lists the fields the page is about');

// No email in structured data: the contact address is deliberately obfuscated
// in the shell, and JSON-LD is the other place it could leak.
assert.equal(JSON.stringify(ld).includes(P.email), false, 'the JSON-LD leaks the email');
console.log('ok  JSON-LD: WebSite ← ProfilePage → Person graph, name/title/profile URLs mirror PORTFOLIO');

/* ── IndexNow (Bing and the engines that share its index) ─────────── */

const keyFile = read(INDEXNOW_KEY + '.txt').trim();
assert.equal(keyFile, INDEXNOW_KEY, 'the IndexNow key file must contain its own filename');
assert.match(INDEXNOW_KEY, /^[A-Za-z0-9-]{8,128}$/);
console.log('ok  IndexNow: key file exists and matches its name');

/* ── the guard is actually wired into npm test ────────────────────── */

assert.match(pkg.scripts.test, /tests\/seo\.test\.mjs/);
console.log('ok  package.json runs this guard');

console.log('\nseo guard passed');
