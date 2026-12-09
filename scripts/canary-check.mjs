#!/usr/bin/env node
/**
 * canary-check: do our patches still WORK on the canary storefront, not just fit?
 *
 * The daily gate (`lkg-gate.sh`) proves each patch's text still applies to Adobe's
 * boilerplate. It cannot tell whether the patched storefront behaves. This opens the
 * canary (a scratch Demo Builder storefront built from this repo's tested version) in
 * a browser and checks each B2B patch by what it is FOR, reporting per patch:
 * works / broken / could not check. Anything but "works" fails the run.
 *
 * Two passes:
 *   1. served: each patch's replacement text is in the file the live site serves;
 *   2. behaviour: one browser check per patch (below).
 *
 * Environment:
 *   CANARY_URL               the storefront (default: the B2B canary)
 *   CANARY_LEDGER            ledger to check (default: b2b/code-patches.json)
 *   CANARY_GHOST_PDP         a published product page whose SKU does not exist
 *   CANARY_REAL_PDP          a published product page whose SKU does (the control)
 *   CANARY_PLP               a published category page (the loading-skeleton check)
 *
 * EDS-49 in skukla/demo-builder-vscode.
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const SITE = (process.env.CANARY_URL || 'https://main--patch-canary-b2b--skukla.aem.live').replace(/\/$/, '');
const LEDGER = process.env.CANARY_LEDGER || 'b2b/code-patches.json';
const GHOST_PDP = process.env.CANARY_GHOST_PDP || '/products/ghost-check/canary-ghost-sku';
const REAL_PDP = process.env.CANARY_REAL_PDP || '/products/pulsewear-max-3/digiwristexplorer';
const PLP = process.env.CANARY_PLP || '/apparel';
const WAIT_MS = 20_000;
/** How long the storefront's GraphQL answers are held, so a loading state lasts long enough to see. */
const SLOW_MS = 3_000;

/**
 * The patches with a browser check below; any other gets the served check only.
 * `plp-search-url-after-first-result` has none of its own: it keeps Adobe's behaviour, so a
 * check of it would pass without it. The category-page check covers it instead (one history
 * entry for the page just opened).
 */
const BEHAVIOUR_CHECKED = new Set([
    'header-nav-tools-defensive',
    'aem-assets-sku-sanitization',
    'pdp-empty-data-redirect',
    'plp-search-skeleton',
    'pdp-loading-skeleton',
    'modal-links-open',
]);

const WORKS = 'works';
const BROKEN = 'broken';
const UNCHECKED = 'could not check';

/** One verdict per patch, the worst of its passes. */
const verdicts = new Map();
function record(id, verdict, detail) {
    const rank = { [WORKS]: 0, [UNCHECKED]: 1, [BROKEN]: 2 };
    const prev = verdicts.get(id);
    // A later pass at the same rank wins, so a passing browser check, not the
    // served-text check before it, is what the report says.
    if (!prev || rank[verdict] >= rank[prev.verdict]) verdicts.set(id, { verdict, detail });
}

/** Pass 1: the replacement text is in what the live site serves. */
async function checkServed(patches) {
    for (const patch of patches) {
        try {
            const res = await fetch(`${SITE}/${patch.target}`);
            if (!res.ok) {
                record(patch.id, UNCHECKED, `the site answered ${res.status} for ${patch.target}`);
                continue;
            }
            const body = await res.text();
            if (body.includes(patch.replacement)) record(patch.id, WORKS, 'served');
            else record(patch.id, BROKEN, `the live ${patch.target} does not contain the fix`);
        } catch (error) {
            record(patch.id, UNCHECKED, `could not fetch ${patch.target}: ${error.message}`);
        }
    }
}

/**
 * SELF-TEST: with CANARY_UNPATCHED=1 the browser is served Adobe's unpatched copy of
 * every patched file (at the tested commit) in place of the live one. Each behaviour
 * check must then say "broken" or "could not check": one that still says "works" is not
 * testing its patch. The served pass is skipped in this mode; it reads the live site.
 */
const UNPATCHED = process.env.CANARY_UNPATCHED === '1';
const unpatched = [];

