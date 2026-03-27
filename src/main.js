import { Actor } from 'apify';
import { PuppeteerCrawler, log } from 'crawlee';

const COUNTRY_DOMAINS = {
    us: 'www.indeed.com',
    uk: 'uk.indeed.com',
    ca: 'ca.indeed.com',
    au: 'au.indeed.com',
    in: 'in.indeed.com',
};

const JOBS_PER_PAGE = 15;

function randomDelay(min = 2000, max = 5000) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function cleanText(text) {
    if (!text) return '';
    return text.replace(/\s+/g, ' ').trim();
}

function detectWorkMode(text) {
    const lower = (text || '').toLowerCase();
    if (lower.includes('remote')) return 'remote';
    if (lower.includes('hybrid')) return 'hybrid';
    return 'onsite';
}

function detectJobType(text) {
    const lower = (text || '').toLowerCase();
    if (lower.includes('full-time') || lower.includes('full time')) return 'Full-time';
    if (lower.includes('part-time') || lower.includes('part time')) return 'Part-time';
    if (lower.includes('contract')) return 'Contract';
    if (lower.includes('temporary') || lower.includes('temp')) return 'Temporary';
    if (lower.includes('internship') || lower.includes('intern')) return 'Internship';
    return 'Not specified';
}

await Actor.init();

const input = await Actor.getInput() || {};
const {
    searchTerms = ['software engineer'],
    location = '',
    maxResults = 50,
    country = 'us',
} = input;

const domain = COUNTRY_DOMAINS[country] || COUNTRY_DOMAINS.us;
log.info(`Starting Indeed scraper on ${domain}`, { searchTerms, location, maxResults, country });

const proxyConfiguration = await Actor.createProxyConfiguration({
    groups: ['RESIDENTIAL'],
    countryCode: country === 'uk' ? 'GB' : country.toUpperCase(),
});

const resultsTracker = {};

