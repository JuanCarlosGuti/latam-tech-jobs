import { Actor, log } from 'apify';

/**
 * Remote & LATAM Tech Jobs — free daily dataset.
 *
 * The heavy lifting (reading eight ATS platforms, normalizing salaries, locations and
 * work mode) is done once a day by crearcode/greenhouse-lever-ashby-jobs-api and
 * published to a public key-value store. This Actor reads that snapshot, applies the
 * caller's filters and emits the matching postings as a dataset — so anyone can get a
 * clean, filtered feed with zero cost and zero setup.
 *
 * Need other companies, other ATS platforms, or fresher data than daily? Run the full
 * Actor: https://apify.com/crearcode/greenhouse-lever-ashby-jobs-api
 */

const FEED_LATEST = 'https://api.apify.com/v2/key-value-stores/crearcode~latam-tech-jobs/records/latest';
const FEED_META = 'https://api.apify.com/v2/key-value-stores/crearcode~latam-tech-jobs/records/meta';

interface Salary {
  min: number | null;
  max: number | null;
  currency: string | null;
  period: string | null;
  annualizedMin: number | null;
  annualizedMax: number | null;
  rawText: string | null;
  confidence: string | null;
}

interface Posting {
  id: string;
  source: string;
  companySlug: string;
  companyName: string | null;
  title: string;
  url: string;
  locationRaw: string | null;
  countryCode: string | null;
  latamFriendly: boolean;
  workMode: 'remote' | 'hybrid' | 'onsite' | 'unknown';
  department: string | null;
  employmentType: string | null;
  postedAt: string | null;
  updatedAt: string | null;
  salary: Salary | null;
  language: string | null;
  description: string | null;
  scrapedAt: string;
}

interface Input {
  titleIncludes?: string[];
  countries?: string[];
  workMode?: string[];
  withSalaryOnly?: boolean;
  minAnnualSalaryUSD?: number;
  postedAfter?: string;
  maxItems?: number;
}

// Rough, deliberately conservative rates — only used for the optional salary floor.
const USD_RATE: Record<string, number> = {
  USD: 1, EUR: 1.08, GBP: 1.27, CAD: 0.73, BRL: 0.18, MXN: 0.055, ARS: 0.001,
  COP: 0.00024, CLP: 0.0011, PEN: 0.27, UYU: 0.024,
};

const norm = (s: string) => s.trim().toLowerCase();

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return (await res.json()) as T;
}

await Actor.init();

const input = (await Actor.getInput<Input>()) ?? {};
const titleWords = (input.titleIncludes ?? []).map(norm).filter(Boolean);
const countries = new Set((input.countries ?? []).map((c) => c.trim().toUpperCase()).filter(Boolean));
const modes = new Set((input.workMode ?? []).map(norm).filter(Boolean));
const withSalaryOnly = input.withSalaryOnly === true;
const minUsd = Math.max(0, Number(input.minAnnualSalaryUSD ?? 0) || 0);
const postedAfterMs = input.postedAfter ? Date.parse(input.postedAfter) : NaN;
if (input.postedAfter && Number.isNaN(postedAfterMs)) {
  throw new Error(`postedAfter is not a valid ISO date: ${input.postedAfter}`);
}
const maxItems = Math.max(0, Number(input.maxItems ?? 0) || 0);

log.info('Reading the daily LATAM feed', { FEED_LATEST });
const [meta, all] = await Promise.all([
  fetchJson<{ generatedAt: string; postings: number; boards: number }>(FEED_META).catch(() => null),
  fetchJson<Posting[]>(FEED_LATEST),
]);
log.info(`Feed has ${all.length} postings`, { generatedAt: meta?.generatedAt, boards: meta?.boards });

const passes = (p: Posting): boolean => {
  if (titleWords.length) {
    const t = norm(p.title ?? '');
    if (!titleWords.some((w) => t.includes(w))) return false;
  }
  if (countries.size) {
    const cc = (p.countryCode ?? '').toUpperCase();
    const remoteNoCountry = !cc && p.workMode === 'remote' && (modes.size === 0 || modes.has('remote'));
    if (!countries.has(cc) && !remoteNoCountry) return false;
  }
  if (modes.size && !modes.has(p.workMode)) return false;
  if (withSalaryOnly && !p.salary) return false;
  if (minUsd > 0) {
    const s = p.salary;
    const max = s?.annualizedMax ?? s?.annualizedMin ?? null;
    const rate = s?.currency ? USD_RATE[s.currency.toUpperCase()] : undefined;
    if (max == null || rate == null || max * rate < minUsd) return false;
  }
  if (!Number.isNaN(postedAfterMs)) {
    const ts = p.postedAt ? Date.parse(p.postedAt) : NaN;
    if (Number.isNaN(ts) || ts <= postedAfterMs) return false;
  }
  return true;
};

const selected: Posting[] = [];
for (const p of all) {
  if (maxItems && selected.length >= maxItems) break;
  if (passes(p)) selected.push(p);
}

// Flatten the salary band into top-level columns so CSV/Excel exports and the table
// view are usable without unpacking the nested object. The object is kept as well.
const rows = selected.map((p) => ({
  ...p,
  salaryAnnualMin: p.salary?.annualizedMin ?? null,
  salaryAnnualMax: p.salary?.annualizedMax ?? null,
  salaryCurrency: p.salary?.currency ?? null,
  salaryRaw: p.salary?.rawText ?? null,
}));

// Push in batches: one API call per 500 items instead of one per posting.
for (let i = 0; i < rows.length; i += 500) {
  await Actor.pushData(rows.slice(i, i + 500));
}

const bySource: Record<string, number> = {};
const byMode: Record<string, number> = {};
for (const p of selected) {
  bySource[p.source] = (bySource[p.source] ?? 0) + 1;
  byMode[p.workMode] = (byMode[p.workMode] ?? 0) + 1;
}
await Actor.setValue('RUN_SUMMARY', {
  feedGeneratedAt: meta?.generatedAt ?? null,
  feedPostings: all.length,
  emitted: selected.length,
  withSalary: selected.filter((p) => p.salary).length,
  bySource,
  byMode,
  filters: { titleIncludes: titleWords, countries: [...countries], workMode: [...modes], withSalaryOnly, minAnnualSalaryUSD: minUsd, postedAfter: input.postedAfter ?? null, maxItems },
});

await Actor.exit(`${selected.length}/${all.length} postings match (feed from ${meta?.generatedAt?.slice(0, 10) ?? 'today'})`);
