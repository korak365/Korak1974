## What are Apify Actors?

- Actors are serverless cloud programs that can perform anything from a simple action, like filling out a web form, to a complex operation, like crawling an entire website or removing duplicates from a large dataset.
- Actors are programs packaged as Docker images, which accept a well-defined JSON input, perform an action, and optionally produce a well-defined JSON output.

### Apify Actor directory structure

```text
.actor/
├── actor.json            # Actor config: name, version, env vars, runtime settings
├── input_schema.json     # Input validation & Console form definition
├── dataset_schema.json   # Dataset schema definition
└── output_schema.json    # Specifies where an Actor stores its output
src/
└── main.js               # Actor entry point and orchestrator
storage/                  # Local storage (mirrors Cloud during development)
├── datasets/             # Output items (JSON objects)
├── key_value_stores/     # Downloaded PDFs, datasheets, CAD files stored here
└── request_queues/       # Pending crawl requests
Dockerfile                # Container image definition
AGENTS.md                 # AI agent instructions (this file)
```

## Apify CLI

### Installation

- Install Apify CLI only if it is not already installed.
- If Apify CLI is not installed, install it using the following commands:
  - macOS/Linux: `curl -fsSL https://apify.com/install-cli.sh | bash`
  - Windows: `irm https://apify.com/install-cli.ps1 | iex`

### Apify CLI Commands

```bash
# Local development
apify run                              # Run Actor locally

# Authentication & deployment
apify login                            # Authenticate account
apify push                             # Deploy to Apify platform

# Help
apify help                             # List all commands
```

## Actor-specific notes

### Output record types
The dataset contains two `recordType` values mixed together:
- `"product"` — full digital twin record with all specs, documents array, images, related products.
- `"document"` — a flat row per document link, suitable for bulk export of all discovered PDFs/CAD files.

Use the dataset views to filter:
- `overview` — product summary with doc/spec counts and flags
- `specifications` — per-product technical spec buckets (electrical, mechanical, environmental, etc.)
- `documents` — flat document rows (one row per PDF/CAD link)
- `fullTwinRecords` — complete nested digital twin objects

### Spec extraction modes
| Mode | What it extracts |
|------|-----------------|
| `standard` | `<dl>` definition lists only (fastest) |
| `deep` | DLs + HTML tables + spec/attribute divs (recommended) |
| `full` | All of the above + JSON-LD microdata + itemprop attributes |

### Document downloading
Setting `downloadDocuments: true` fetches every discovered PDF/DWG/STEP/STP file and saves it to the **Key-Value Store**. Each document's `kvStoreKey` field then references its KV entry. Files over 50 MB are skipped automatically.

### Product page detection
The `isProductPage()` function requires:
- A `<h1>` heading AND
- At least one of: spec table/dl, PDF link, JSON-LD Product schema, or part number text pattern

Pages that don't meet this threshold are crawled for links only.

### Upgrading to Playwright
Most major manufacturer sites (Siemens, ABB, Rockwell) load content via JavaScript. If you get 0 products:
1. Replace `CheerioCrawler` with `PlaywrightCrawler` in `src/main.js`
2. Change `import { CheerioCrawler ... }` to `import { PlaywrightCrawler ... }`
3. Change `requestHandler` signature: replace `$` with `page` and use Playwright selectors

## Do

- use `specExtractionMode: "deep"` (default) for most manufacturer sites
- use `specExtractionMode: "full"` when targeting sites with rich JSON-LD structured data
- set `maxDepth: 2` for large catalogues to avoid runaway crawls
- use residential proxies — manufacturer sites block datacenter IPs aggressively
- set sensible `maxProductsPerDomain` limits to control dataset size
- validate `startUrls` point to actual product or category pages
- use `downloadDocuments: true` only when you need local copies — it uses significant storage

## Don't

- do not set `downloadDocuments: true` without a storage budget — large catalogues can produce GBs of PDFs
- do not set `maxDepth > 4` without also capping `maxRequestsPerCrawl` — can produce millions of requests
- do not skip proxy configuration — manufacturer sites rate-limit and block datacenter IPs
- do not use `additionalHttpHeaders` — use `preNavigationHooks` instead
- do not hard-code manufacturer-specific selectors in the main extractor — keep them in dedicated parser functions

## Resources

- [docs.apify.com/llms.txt](https://docs.apify.com/llms.txt) - Quick reference
- [docs.apify.com/llms-full.txt](https://docs.apify.com/llms-full.txt) - Complete docs
- [crawlee.dev](https://crawlee.dev) - Crawlee documentation
- [docs.apify.com/sdk/js](https://docs.apify.com/sdk/js) - Apify JS SDK
