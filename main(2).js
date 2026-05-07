// Apify SDK - toolkit for building Apify Actors (Read more at https://docs.apify.com/sdk/js/)
import { Actor, log, KeyValueStore } from 'apify';
// Crawlee - web scraping and browser automation library (Read more at https://crawlee.dev)
import { CheerioCrawler, Dataset, EnqueueStrategy } from 'crawlee';

await Actor.init();

// ─── Input ────────────────────────────────────────────────────────────────────
const {
    startUrls = [],
    manufacturers = [],
    equipmentCategories = [],
    extractDocuments = true,
    downloadDocuments = false,
    maxDepth = 3,
    maxRequestsPerCrawl = 500,
    maxProductsPerDomain = 100,
    specExtractionMode = 'deep',
    proxyConfiguration: proxyConfig,
} = (await Actor.getInput()) ?? {};

// Validate: need at least one entry point
if (startUrls.length === 0 && manufacturers.length === 0) {
    throw new Error(
        'Input validation failed: provide at least one "startUrls" entry or one "manufacturers" domain.'
    );
}

log.info('Starting Product Digital Twin Scraper', {
    startUrlCount: startUrls.length,
    manufacturers,
    equipmentCategories,
    specExtractionMode,
    extractDocuments,
    downloadDocuments,
    maxDepth,
});

// ─── Proxy ────────────────────────────────────────────────────────────────────
const proxyConfiguration = await Actor.createProxyConfiguration(proxyConfig);

// ─── Key-Value Store (for downloaded documents) ───────────────────────────────
const kvStore = await KeyValueStore.open();

// ─── Domain product counters ──────────────────────────────────────────────────
const domainCounts = {};

function getDomain(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); }
    catch { return 'unknown'; }
}

function underLimit(url) {
    const domain = getDomain(url);
    return (domainCounts[domain] ?? 0) < maxProductsPerDomain;
}

function incrementCount(url) {
    const domain = getDomain(url);
    domainCounts[domain] = (domainCounts[domain] ?? 0) + 1;
}

// ─── Document type classifier ─────────────────────────────────────────────────
const DOC_PATTERNS = {
    manual:       /manual|instruction|guide|handbook|operation|install/i,
    datasheet:    /datasheet|data.?sheet|spec.?sheet|technical.?data|td\d/i,
    cad:          /cad|dwg|dxf|step|iges|solidworks|drawing|3d.?model/i,
    certificate:  /certif|atex|ul|ce.?mark|rohs|reach|iso|iec|nema/i,
    wiring:       /wiring|schematic|diagram|circuit/i,
    software:     /software|firmware|driver|utility|tool/i,
    brochure:     /brochure|catalog|catalogue|flyer|overview/i,
};

function classifyDocument(title = '', url = '') {
    const text = `${title} ${url}`.toLowerCase();
    for (const [type, pattern] of Object.entries(DOC_PATTERNS)) {
        if (pattern.test(text)) return type;
    }
    return 'other';
}

function getDocumentFormat(url = '') {
    const ext = url.split('?')[0].split('.').pop().toLowerCase();
    const known = ['pdf', 'dwg', 'dxf', 'step', 'stp', 'iges', 'igs', 'zip', 'exe', 'doc', 'docx', 'xlsx'];
    return known.includes(ext) ? ext : 'unknown';
}

// ─── Spec categorisation keywords ─────────────────────────────────────────────
const SPEC_CATEGORIES = {
    electricalSpecs: [
        'voltage', 'current', 'power', 'watt', 'ampere', 'amp', 'volt',
        'frequency', 'hz', 'kw', 'phase', 'insulation', 'dielectric',
        'resistance', 'impedance', 'capacitance', 'inductance',
    ],
    mechanicalSpecs: [
        'torque', 'speed', 'rpm', 'force', 'pressure', 'flow', 'stroke',
        'bore', 'shaft', 'bearing', 'gear', 'ratio', 'inertia', 'load',
        'moment', 'vibration', 'noise', 'db',
    ],
    environmentalSpecs: [
        'temperature', 'humidity', 'ip rating', 'ingress', 'protection',
        'altitude', 'shock', 'dust', 'water', 'atex', 'hazardous', 'enclosure',
    ],
    performanceSpecs: [
        'efficiency', 'accuracy', 'repeatability', 'resolution', 'response',
        'bandwidth', 'throughput', 'output', 'input', 'gain', 'linearity',
    ],
    dimensions: [
        'length', 'width', 'height', 'depth', 'diameter', 'radius',
        'mounting', 'flange', 'thread', 'pitch', 'mm', 'inch', 'size',
    ],
};