const crawler = new PuppeteerCrawler({
    proxyConfiguration,
    maxConcurrency: 3,
    navigationTimeoutSecs: 90,
    requestHandlerTimeoutSecs: 120,
    maxRequestRetries: 3,

    launchContext: {
        launchOptions: {
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-blink-features=AutomationControlled',
                '--disable-infobars',
                '--window-size=1920,1080',
            ],
        },
    },

    preNavigationHooks: [
        async ({ page }) => {
            await page.evaluateOnNewDocument(() => {
                Object.defineProperty(navigator, 'webdriver', { get: () => false });
                Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
                Object.defineProperty(navigator, 'plugins', {
                    get: () => [1, 2, 3, 4, 5],
                });
                window.chrome = { runtime: {} };
            });

            await page.setUserAgent(
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
            );

            await page.setExtraHTTPHeaders({
                'Accept-Language': 'en-US,en;q=0.9',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
            });
        },
    ],

    async requestHandler({ request, page, enqueueLinks }) {
        const { searchTerm } = request.userData;
        const trackingKey = searchTerm;

        if (!resultsTracker[trackingKey]) {
            resultsTracker[trackingKey] = 0;
        }

        if (resultsTracker[trackingKey] >= maxResults) {
            log.info(`Already reached maxResults for "${searchTerm}", skipping.`);
            return;
        }

        log.info(`Processing page: ${request.url}`);

        await page.waitForSelector('body', { timeout: 30000 });
        await new Promise((r) => setTimeout(r, randomDelay(2000, 4000)));

        // Check for CAPTCHA or block page
        const pageContent = await page.content();
        if (pageContent.includes('captcha') || pageContent.includes('unusual traffic')) {
            log.warning('Possible CAPTCHA detected, retrying with new proxy...');
            throw new Error('CAPTCHA detected — will retry with different proxy');
        }

        // Extract job cards from the search results page
        const jobs = await page.evaluate(() => {
            const cards = document.querySelectorAll(
                '.job_seen_beacon, .jobsearch-ResultsList > li, .resultContent, div[data-jk]'
            );
            const results = [];

            cards.forEach((card) => {
                try {
                    const titleEl = card.querySelector(
                        'h2.jobTitle a, .jobTitle > a, a.jcs-JobTitle, [data-jk] a'
                    );
                    const companyEl = card.querySelector(
                        '[data-testid="company-name"], .companyName, .company_location .companyName, span.css-1h7lukg'
                    );
                    const locationEl = card.querySelector(
                        '[data-testid="text-location"], .companyLocation, .company_location .companyLocation, div.css-1restlb'
                    );
                    const salaryEl = card.querySelector(
                        '.salary-snippet-container, .salaryOnly, [data-testid="attribute_snippet_testid"], .css-1cvvo1b, .metadata .attribute_snippet'
                    );
                    const snippetEl = card.querySelector(
                        '.job-snippet, .underShelfFooter, .job-snippet ul, table.jobCardShelfContainer td.snip'
                    );
                    const dateEl = card.querySelector(
                        '.date, .myJobsStateDate, span.css-qvloho, [data-testid="myJobsStateDate"]'
                    );
                    const metadataEls = card.querySelectorAll(
                        '.metadata div, .css-tvvxwd, [data-testid="attribute_snippet_testid"]'
                    );

                    const title = titleEl?.textContent?.trim() || '';
                    const jobUrl = titleEl?.href || titleEl?.closest('a')?.href || '';
                    const company = companyEl?.textContent?.trim() || '';
                    const jobLocation = locationEl?.textContent?.trim() || '';
                    const salary = salaryEl?.textContent?.trim() || '';
                    const snippet = snippetEl?.textContent?.trim() || '';
                    const postedDate = dateEl?.textContent?.trim() || '';
                    const jobId = card.getAttribute('data-jk')
                        || titleEl?.closest('[data-jk]')?.getAttribute('data-jk')
                        || '';

                    let metadataText = '';
                    metadataEls.forEach((el) => {
                        metadataText += ' ' + (el.textContent || '');
                    });

                    if (title) {
                        results.push({
                            title,
                            company,
                            location: jobLocation,
                            salary,
                            snippet,
                            postedDate,
                            url: jobUrl,
                            jobId,
                            metadataText: metadataText.trim(),
                        });
                    }
                } catch (e) {
                    // skip malformed card
                }
            });

            return results;
        });

        log.info(`Found ${jobs.length} job cards on page for "${searchTerm}"`);

        const remaining = maxResults - resultsTracker[trackingKey];
        const jobsToProcess = jobs.slice(0, remaining);

        for (const job of jobsToProcess) {
            const fullUrl = job.url.startsWith('http')
                ? job.url
                : `https://${domain}${job.url}`;

            const combinedText = `${job.title} ${job.salary} ${job.metadataText} ${job.snippet}`;

            const result = {
                title: cleanText(job.title),
                company: cleanText(job.company),
                location: cleanText(job.location),
                salary: cleanText(job.salary) || 'Not listed',
                description: cleanText(job.snippet),
                postedDate: cleanText(job.postedDate),
                url: fullUrl,
                jobType: detectJobType(combinedText),
                workMode: detectWorkMode(combinedText),
                jobId: job.jobId,
                searchTerm,
                country,
                scrapedAt: new Date().toISOString(),
            };

            await Actor.pushData(result);

            try {
                await Actor.charge({ eventName: 'job-scraped', count: 1 });
            } catch (e) {
                log.debug(`Charging not available: ${e.message}`);
            }

            resultsTracker[trackingKey]++;
        }

        log.info(`Total scraped for "${searchTerm}": ${resultsTracker[trackingKey]}/${maxResults}`);

        // Handle pagination — enqueue next page if we need more results
        if (resultsTracker[trackingKey] < maxResults && jobs.length > 0) {
            const nextPageLink = await page.evaluate(() => {
                const nextBtn = document.querySelector(
                    'a[data-testid="pagination-page-next"], a[aria-label="Next Page"], nav a:last-child, .pagination a:last-child'
                );
                return nextBtn?.href || null;
            });

            if (nextPageLink) {
                const nextUrl = nextPageLink.startsWith('http')
                    ? nextPageLink
                    : `https://${domain}${nextPageLink}`;

                log.info(`Enqueueing next page for "${searchTerm}": ${nextUrl}`);

                await new Promise((r) => setTimeout(r, randomDelay(3000, 6000)));

                await crawler.addRequests([{
                    url: nextUrl,
                    userData: { searchTerm },
                    uniqueKey: `${searchTerm}-${nextUrl}`,
                }]);
            } else {
                // Fallback: build pagination URL manually
                const currentStart = parseInt(
                    new URL(request.url).searchParams.get('start') || '0',
                    10
                );
                const nextStart = currentStart + JOBS_PER_PAGE;

                if (nextStart < maxResults * 2) {
                    const nextUrl = new URL(request.url);
                    nextUrl.searchParams.set('start', nextStart.toString());

                    log.info(`No next button found. Building URL with start=${nextStart}`);
                    await new Promise((r) => setTimeout(r, randomDelay(3000, 6000)));

                    await crawler.addRequests([{
                        url: nextUrl.toString(),
                        userData: { searchTerm },
                        uniqueKey: `${searchTerm}-start-${nextStart}`,
                    }]);
                }
            }
        }
    },

    async failedRequestHandler({ request }, error) {
        log.error(`Request failed: ${request.url}`, { error: error.message });
    },
});

// Build initial search URLs
const startRequests = [];

for (const searchTerm of searchTerms) {
    const searchUrl = new URL(`https://${domain}/jobs`);
    searchUrl.searchParams.set('q', searchTerm);
    if (location) {
        searchUrl.searchParams.set('l', location);
    }
    searchUrl.searchParams.set('start', '0');

    startRequests.push({
        url: searchUrl.toString(),
        userData: { searchTerm },
        uniqueKey: `${searchTerm}-start-0`,
    });

    log.info(`Queued search: "${searchTerm}" at ${searchUrl.toString()}`);
}

await crawler.run(startRequests);

const dataset = await Actor.openDataset();
const { itemCount } = await dataset.getInfo();
log.info(`Scraping complete. Total jobs saved: ${itemCount}`);

await Actor.exit();
