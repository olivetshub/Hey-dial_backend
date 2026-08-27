/**
 * Crawls a website in-process using Crawlee (PlaywrightCrawler) and returns
 * one combined, clean, print-ready PDF covering every crawled page — no
 * separate Python service required.
 *
 * Same interface as the old microservice client (crawlWebsite(url, opts)),
 * extended to also accept an array of seed URLs for sites where the
 * homepage alone can't be crawled (e.g. gated behind a location picker).
 *
 * Returns { base_url, seed_urls, pages: [{url,title,markdown,depth}], pdf,
 * page_count, truncated }. `pages[].markdown` is kept for logging/
 * debugging; `pdf` (a single Buffer covering every page) is what actually
 * gets uploaded to ElevenLabs' knowledge base.
 *
 * First run downloads a headless Chromium via Playwright — see README for
 * the one-time `npx playwright install chromium` step.
 */

import { PlaywrightCrawler, RequestQueue } from "@crawlee/playwright";
import { chromium } from "playwright";
import TurndownService from "turndown";
import { marked } from "marked";
import { randomUUID } from "crypto";

const turndown = new TurndownService({ headingStyle: "atx" });
// Images (including giant inline base64 data: URIs) are pure visual noise
// for an agent that only ever reads this back over a phone call — drop
// them instead of leaving markdown image syntax / raw data blobs in the KB.
turndown.remove("img");
turndown.addRule("dropDataUriLinks", {
  filter: (node) => node.nodeName === "A" && (node.getAttribute("href") || "").startsWith("data:"),
  replacement: () => "",
});

const HARD_MAX_PAGES = 100; // absolute ceiling regardless of what the caller asks for
const HARD_MAX_DEPTH = 5;
const OVERALL_TIMEOUT_MS = 3 * 60 * 1000; // whole-crawl safety net, independent of per-page timeouts