function categoriseSpec(key = '', value = '') {
    const text = `${key} ${value}`.toLowerCase();
    for (const [cat, keywords] of Object.entries(SPEC_CATEGORIES)) {
        if (keywords.some(kw => text.includes(kw))) return cat;
    }
    return 'otherSpecs';
}

// ─── JSON-LD / microdata extractor ───────────────────────────────────────────
function extractStructuredData($) {
    const result = {};
    $('script[type="application/ld+json"]').each((_, el) => {
        try {
            const data = JSON.parse($(el).html() || '{}');
            const items = Array.isArray(data) ? data : [data];
            for (const item of items) {
                if (item['@type'] === 'Product' || item['@type'] === 'IndividualProduct') {
                    result.jsonLd = item;
                    break;
                }
            }
        } catch { /* malformed JSON-LD — skip */ }
    });
    // OpenGraph
    result.og = {};
    $('meta[property^="og:"]').each((_, el) => {
        const prop = $(el).attr('property')?.replace('og:', '');
        if (prop) result.og[prop] = $(el).attr('content');
    });
    return result;
}

// ─── Core spec table / dl extractor ──────────────────────────────────────────
function extractSpecTables($, mode) {
    const raw = {};

    // Definition lists  <dl><dt>Label</dt><dd>Value</dd></dl>
    $('dl').each((_, dl) => {
        const $dl = $(dl);
        $dl.find('dt').each((_, dt) => {
            const key = $(dt).text().trim().replace(/\s+/g, ' ');
            const value = $(dt).next('dd').text().trim().replace(/\s+/g, ' ');
            if (key && value) raw[key] = value;
        });
    });

    if (mode === 'standard') return raw;

    // Two-column HTML tables
    $('table').each((_, table) => {
        const rows = $(table).find('tr');
        rows.each((_, tr) => {
            const cells = $(tr).find('td, th');
            if (cells.length === 2) {
                const key = $(cells[0]).text().trim().replace(/\s+/g, ' ');
                const value = $(cells[1]).text().trim().replace(/\s+/g, ' ');
                if (key && value && key.length < 120) raw[key] = value;
            }
        });
    });

    // Key-value divs: common in manufacturer product pages
    $('[class*="spec"], [class*="attribute"], [class*="property"], [class*="technical"], [class*="feature"]').each((_, el) => {
        const $el = $(el);
        // Sibling label+value pattern
        const label = $el.find('[class*="label"], [class*="name"], [class*="key"], dt, th').first().text().trim();
        const value = $el.find('[class*="value"], [class*="data"], dd, td').first().text().trim();
        if (label && value && label.length < 120) raw[label] = value;
    });

    if (mode === 'deep') return raw;

    // full mode: also scrape meta name/itemprop microdata
    $('[itemprop]').each((_, el) => {
        const prop = $(el).attr('itemprop');
        const value = $(el).attr('content') || $(el).text().trim();
        if (prop && value) raw[`[micro] ${prop}`] = value;
    });

    return raw;
}

// ─── Bucket raw specs into categories ────────────────────────────────────────
function bucketSpecs(raw) {
    const buckets = {
        electricalSpecs: {},
        mechanicalSpecs: {},
        environmentalSpecs: {},
        performanceSpecs: {},
        dimensions: {},
        otherSpecs: {},
    };
    for (const [key, value] of Object.entries(raw)) {
        const cat = categoriseSpec(key, value);
        buckets[cat][key] = value;
    }
    return buckets;
}

// ─── Dimensions & weight extractor ───────────────────────────────────────────
function extractDimensions(raw) {
    const dimKeys = Object.keys(raw).filter(k =>
        /dimension|length|width|height|depth|size|l\s*[×x]\s*w|weight/i.test(k)
    );
    const dims = {};
    for (const k of dimKeys) dims[k] = raw[k];

    const weightEntry = Object.entries(raw).find(([k]) => /weight|mass/i.test(k));
    return { dimensions: dims, weight: weightEntry ? weightEntry[1] : null };
}

