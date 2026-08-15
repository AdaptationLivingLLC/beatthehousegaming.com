import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const productionOrigin = "https://beatthehousegaming.com";
const failures = [];

const routes = [
  { file: "index.html", url: `${productionOrigin}/`, indexable: true },
  { file: "legal.html", url: `${productionOrigin}/legal.html`, indexable: true },
  { file: "access_bthg.html", url: `${productionOrigin}/access_bthg.html`, indexable: false },
  { file: "app.html", url: `${productionOrigin}/app.html`, indexable: false },
  { file: "beyond-luck.html", url: `${productionOrigin}/beyond-luck.html`, indexable: false },
  { file: "cleanup.html", url: `${productionOrigin}/cleanup.html`, indexable: false },
];

function assert(condition, message) {
  if (!condition) failures.push(message);
}

function attribute(tag, name) {
  return tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, "i"))?.[2] ?? "";
}

function matchingTag(html, tagName, attributeName, attributeValue) {
  return [...html.matchAll(new RegExp(`<${tagName}\\b[^>]*>`, "gi"))]
    .map((match) => match[0])
    .find((tag) => attribute(tag, attributeName).toLowerCase() === attributeValue.toLowerCase());
}

function meta(html, key, value) {
  return attribute(matchingTag(html, "meta", key, value) ?? "", "content");
}

function canonical(html) {
  return attribute(matchingTag(html, "link", "rel", "canonical") ?? "", "href");
}

function title(html) {
  return (html.match(/<title>([\s\S]*?)<\/title>/i)?.[1].trim() ?? "")
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'");
}

const htmlByFile = new Map(
  await Promise.all(routes.map(async ({ file }) => [file, await readFile(path.join(root, file), "utf8")])),
);

const topLevelHtml = (await readdir(root)).filter((file) => file.endsWith(".html")).sort();
const classifiedHtml = routes.map(({ file }) => file).sort();
assert(
  JSON.stringify(topLevelHtml) === JSON.stringify(classifiedHtml),
  `Every top-level HTML route must be classified. Found: ${topLevelHtml.join(", ")}`,
);

const titles = new Set();
const descriptions = new Set();

for (const route of routes) {
  const html = htmlByFile.get(route.file);
  const pageTitle = title(html);
  const description = meta(html, "name", "description");
  const robots = meta(html, "name", "robots").toLowerCase();

  assert(pageTitle, `${route.file}: missing title`);
  assert(description, `${route.file}: missing meta description`);

  if (route.indexable) {
    assert(pageTitle.length >= 30 && pageTitle.length <= 65, `${route.file}: title length is ${pageTitle.length}`);
    assert(description.length >= 70 && description.length <= 165, `${route.file}: description length is ${description.length}`);
    assert(!robots.includes("noindex"), `${route.file}: indexable page contains noindex`);
    assert(canonical(html) === route.url, `${route.file}: canonical must be ${route.url}`);
    assert(meta(html, "property", "og:url") === route.url, `${route.file}: og:url must match canonical`);
    assert(meta(html, "property", "og:title"), `${route.file}: missing og:title`);
    assert(meta(html, "property", "og:description"), `${route.file}: missing og:description`);
    assert(meta(html, "property", "og:image").startsWith(`${productionOrigin}/`), `${route.file}: invalid og:image`);
    assert(meta(html, "property", "og:image:width"), `${route.file}: missing og:image:width`);
    assert(meta(html, "property", "og:image:height"), `${route.file}: missing og:image:height`);
    assert(meta(html, "name", "twitter:title"), `${route.file}: missing twitter:title`);
    assert(meta(html, "name", "twitter:description"), `${route.file}: missing twitter:description`);
    assert(meta(html, "name", "twitter:image").startsWith(`${productionOrigin}/`), `${route.file}: invalid twitter:image`);
    assert(!titles.has(pageTitle), `${route.file}: duplicate indexable title`);
    assert(!descriptions.has(description), `${route.file}: duplicate indexable description`);
    titles.add(pageTitle);
    descriptions.add(description);

    for (const [index, match] of [...html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].entries()) {
      try {
        JSON.parse(match[1]);
      } catch (error) {
        failures.push(`${route.file}: JSON-LD block ${index + 1} is invalid: ${error.message}`);
      }
    }
  } else {
    assert(robots.includes("noindex"), `${route.file}: private or utility route must contain noindex`);
    assert(robots.includes("noarchive"), `${route.file}: private or utility route must contain noarchive`);
  }
}