async function loadUnpatched(ledger, patches) {
    const sha = readFileSync(ledger.lkgFile, 'utf8').trim();
    const repo = ledger.canonical.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '');
    for (const target of new Set(patches.map((p) => p.target))) {
        const res = await fetch(`https://raw.githubusercontent.com/${repo}/${sha}/${target}`);
        if (!res.ok) throw new Error(`could not read Adobe's ${target} at ${sha.slice(0, 7)}: ${res.status}`);
        unpatched.push({ target, body: await res.text() });
    }
}

/** A browser context; in self-test mode it serves the unpatched files. */
async function newContext(browser) {
    const context = await browser.newContext();
    for (const { target, body } of unpatched) {
        await context.route((url) => url.pathname === `/${target}`, (route) =>
            route.fulfill({ status: 200, contentType: 'application/javascript', body }));
    }
    return context;
}

/** Open a page and let the drop-ins settle. */
async function open(page, path) {
    await page.goto(`${SITE}${path}`, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: WAIT_MS }).catch(() => undefined);
}

/** The first `n` top-level sections of a fragment's HTML (depth-counted, not regex-matched). */
function firstSections(html, n) {
    const tag = /<\/?div\b[^>]*>/g;
    let depth = 0;
    let closed = 0;
    for (let m = tag.exec(html); m; m = tag.exec(html)) {
        depth += m[0].startsWith('</') ? -1 : 1;
        if (depth === 0 && ++closed === n) return html.slice(0, m.index + m[0].length);
    }
    return html;
}

async function checkHeader(browser) {
    const page = await (await newContext(browser)).newPage();
    // The condition the patch exists for: DA.live strips an empty tools section, so
    // the menu arrives with only brand and sections. Served that way here on purpose.
    await page.route((url) => url.pathname === '/nav.plain.html', async (route) => {
        const real = await route.fetch();
        await route.fulfill({ response: real, body: firstSections(await real.text(), 2) });
    });
    const errors = [];
    page.on('pageerror', (e) => errors.push(`${e.message} ${e.stack ?? ''}`));
    try {
        await open(page, '/');
        const decorated = await page.locator('header nav').count();
        const headerErrors = errors.filter((e) => e.includes('header'));
        if (headerErrors.length) record('header-nav-tools-defensive', BROKEN, `header threw: ${headerErrors[0].slice(0, 160)}`);
        else if (!decorated) record('header-nav-tools-defensive', BROKEN, 'the header has no nav');
        else record('header-nav-tools-defensive', WORKS, 'header renders with its tools section missing');
    } finally {
        await page.context().close();
    }
}

async function checkSkuSlash(browser) {
    const page = await (await newContext(browser)).newPage();
    try {
        await open(page, '/');
        const src = await page.evaluate(async () => {
            const m = await import('/scripts/__dropins__/tools/lib/aem/assets.js');
            const host = document.createElement('div');
            const slot = document.createElement('span');
            host.appendChild(slot);
            document.body.appendChild(host);
            m.makeAemAssetsImageSlot({
                alias: 'CANARY/SLASH-1',
                params: { width: 100, height: 100 },
                imageProps: { src: 'https://delivery-p1-e1.adobeaemcloud.com/adobe/assets/urn:aaid:aem:0/as/x.jpg', alt: 'x' },
            })(slot);
            await new Promise((r) => setTimeout(r, 300));
            return host.querySelector('img')?.getAttribute('src') ?? '';
        });
        if (src.includes('/as/CANARY-SLASH-1.')) record('aem-assets-sku-sanitization', WORKS, 'slash replaced in the image name');
        else if (src.includes('CANARY/SLASH-1')) record('aem-assets-sku-sanitization', BROKEN, `image name keeps the slash: ${src}`);
        else record('aem-assets-sku-sanitization', UNCHECKED, `unexpected image address: ${src || '(none)'}`);
    } catch (error) {
        record('aem-assets-sku-sanitization', UNCHECKED, error.message);
    } finally {
        await page.context().close();
    }
}