// ─── Standards / compliance extractor ────────────────────────────────────────
function extractStandards($, raw) {
    const standards = new Set();
    const stdPattern = /\b(IEC|ISO|NEMA|UL|CE|ATEX|RoHS|REACH|IP\d{2}|EN\s?\d+|CSA|CCC|UL\s?\d+|NEC|IEEE)\b[\s\d-.]*/gi;

    // From raw specs
    for (const value of Object.values(raw)) {
        const matches = String(value).match(stdPattern) || [];
        matches.forEach(m => standards.add(m.trim()));
    }

    // From page text
    const bodyText = $('body').text();
    const bodyMatches = bodyText.match(stdPattern) || [];
    bodyMatches.forEach(m => standards.add(m.trim()));

    return [...standards].filter(s => s.length > 1).slice(0, 50);
}

// ─── Materials extractor ─────────────────────────────────────────────────────
function extractMaterials(raw) {
    const matKeys = Object.keys(raw).filter(k => /material|housing|body|enclosure|seal|gasket/i.test(k));
    return matKeys.map(k => `${k}: ${raw[k]}`);
}

// ─── Document links extractor ─────────────────────────────────────────────────
function extractDocumentLinks($, baseUrl, productName, modelNumber, manufacturer) {
    const docs = [];
    const seen = new Set();

    const docExtensions = /\.(pdf|dwg|dxf|step|stp|iges|igs|zip|doc|docx|xlsx)(\?|$)/i;
    const docAnchorPattern = /manual|datasheet|document|download|guide|spec|cad|certificate|brochure|catalog|wiring|schematic|firmware|software/i;

    $('a[href]').each((_, el) => {
        const href = $(el).attr('href') || '';
        const linkText = $(el).text().trim() || $(el).attr('title') || '';
        const ariaLabel = $(el).attr('aria-label') || '';

        const isDocExt = docExtensions.test(href);
        const isDocAnchor = docAnchorPattern.test(linkText) || docAnchorPattern.test(ariaLabel) || docAnchorPattern.test(href);

        if (!isDocExt && !isDocAnchor) return;

        let fullUrl;
        try {
            fullUrl = new URL(href, baseUrl).href;
        } catch {
            return;
        }

        if (seen.has(fullUrl)) return;
        seen.add(fullUrl);

        const docType = classifyDocument(linkText || ariaLabel, href);
        const format = getDocumentFormat(fullUrl);
        const title = linkText || ariaLabel || `${docType} - ${modelNumber || productName}`;

        // Detect language from URL or link text
        const langMatch = fullUrl.match(/[/_-](en|de|fr|es|it|zh|ja|pt|nl|ru)[/_-]/i)
            || linkText.match(/\b(english|german|french|spanish|chinese|japanese)\b/i);
        const language = langMatch ? langMatch[1].toLowerCase() : 'en';

        docs.push({
            documentType: docType,
            documentTitle: title.slice(0, 200),
            documentUrl: fullUrl,
            documentLanguage: language,
            documentSizeKb: null,     // populated if downloadDocuments=true
            documentFormat: format,
            kvStoreKey: null,         // populated if downloadDocuments=true
            manufacturer,
            productName,
            modelNumber,
        });
    });

    return docs;
}

// ─── Image links extractor ────────────────────────────────────────────────────
function extractImages($, baseUrl) {
    const images = [];
    const seen = new Set();
    $('img[src], img[data-src]').each((_, el) => {
        const src = $(el).attr('src') || $(el).attr('data-src') || '';
        if (!src || src.startsWith('data:')) return;
        try {
            const fullUrl = new URL(src, baseUrl).href;
            if (!seen.has(fullUrl)) {
                seen.add(fullUrl);
                images.push({
                    url: fullUrl,
                    alt: $(el).attr('alt') || '',
                    width: $(el).attr('width') || null,
                    height: $(el).attr('height') || null,
                });
            }
        } catch { /* skip */ }
    });
    return images.slice(0, 20);
}