// A plain, readable template — deliberately not trying to mimic the source
// site's own styling (which varies wildly and is often broken once nav/
// images are stripped). Consistent typography across every business's
// knowledge base beats a pixel-accurate but inconsistent reproduction.
//
// Combines every crawled page into ONE document (with a table of contents
// and a divider between pages) rather than one PDF per page — much lighter
// on memory (a single PDF render at the end instead of one per page while
// the crawler is also juggling several browser tabs), and gives you one
// tidy knowledge base file instead of dozens.
function renderCombinedPdfHtml(siteTitle, pages) {
  const safeSiteTitle = String(siteTitle || "Website content").replace(/[<>&]/g, "");
  const toc = pages
    .map((p, i) => `<li><a href="#page-${i}">${escapeHtml(p.title || p.url)}</a></li>`)
    .join("\n");
  const sections = pages
    .map(
      (p, i) => `
    <div class="page-section" id="page-${i}">
      <h1>${escapeHtml(p.title || "Untitled page")}</h1>
      <p class="source-url">${escapeHtml(p.url)}</p>
      ${marked.parse(p.markdown || "")}
    </div>
    ${i < pages.length - 1 ? '<div class="divider"></div>' : ""}`
    )
    .join("\n");

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>${safeSiteTitle}</title>
    <style>
      body { font-family: -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; color: #1F1B1D; line-height: 1.55; font-size: 13px; }
      h1, h2, h3 { font-family: Georgia, serif; color: #111; margin-top: 1.4em; }
      h1 { font-size: 20px; border-bottom: 1px solid #ddd; padding-bottom: 6px; }
      h2 { font-size: 16px; }
      h3 { font-size: 14px; }
      a { color: #7A1F3D; }
      table { border-collapse: collapse; width: 100%; margin: 1em 0; }
      td, th { border: 1px solid #ddd; padding: 6px 8px; font-size: 12px; }
      code, pre { background: #f4f2f2; border-radius: 4px; }
      pre { padding: 10px; overflow-x: auto; }
      .source-url { font-size: 11px; color: #888; margin-top: -0.8em; word-break: break-all; }
      .divider { border-top: 2px dashed #ddd; margin: 2em 0; }
      .toc { background: #faf9f8; border: 1px solid #eee; border-radius: 6px; padding: 16px 24px; }
      .toc li { margin: 4px 0; }
    </style>
  </head>
  <body>
    <h1>${safeSiteTitle}</h1>
    <p style="color:#666">${pages.length} page${pages.length === 1 ? "" : "s"} crawled</p>
    <div class="toc"><strong>Contents</strong><ul>${toc}</ul></div>
    <div class="divider"></div>
    ${sections}
  </body>
</html>`;
}

function escapeHtml(str) {
  return String(str || "").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
}

/**
 * @param {string|string[]} seedUrls - one URL, or several to crawl from at
 *   once. Useful when a homepage is gated behind something (a location
 *   picker, a login wall, etc.) that leaves nothing to discover further
 *   pages from — seed directly with known-good inner pages instead.
 * @param {{ maxDepth?: number, maxPages?: number }} opts
 */
export async function crawlWebsite(seedUrls, { maxDepth = 2, maxPages = 30 } = {}) {
  const depthLimit = Math.min(Math.max(maxDepth, 0), HARD_MAX_DEPTH);
  const pageLimit = Math.min(Math.max(maxPages, 1), HARD_MAX_PAGES);
  const seeds = Array.isArray(seedUrls) ? seedUrls : [seedUrls];

  const pages = [];

  // Crawlee defaults to a single shared "default" request queue (backed by
  // local disk storage) for every crawl in the process. Two crawls running
  // close together then collide on that same queue and can steal/drop each
  // other's requests — one ends up with 0 requests total even though
  // nothing actually errored. Giving each crawl its own uniquely-named
  // queue isolates them completely.
  const requestQueue = await RequestQueue.open(`crawl-${randomUUID()}`);

  const crawler = new PlaywrightCrawler({
    requestQueue,
    maxRequestsPerCrawl: pageLimit,
    maxConcurrency: 2, // each open page (headless Chromium tab) uses real memory — keep this modest by default
    headless: true,
    requestHandlerTimeoutSecs: 75,
    navigationTimeoutSecs: 30,
    launchContext: { launchOptions: { headless: true, ignoreHTTPSErrors: true } },
    // Crawlee's default navigation wait ("load") waits for every single
    // resource on the page — including things like chat widgets, ad
    // trackers, and analytics beacons that on some sites never actually
    // stop, so "load" never fires and every navigation times out at 30s
    // even though the real page content rendered ages ago.
    // "domcontentloaded" fires as soon as the HTML/DOM is parsed, which is
    // all we need since we already read the DOM ourselves afterward (and
    // separately wait for network-idle for JS-rendered content below).
    preNavigationHooks: [
      async (_ctx, gotoOptions) => {
        gotoOptions.waitUntil = "domcontentloaded";
      },
    ],
    async requestHandler({ request, page, enqueueLinks, log }) {
      const depth = request.userData.depth || 0;

      // Many modern sites render their real content and nav links via
      // client-side JS *after* the "load" event Crawlee already waits for.
      // Reading the DOM immediately can catch it mid-render — nearly empty,
      // with no real links to follow. Give in-flight requests a moment to
      // settle first (non-fatal if it times out on a site with constant
      // background polling — we just proceed with whatever's rendered).
      await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});

      // Discover links to follow FIRST, while nav/footer (where most of a
      // site's internal links live) are still in the DOM. Stripping them
      // for content extraction below happens on the live page too, so
      // doing it beforehand would leave enqueueLinks with nothing to find
      // past the seed page — which is exactly why crawls previously always
      // stopped at 1 page.
      if (depth < depthLimit && pages.length < pageLimit) {
        await enqueueLinks({ strategy: "same-domain", userData: { depth: depth + 1 } });
      }

      let title = "";
      let bodyHtml = "";
      try {
        title = await page.title();
        bodyHtml = await page.evaluate(() => {
          document
            .querySelectorAll(
              "script,style,noscript,svg,nav,footer,header,form,button,iframe,[aria-hidden='true'],[role='banner'],[role='navigation']"
            )
            .forEach((el) => el.remove());
          return document.body ? document.body.innerHTML : "";
        });
      } catch (err) {
        log.warning(`Failed to extract content from ${request.url}: ${err.message}`);
        return;
      }

      const markdown = turndown
        .turndown(bodyHtml || "")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // any image markdown turndown's img rule missed
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

      if (!markdown) return;

      pages.push({ url: request.loadedUrl || request.url, title, markdown, depth });
    },
    failedRequestHandler({ request, log }, err) {
      log.warning(`Giving up on ${request.url}: ${err?.message || "unknown error"}`);
    },
  });

  let timedOut = false;
  try {
    let timeoutHandle;
    const timeout = new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        reject(new Error("timed out"));
      }, OVERALL_TIMEOUT_MS);
    });
    try {
      await Promise.race([
        crawler.run(seeds.map((url) => ({ url, userData: { depth: 0 } }))),
        timeout,
      ]);
    } finally {
      clearTimeout(timeoutHandle);
    }
  } catch (err) {
    // Timed out but already collected some pages — return what we have
    // rather than throwing away real progress.
    if (timedOut && pages.length > 0) {
      await crawler.teardown().catch(() => {});
      await requestQueue.drop().catch(() => {});
      const combinedPdf = await renderCombinedPdf(seeds[0], pages);
      return { base_url: seeds[0], seed_urls: seeds, pages, pdf: combinedPdf, page_count: pages.length, truncated: true };
    }
    if (timedOut) {
      throw new Error(
        `Crawl timed out after ${OVERALL_TIMEOUT_MS / 1000}s with no pages collected — the site may be slow, blocking automated browsers, or unreachable.`
      );
    }
    // The #1 cause of crawls failing outright (as opposed to individual
    // pages failing) is Chromium never having been downloaded for
    // Playwright — surface that as an actionable message instead of the
    // raw "browserType.launch: Executable doesn't exist at ..." stack.
    const msg = err?.message || "";
    if (/executable doesn't exist|playwright install/i.test(msg)) {
      throw new Error(
        "Chromium isn't installed for Playwright yet. In the backend folder, run: npx playwright install chromium — then try the crawl again."
      );
    }
    throw err;
  } finally {
    await crawler.teardown();
    await requestQueue.drop().catch(() => {});
  }

  const combinedPdf = await renderCombinedPdf(seeds[0], pages);

  return {
    base_url: seeds[0],
    seed_urls: seeds,
    pages,
    pdf: combinedPdf,
    page_count: pages.length,
    truncated: pages.length >= pageLimit,
  };
}

// Renders every crawled page into ONE PDF using a single dedicated browser
// page — deliberately separate from the crawler's own (possibly several,
// memory-hungry) pages, and only ever one page/one PDF render regardless of
// how many pages were crawled.
async function renderCombinedPdf(siteTitle, pages) {
  if (pages.length === 0) return null;
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(renderCombinedPdfHtml(siteTitle, pages), { waitUntil: "load" });
    return await page.pdf({
      format: "A4",
      printBackground: true,
      margin: { top: "18mm", bottom: "18mm", left: "16mm", right: "16mm" },
    });
  } finally {
    await browser.close();
  }
}