async function checkMissingProduct(browser) {
    const id = 'pdp-empty-data-redirect';
    const page = await (await newContext(browser)).newPage();
    try {
        await open(page, REAL_PDP);
        const control = !/notfound/.test(page.url()) && (await page.locator('.product-details').count()) > 0;
        if (!control) {
            record(id, UNCHECKED, `the control product page (${REAL_PDP}) did not render, so a redirect proves nothing`);
            return;
        }
        // The check needs this page published: a missing one takes the CDN's 404 path, never the
        // patched one, so "broken" would blame the patch. A project reset removes it (2026-11-04).
        const ghost = await fetch(`${SITE}${GHOST_PDP}`, { method: 'HEAD' });
        if (!ghost.ok) {
            record(id, UNCHECKED, `the test page is gone: ${GHOST_PDP} answered ${ghost.status}. Publish it again`);
            return;
        }
        await open(page, GHOST_PDP);
        const landed = await page.waitForURL(/notfound/, { timeout: WAIT_MS }).then(() => true).catch(() => false);
        record(id, landed ? WORKS : BROKEN, landed ? 'a missing product lands on the 404 page' : `stayed on ${page.url()}`);
    } finally {
        await page.context().close();
    }
}

/** A page whose GraphQL answers are held for SLOW_MS, so its loading state can be seen. */
async function slowPage(browser) {
    const context = await newContext(browser);
    await context.route(/graphql/i, async (route) => {
        await new Promise((resolve) => { setTimeout(resolve, SLOW_MS); });
        await route.continue().catch(() => undefined);
    });
    return context.newPage();
}

/** Whether `selector` becomes visible while the held answers are still on their way. */
function shownWhileLoading(page, selector) {
    return page.locator(selector).first().waitFor({ state: 'visible', timeout: SLOW_MS })
        .then(() => true).catch(() => false);
}

async function checkCategorySkeleton(browser) {
    const id = 'plp-search-skeleton';
    const page = await slowPage(browser);
    try {
        await page.goto(`${SITE}${PLP}`, { waitUntil: 'domcontentloaded' });
        const entries = await page.evaluate(() => window.history.length);
        const shown = await shownWhileLoading(page, '.product-list-page .search__product-list .dropin-skeleton');
        const settled = await page.waitForSelector('.search__result-info:not(:empty)', { state: 'attached', timeout: WAIT_MS })
            .then(() => true).catch(() => false);
        await page.waitForTimeout(1_000);
        const after = await page.evaluate(() => window.history.length);
        if (!settled) record(id, UNCHECKED, `the category page (${PLP}) never reported its results`);
        else if (!shown) record(id, BROKEN, 'the page stayed blank while the search loaded');
        else if (after !== entries) record(id, BROKEN, `opening the page added ${after - entries} history entries`);
        else record(id, WORKS, 'a loading skeleton shows while the search loads, then the results');
    } finally {
        await page.context().close();
    }
}

async function checkProductSkeleton(browser) {
    const id = 'pdp-loading-skeleton';
    const page = await slowPage(browser);
    try {
        await page.goto(`${SITE}${REAL_PDP}`, { waitUntil: 'domcontentloaded' });
        const shown = await shownWhileLoading(page, '.product-details-skeleton .dropin-skeleton');
        const rendered = await page.locator('.product-details .product-details__wrapper').first()
            .waitFor({ state: 'visible', timeout: WAIT_MS }).then(() => true).catch(() => false);
        const left = await page.locator('.product-details-skeleton').count();
        if (!rendered) record(id, UNCHECKED, `the product page (${REAL_PDP}) did not render`);
        else if (!shown) record(id, BROKEN, 'the page stayed blank while the product loaded');
        else if (left) record(id, BROKEN, 'the skeleton stayed after the product rendered');
        else record(id, WORKS, 'a loading skeleton shows while the product loads, then the product');
    } finally {
        await page.context().close();
    }
}

/**
 * A link to a /modals/ page opens it in a dialog, which closes and opens again. No canary page
 * has such a link, so the link is added to the home page and its page is served here.
 */