// ─── Related products / spare parts extractor ────────────────────────────────
function extractRelated($, baseUrl) {
    const related = [];
    const spare = [];
    const seen = new Set();

    $('[class*="related"], [class*="accessory"], [class*="spare"], [class*="replacement"], [class*="compatible"]')
        .find('a[href]')
        .each((_, el) => {
            const href = $(el).attr('href') || '';
            let fullUrl;
            try { fullUrl = new URL(href, baseUrl).href; }
            catch { return; }

            if (seen.has(fullUrl)) return;
            seen.add(fullUrl);

            const text = $(el).text().trim();
            const isSpare = /spare|replacement|part|repair/i.test($(el).closest('[class]').attr('class') || '');
            (isSpare ? spare : related).push({ name: text, url: fullUrl });
        });

    return { relatedProducts: related.slice(0, 10), replacementParts: spare.slice(0, 10) };
}

// ─── Product identity extractor ───────────────────────────────────────────────
function extractProductIdentity($, structuredData, url) {
    // Try JSON-LD first
    const ld = structuredData.jsonLd || {};
    const og = structuredData.og || {};

    const productName =
        ld.name
        || $('h1').first().text().trim()
        || og.title
        || $('title').text().trim().split('|')[0].trim()
        || 'Unknown Product';

    const modelNumber =
        ld.model
        || ld.mpn
        || $('[itemprop="model"], [itemprop="mpn"]').first().text().trim()
        || $('[class*="model"], [class*="part-number"], [id*="model"]').first().text().trim()
        || extractFromMeta($, ['model', 'mpn', 'part-number', 'sku'])
        || null;

    const partNumber =
        ld.sku
        || $('[itemprop="sku"]').first().text().trim()
        || extractFromMeta($, ['sku', 'part-number', 'catalog-number'])
        || null;

    const brand =
        (typeof ld.brand === 'string' ? ld.brand : ld.brand?.name)
        || $('[itemprop="brand"]').first().text().trim()
        || og['site_name']
        || getDomain(url).split('.')[0]
        || 'Unknown';

    const description =
        ld.description
        || og.description
        || $('meta[name="description"]').attr('content')
        || $('[class*="description"], [class*="overview"], [class*="summary"]').first().text().trim().slice(0, 1000)
        || '';

    return { productName, modelNumber, partNumber, manufacturer: brand, description };
}

function extractFromMeta($, names) {
    for (const name of names) {
        const val = $(`meta[name="${name}"], meta[property="${name}"]`).attr('content');
        if (val) return val.trim();
    }
    return null;
}

// ─── Category / subcategory guesser ──────────────────────────────────────────
function guessCategory($, url, equipmentCategories) {
    const text = (`${url} ${$('title').text()} ${$('meta[name="description"]').attr('content') || ''}`).toLowerCase();

    // Check user-provided categories first
    for (const cat of equipmentCategories) {
        if (text.includes(cat.toLowerCase())) return { category: cat, subcategory: null };
    }

    // Fallback heuristics
    const CATEGORY_MAP = [
        ['electric motor',   'Rotating Machinery'],
        ['servo',            'Rotating Machinery'],
        ['pump',             'Fluid Handling'],
        ['valve',            'Fluid Handling'],
        ['plc',              'Automation & Control'],
        ['hmi',              'Automation & Control'],
        ['vfd',              'Drives & Power'],
        ['drive',            'Drives & Power'],
        ['sensor',           'Instrumentation'],
        ['transducer',       'Instrumentation'],
        ['circuit breaker',  'Electrical Protection'],
        ['relay',            'Electrical Protection'],
        ['pneumatic',        'Pneumatics'],
        ['cylinder',         'Pneumatics'],
        ['conveyor',         'Material Handling'],
        ['robot',            'Robotics'],
    ];

    for (const [keyword, category] of CATEGORY_MAP) {
        if (text.includes(keyword)) return { category, subcategory: keyword };
    }

    return { category: 'Industrial Equipment', subcategory: null };
}

// ─── Is this URL likely a product page? ──────────────────────────────────────
function isProductPage($, url) {
    // Must have at least an H1 and either a spec table OR a document link
    const hasH1 = $('h1').length > 0;
    const hasSpecs = $('table, dl, [class*="spec"], [class*="attribute"]').length > 0;
    const hasDocLink = $('a[href$=".pdf"], a[href$=".dwg"]').length > 0;
    const hasProductSchema = $('script[type="application/ld+json"]').text().includes('"Product"');
    const hasPartNumber = /part.?number|model.?number|sku|catalog.?no/i.test($('body').text());

    // URL heuristics
    const productUrlPattern = /\/product|\/item|\/catalog|\/equipment|\/p\//i.test(url);

    return hasH1 && (hasSpecs || hasDocLink || hasProductSchema || hasPartNumber || productUrlPattern);
}