const sitemap = await readFile(path.join(root, "sitemap.xml"), "utf8");
const sitemapUrls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
const expectedUrls = routes.filter(({ indexable }) => indexable).map(({ url }) => url);

assert(sitemap.includes('xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"'), "sitemap.xml: missing sitemap namespace");
assert(sitemap.includes('xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"'), "sitemap.xml: missing image namespace");
assert(new Set(sitemapUrls).size === sitemapUrls.length, "sitemap.xml: duplicate URLs found");
assert(
  JSON.stringify([...sitemapUrls].sort()) === JSON.stringify([...expectedUrls].sort()),
  `sitemap.xml: expected only ${expectedUrls.join(", ")}`,
);
assert(!/<(?:changefreq|priority)>/i.test(sitemap), "sitemap.xml: remove unsupported changefreq or priority signals");

for (const urlString of sitemapUrls) {
  try {
    const url = new URL(urlString);
    assert(url.protocol === "https:", `sitemap.xml: non-HTTPS URL ${urlString}`);
    assert(url.origin === productionOrigin, `sitemap.xml: wrong origin ${urlString}`);
    assert(!url.search && !url.hash, `sitemap.xml: parameter or fragment found in ${urlString}`);
  } catch {
    failures.push(`sitemap.xml: malformed URL ${urlString}`);
  }
}

for (const lastmod of [...sitemap.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((match) => match[1])) {
  assert(/^\d{4}-\d{2}-\d{2}$/.test(lastmod) && !Number.isNaN(Date.parse(lastmod)), `sitemap.xml: invalid lastmod ${lastmod}`);
}

const robots = await readFile(path.join(root, "robots.txt"), "utf8");
assert(robots.includes(`Sitemap: ${productionOrigin}/sitemap.xml`), "robots.txt: canonical sitemap declaration missing");
assert(robots.includes("Disallow: /api/"), "robots.txt: API routes must remain disallowed");

const vercelConfig = JSON.parse(await readFile(path.join(root, "vercel.json"), "utf8"));
const serializedHeaders = JSON.stringify(vercelConfig.headers);
for (const internalRoute of ["/access_bthg.html", "/app.html", "/beyond-luck.html", "/cleanup.html"]) {
  const rule = vercelConfig.headers.find(({ source }) => source === internalRoute);
  assert(
    rule?.headers?.some(({ key, value }) => key === "X-Robots-Tag" && value.includes("noindex")),
    `vercel.json: noindex header missing for ${internalRoute}`,
  );
}
assert(serializedHeaders.includes("BTHG-PROOF-BOOK-KDP.pdf"), "vercel.json: noindex header missing for proof PDF");
assert(serializedHeaders.includes("application/xml; charset=utf-8"), "vercel.json: sitemap XML content type missing");
assert(
  vercelConfig.redirects.some(({ source, destination, permanent }) => source === "/bthg.html" && destination === "/" && permanent),
  "vercel.json: legacy bthg.html redirect missing",
);

const publicText = [
  ...htmlByFile.values(),
  await readFile(path.join(root, "llms.txt"), "utf8"),
].join("\n");

for (const staleValue of ["$24.99", "bthg-order.html", "adaptationliving.com/lifesaver.html", 'href="bthg.html"', "BTHGPlayableLoGo.MP4"]) {
  assert(!publicText.includes(staleValue), `Public content still contains stale or broken reference: ${staleValue}`);
}

for (const [file, html] of htmlByFile) {
  for (const match of html.matchAll(/\b(?:href|src|poster)=["']([^"']+)["']/gi)) {
    const reference = match[1].trim();
    if (
      !reference ||
      reference.startsWith("#") ||
      reference.startsWith("//") ||
      /^[a-z][a-z\d+.-]*:/i.test(reference)
    ) continue;

    const pathname = reference.split(/[?#]/, 1)[0];
    if (!pathname || pathname === "/" || pathname.startsWith("/api/") || pathname.startsWith("/_vercel/")) continue;
    const localPath = pathname.startsWith("/") ? pathname.slice(1) : pathname;

    try {
      await readFile(path.join(root, localPath));
    } catch {
      failures.push(`${file}: local reference does not exist: ${reference}`);
    }
  }
}

if (failures.length) {
  console.error(`SEO validation failed with ${failures.length} issue(s):`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`SEO validation passed: ${routes.length} HTML routes classified, ${sitemapUrls.length} canonical URLs in sitemap, 0 duplicates.`);
}