async function checkModalLink(browser) {
    const id = 'modal-links-open';
    const page = await (await newContext(browser)).newPage();
    const text = 'Canary pop-up';
    await page.route((url) => url.pathname.endsWith('/modals/canary.plain.html'), (route) =>
        route.fulfill({ status: 200, contentType: 'text/html', body: `<div><p>${text}</p></div>` }));
    try {
        await open(page, '/');
        const before = page.url();
        await page.evaluate(() => {
            const link = document.createElement('a');
            link.id = 'canary-modal-link';
            link.href = '/modals/canary';
            link.textContent = 'Open';
            document.querySelector('main').prepend(link);
        });
        // The page may be laid out so something covers the link; the handler listens on the document.
        const click = () => page.locator('#canary-modal-link').dispatchEvent('click');
        const dialog = page.locator('dialog[open]', { hasText: text });
        const opens = () => dialog.waitFor({ state: 'visible', timeout: WAIT_MS }).then(() => true).catch(() => false);
        // Twice, as a double click does: it must still open one pop-up.
        await Promise.all([click(), click()]);
        if (!await opens()) {
            record(id, BROKEN, 'clicking a link to a /modals/ page opens nothing');
            return;
        }
        await page.waitForTimeout(1_000);
        const count = await dialog.count();
        if (count !== 1) {
            record(id, BROKEN, `a double click opens ${count} pop-ups`);
            return;
        }
        await dialog.locator('.close-button').click();
        const closed = await dialog.waitFor({ state: 'detached', timeout: WAIT_MS }).then(() => true).catch(() => false);
        if (!closed) {
            record(id, BROKEN, 'the pop-up does not close');
            return;
        }
        await click();
        if (!await opens()) record(id, BROKEN, 'the pop-up does not open a second time');
        else if (page.url() !== before) record(id, BROKEN, `the click also left the page, for ${page.url()}`);
        else record(id, WORKS, 'a link to a /modals/ page opens it in a pop-up, which closes and opens again');
    } finally {
        await page.context().close();
    }
}

function report() {
    const lines = ['| Patch | Verdict | Detail |', '|---|---|---|'];
    for (const [id, { verdict, detail }] of verdicts) lines.push(`| ${id} | ${verdict} | ${detail} |`);
    const table = lines.join('\n');
    console.log(`Canary ${SITE}\n\n${table}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Patch canary: ${SITE}\n\n${table}\n`);
    }
    return [...verdicts.values()].every((v) => v.verdict === WORKS);
}

async function main() {
    const ledger = JSON.parse(readFileSync(LEDGER, 'utf8'));
    const patches = ledger.patches ?? ledger;
    if (UNPATCHED) await loadUnpatched(ledger, patches);
    else await checkServed(patches);
    const browser = await chromium.launch();
    try {
        await checkHeader(browser);
        await checkSkuSlash(browser);
        await checkMissingProduct(browser);
        await checkCategorySkeleton(browser);
        await checkProductSkeleton(browser);
        await checkModalLink(browser);
    } finally {
        await browser.close();
    }
    // A patch with no behaviour check keeps its served verdict, and says so, so a new
    // patch is noticed rather than silently passing on its text alone.
    for (const patch of patches) {
        const v = verdicts.get(patch.id);
        if (v && !BEHAVIOUR_CHECKED.has(patch.id) && v.verdict === WORKS) {
            verdicts.set(patch.id, { verdict: WORKS, detail: 'served; no behaviour check for this patch yet' });
        }
    }
    const allWork = report();
    if (!UNPATCHED) process.exit(allWork ? 0 : 1);
    // Self-test passes only when EVERY behaviour check failed without its patch.
    const blind = [...BEHAVIOUR_CHECKED].filter((id) => verdicts.get(id)?.verdict === WORKS);
    if (blind.length) {
        console.error(`These checks pass with their patch removed, so they test nothing: ${blind.join(', ')}`);
        process.exit(1);
    }
    const unproven = [...BEHAVIOUR_CHECKED].filter((id) => verdicts.get(id)?.verdict === UNCHECKED);
    if (unproven.length) console.log(`Not self-tested (could not run): ${unproven.join(', ')}`);
    console.log('Self-test passed: every check that ran fails without its patch.');
    process.exit(0);
}

main().catch((error) => {
    console.error(`canary-check could not run: ${error.stack ?? error}`);
    process.exit(2);
});