// ─── Download document to KV store ───────────────────────────────────────────
async function downloadDoc(doc, kvStore) {
    try {
        const res = await fetch(doc.documentUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ApifyBot/1.0)' },
        });
        if (!res.ok) return null;

        const contentLength = parseInt(res.headers.get('content-length') || '0', 10);
        const sizeKb = Math.round(contentLength / 1024);

        // Skip files over 50 MB
        if (sizeKb > 51200) {
            log.warning(`Skipping download — file too large: ${sizeKb} KB`, { url: doc.documentUrl });
            return null;
        }

        const buffer = Buffer.from(await res.arrayBuffer());
        const key = `doc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${doc.documentFormat}`;
        const contentType = res.headers.get('content-type') || 'application/octet-stream';
        await kvStore.setValue(key, buffer, { contentType });

        return { key, sizeKb: sizeKb || Math.round(buffer.length / 1024) };
    } catch (err) {
        log.debug(`Failed to download document: ${err.message}`, { url: doc.documentUrl });
        return null;
    }
}

// ─── Build start requests ─────────────────────────────────────────────────────
const initialRequests = [];
const seenStartUrls = new Set();

for (const entry of startUrls) {
    const url = typeof entry === 'string' ? entry : entry.url;
    if (url && !seenStartUrls.has(url)) {
        seenStartUrls.add(url);
        initialRequests.push({ url, userData: { depth: 0, isProductPage: false } });
    }
}

// Build URLs for manufacturer domains + equipment categories
for (const domain of manufacturers) {
    const base = domain.startsWith('http') ? domain : `https://www.${domain}`;
    if (!seenStartUrls.has(base)) {
        seenStartUrls.add(base);
        initialRequests.push({ url: base, userData: { depth: 0, isProductPage: false } });
    }
    for (const cat of equipmentCategories) {
        const searchUrl = `${base}/search?q=${encodeURIComponent(cat)}`;
        if (!seenStartUrls.has(searchUrl)) {
            seenStartUrls.add(searchUrl);
            initialRequests.push({ url: searchUrl, userData: { depth: 0, isProductPage: false } });
        }
    }
}

if (initialRequests.length === 0) {
    throw new Error('No start URLs could be built. Provide "startUrls" or "manufacturers".');
}

// ─── Crawl state ──────────────────────────────────────────────────────────────
const allDocumentRecords = [];

// ─── Crawler ──────────────────────────────────────────────────────────────────
const crawler = new CheerioCrawler({
    proxyConfiguration,
    maxRequestsPerCrawl,
    maxConcurrency: 5,
    requestHandlerTimeoutSecs: 90,
    navigationTimeoutSecs: 60,

    async requestHandler({ request, $, enqueueLinks, log, crawler: c }) {
        const { depth = 0 } = request.userData;
        const url = request.loadedUrl || request.url;
        const domain = getDomain(url);

        log.info(`Crawling [depth=${depth}] ${url}`);

        // ── Enqueue deeper links if under depth limit ─────────────────────────
        if (depth < maxDepth) {
            await enqueueLinks({
                strategy: EnqueueStrategy.SameDomain,
                transformRequestFunction: (req) => {
                    // Skip non-HTML, images, stylesheets, etc.
                    if (/\.(css|js|png|jpg|jpeg|gif|svg|ico|woff|ttf|mp4|webm)(\?|$)/i.test(req.url)) return false;
                    // Skip if domain product limit reached
                    if (!underLimit(req.url)) return false;
                    req.userData = { depth: depth + 1, isProductPage: false };
                    return req;
                },
            });
        }

        // ── Check if this looks like a product page ───────────────────────────
        if (!isProductPage($, url)) {
            log.debug('Not a product page, skipping data extraction', { url });
            return;
        }

        if (!underLimit(url)) {
            log.info(`Domain limit reached for ${domain}, skipping`, { url });
            return;
        }

        // ── Extract structured data ───────────────────────────────────────────
        const structuredData = extractStructuredData($);

        // ── Product identity ──────────────────────────────────────────────────
        const { productName, modelNumber, partNumber, manufacturer, description } =
            extractProductIdentity($, structuredData, url);

        // ── Raw specs ─────────────────────────────────────────────────────────
        const rawSpecs = extractSpecTables($, specExtractionMode);
        const specBuckets = bucketSpecs(rawSpecs);
        const { dimensions, weight } = extractDimensions(rawSpecs);
        const standards = extractStandards($, rawSpecs);
        const materials = extractMaterials(rawSpecs);

        // ── Category ──────────────────────────────────────────────────────────
        const { category, subcategory } = guessCategory($, url, equipmentCategories);

        // ── Documents ─────────────────────────────────────────────────────────
        let documents = [];
        if (extractDocuments) {
            documents = extractDocumentLinks($, url, productName, modelNumber, manufacturer);

            // Optionally download
            if (downloadDocuments) {
                for (const doc of documents) {
                    if (['pdf', 'dwg', 'dxf', 'step', 'stp'].includes(doc.documentFormat)) {
                        const result = await downloadDoc(doc, kvStore);
                        if (result) {
                            doc.kvStoreKey = result.key;
                            doc.documentSizeKb = result.sizeKb;
                            log.info(`Downloaded ${doc.documentType}: ${doc.documentTitle} → ${result.key}`);
                        }
                    }
                }
            }
        }

        // ── Images & related ─────────────────────────────────────────────────
        const images = extractImages($, url);
        const { relatedProducts, replacementParts } = extractRelated($, url);

        // ── Flags ─────────────────────────────────────────────────────────────
        const hasManual = documents.some(d => d.documentType === 'manual');
        const hasDatasheet = documents.some(d => d.documentType === 'datasheet');
        const hasCAD = documents.some(d => d.documentType === 'cad');
        const hasCertificates = documents.some(d => d.documentType === 'certificate');
        const specCount = Object.keys(rawSpecs).length;
        const documentCount = documents.length;

        const now = new Date().toISOString();

        // ── Full digital twin record ──────────────────────────────────────────
        const twinRecord = {
            // Identity
            manufacturer,
            productName,
            modelNumber,
            partNumber,
            category,
            subcategory,
            description,

            // Specs
            specifications: rawSpecs,
            ...specBuckets,
            dimensions,
            weight,
            materials,
            standards,

            // Documents
            documents,
            hasManual,
            hasDatasheet,
            hasCAD,
            hasCertificates,

            // Media & relationships
            images,
            relatedProducts,
            replacementParts,

            // Meta
            specCount,
            documentCount,
            sourceUrl: url,
            sourceDomain: domain,
            extractedStructuredData: specExtractionMode === 'full' ? structuredData : undefined,
            scrapedAt: now,
            recordType: 'product',
        };

        await Dataset.pushData(twinRecord);
        incrementCount(url);

        // ── Emit flat document rows for the "documents" view ──────────────────
        for (const doc of documents) {
            const docRecord = {
                ...doc,
                scrapedAt: now,
                recordType: 'document',
            };
            await Dataset.pushData(docRecord);
            allDocumentRecords.push(docRecord);
        }

        log.info(`✅ Saved digital twin: "${productName}" (${modelNumber || 'no model'}) — ${specCount} specs, ${documentCount} docs`, {
            manufacturer,
            category,
            url,
        });
    },

    async failedRequestHandler({ request, error }) {
        log.warning(`Request failed: ${request.url}`, { error: error.message });
    },
});

await crawler.run(initialRequests);

// ─── Summary ──────────────────────────────────────────────────────────────────
const totalProducts = Object.values(domainCounts).reduce((a, b) => a + b, 0);
log.info('✅ Digital Twin scrape complete!', {
    totalProductRecords: totalProducts,
    totalDocumentRecords: allDocumentRecords.length,
    domainBreakdown: domainCounts,
    documentsDownloaded: downloadDocuments
        ? allDocumentRecords.filter(d => d.kvStoreKey).length
        : 'disabled',
});

if (totalProducts === 0) {
    log.warning(
        'No product pages were identified. Tips:\n' +
        '  1. Check that startUrls point to actual product or category pages.\n' +
        '  2. Many manufacturer sites require JavaScript rendering — consider upgrading to PlaywrightCrawler.\n' +
        '  3. Increase maxDepth to allow the crawler to discover nested product pages.'
    );
}

await Actor.exit();
