/**
 * @module scripts/scrape-books-seed
 * @description Scraper CLI (Google Books API & Open Library API) untuk mengambil koleksi buku nyata
 * lengkap dengan penerbit, deskripsi resmi dari Works API, dan sampul resmi ke `backend/uploads/covers/`.
 *
 * Penggunaan:
 *   npm run seed:scrape -- --all --limit=3 --apply
 *   npm run seed:scrape -- --query="world history" --limit=6 --category=4 --apply
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { pool } from '../src/config/db';

interface ScrapedCandidate {
  title: string;
  author: string;
  publisher: string;
  publication_year: number;
  category_id: number;
  stock_total: number;
  shelf_location: string;
  description: string;
  rawCover: string;
  fallbackCover?: string;
}

type ScrapedBook = Omit<ScrapedCandidate, 'rawCover' | 'fallbackCover'> & {
  book_code: string;
  cover_url: string;
};

const DEFAULT_BATCHES: Array<[string, number]> = [
  ['python programming', 1],
  ['software engineering', 1],
  ['pramoedya ananta toer', 2],
  ['classic literature novel', 2],
  ['university physics', 3],
  ['mathematics calculus', 3],
  ['history of indonesia', 4],
  ['world history', 4],
];

const CORE_BOOK_TITLES = [
  'algoritma & pemrograman dalam bahasa pascal dan c',
  'laskar pelangi',
  'clean code',
  'bumi manusia',
  'fundamentals of physics',
  'a history of modern indonesia since c. 1200',
];

const ROOT_DIR = path.resolve(__dirname, '../..');
const COVERS_DIR = path.join(ROOT_DIR, 'backend/uploads/covers');
const SQL_OUTPUT = path.join(ROOT_DIR, 'database/seed_books_scraped.sql');

function getArg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const found = process.argv.find((arg) => arg.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function sqlEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function extractYear(rawDate?: string | number): number {
  const match = String(rawDate || '').match(/\d{4}/);
  const year = match ? Number(match[0]) : 2020;
  return Math.min(2100, Math.max(1901, year));
}

function cleanOfficialText(raw?: string): string {
  if (!raw) return '';
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`>#]/g, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function truncateClean(text: string, maxLen = 900): string {
  if (text.length <= maxLen) return text;
  const slice = text.slice(0, maxLen);
  const lastDot = slice.lastIndexOf('.');
  if (lastDot >= 220 && !/\b(Dr|Mr|Mrs|Ms|Prof|No|St|c)\.$/.test(slice.slice(0, lastDot + 1))) {
    return slice.slice(0, lastDot + 1).trim();
  }
  const lastSpace = slice.lastIndexOf(' ');
  return (lastSpace > 120 ? slice.slice(0, lastSpace) : slice).trim();
}

function isValidImageBuffer(buf: Buffer): boolean {
  if (buf.length < 2048) return false;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isWebp = buf.subarray(0, 4).toString('ascii') === 'RIFF';
  return isJpeg || isPng || isWebp;
}

async function fetchWithTimeout(url: string, ms = 10000): Promise<Response> {
  return fetch(url, { signal: AbortSignal.timeout(ms) });
}

async function tryDownloadBuffer(url?: string): Promise<{ buf: Buffer; ext: string } | null> {
  if (!url) return null;
  try {
    const cleanUrl = url.replace(/^http:/, 'https:').replace('&edge=curl', '');
    const res = await fetchWithTimeout(cleanUrl, 9000);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!isValidImageBuffer(buf)) return null;
    const ext = buf[0] === 0x89 ? 'png' : 'jpg';
    return { buf, ext };
  } catch {
    return null;
  }
}

async function downloadCoverImage(
  primaryUrl: string,
  fallbackUrl: string | undefined,
  code: string
): Promise<string | null> {
  const downloaded = (await tryDownloadBuffer(primaryUrl)) || (await tryDownloadBuffer(fallbackUrl));
  if (!downloaded) return null;
  await fs.mkdir(COVERS_DIR, { recursive: true });
  const filename = `${code.toLowerCase()}.${downloaded.ext}`;
  await fs.writeFile(path.join(COVERS_DIR, filename), downloaded.buf);
  return `/uploads/covers/${filename}`;
}

async function fetchGoogleBooksBatch(
  query: string,
  limit: number,
  categoryId: number,
  startIndex: number
): Promise<ScrapedCandidate[]> {
  const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(query)}&maxResults=${Math.min(40, limit * 3)}&printType=books`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) throw new Error(`Google Books HTTP ${res.status}`);

  type GoogleVol = { title?: string; authors?: string[]; publisher?: string; publishedDate?: string; description?: string; imageLinks?: { thumbnail?: string; smallThumbnail?: string } };
  const json = (await res.json()) as { items?: Array<{ volumeInfo?: GoogleVol }> };

  const results: ScrapedCandidate[] = [];
  for (const item of json.items || []) {
    const info = item.volumeInfo;
    const rawCover = info?.imageLinks?.thumbnail || info?.imageLinks?.smallThumbnail;
    const desc = cleanOfficialText(info?.description);
    if (!info?.title || !info.authors?.[0] || !info.publisher || desc.length < 40 || !rawCover) continue;
    results.push({
      title: info.title.trim().slice(0, 140),
      author: info.authors[0].trim().slice(0, 95),
      publisher: info.publisher.trim().slice(0, 95),
      publication_year: extractYear(info.publishedDate),
      category_id: categoryId,
      stock_total: ((startIndex + results.length) % 5) + 2,
      shelf_location: `Rak G${categoryId}`,
      description: truncateClean(desc, 900),
      rawCover,
    });
    if (results.length >= limit) break;
  }
  return results;
}

async function fetchOpenLibraryWorkDesc(workKey?: string): Promise<string> {
  if (!workKey) return '';
  try {
    const res = await fetchWithTimeout(`https://openlibrary.org${workKey}.json`, 8000);
    if (!res.ok) return '';
    const json = (await res.json()) as { description?: string | { value?: string } };
    const raw = typeof json.description === 'string' ? json.description : json.description?.value;
    return cleanOfficialText(raw);
  } catch {
    return '';
  }
}

async function fetchOpenLibraryBatch(
  query: string,
  limit: number,
  categoryId: number,
  startIndex: number
): Promise<ScrapedCandidate[]> {
  const fields = 'key,title,author_name,publisher,first_publish_year,cover_i,first_sentence';
  const url = `https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&limit=${Math.min(50, limit * 10)}&fields=${fields}`;
  const res = await fetchWithTimeout(url, 14000);
  if (!res.ok) throw new Error(`Open Library HTTP ${res.status}`);

  type OlDoc = { key?: string; title?: string; author_name?: string[]; publisher?: string[]; first_publish_year?: number; cover_i?: number; first_sentence?: string[] };
  const json = (await res.json()) as { docs?: OlDoc[] };
  const candidates = (json.docs || []).filter((d) => Boolean(d.key && d.title && d.author_name?.[0] && d.publisher?.[0] && d.cover_i));
  const results: ScrapedCandidate[] = [];
  for (const doc of candidates) {
    const workDesc = await fetchOpenLibraryWorkDesc(doc.key);
    const desc = workDesc || cleanOfficialText(doc.first_sentence?.[0]);
    if (desc.length < 40) continue;

    results.push({
      title: doc.title!.trim().slice(0, 140),
      author: doc.author_name![0].trim().slice(0, 95),
      publisher: doc.publisher![0].trim().slice(0, 95),
      publication_year: extractYear(doc.first_publish_year),
      category_id: categoryId,
      stock_total: ((startIndex + results.length) % 5) + 2,
      shelf_location: `Rak O${categoryId}`,
      description: truncateClean(desc, 900),
      rawCover: `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`,
      fallbackCover: `https://covers.openlibrary.org/b/id/${doc.cover_i}-M.jpg`,
    });
    if (results.length >= limit) break;
  }
  return results;
}

async function clearOldScrapedCovers(): Promise<void> {
  const files = await fs.readdir(COVERS_DIR).catch(() => []);
  for (const f of files) {
    if (f.startsWith('bk-scr-')) {
      await fs.unlink(path.join(COVERS_DIR, f)).catch(() => {});
    }
  }
}

async function scrapeBooks(): Promise<void> {
  const runAll = process.argv.includes('--all');
  const applyDb = process.argv.includes('--apply');
  const limitPerBatch = Math.min(15, Math.max(1, Number(getArg('limit', runAll ? '3' : '12'))));
  const batches: Array<[string, number]> = runAll
    ? DEFAULT_BATCHES
    : [[getArg('query', 'python programming'), Math.max(1, Number(getArg('category', '1')))]];

  const records: ScrapedBook[] = [];
  const seenTitles = new Set<string>(CORE_BOOK_TITLES);
  const usedSources = new Set<string>();
  let seq = 1;

  if (runAll) await clearOldScrapedCovers();

  for (const [query, categoryId] of batches) {
    let items: ScrapedCandidate[] = [];
    try {
      items = await fetchGoogleBooksBatch(query, limitPerBatch, categoryId, seq);
      if (items.length > 0) usedSources.add('Google Books API');
      else throw new Error('Hasil kosong');
    } catch {
      try {
        items = await fetchOpenLibraryBatch(query, limitPerBatch, categoryId, seq);
        if (items.length > 0) usedSources.add('Open Library API');
      } catch (err) {
        console.warn(`Batch "${query}" dilewati:`, err instanceof Error ? err.message : err);
        continue;
      }
    }

    for (const item of items) {
      const normTitle = item.title.trim().toLowerCase();
      if (seenTitles.has(normTitle)) continue;
      const code = `BK-SCR-${String(seq).padStart(3, '0')}`;
      const coverUrl = await downloadCoverImage(item.rawCover, item.fallbackCover, code);
      if (!coverUrl) continue;

      seenTitles.add(normTitle);
      seq += 1;
      const { rawCover: _r, fallbackCover: _f, ...bookFields } = item;
      records.push({ ...bookFields, book_code: code, cover_url: coverUrl });
    }
  }

  const valuesSql = records
    .map(
      (b) =>
        `  ('${sqlEscape(b.book_code)}', '${sqlEscape(b.title)}', '${sqlEscape(b.author)}', '${sqlEscape(b.publisher)}', ${b.publication_year}, ${b.category_id}, ${b.stock_total}, ${b.stock_total}, '${sqlEscape(b.shelf_location)}', '${sqlEscape(b.description)}', '${sqlEscape(b.cover_url)}')`
    )
    .join(',\n');

  const sourceLabel = [...usedSources].join(' + ') || 'Public Book API';
  const sqlContent = `-- Hasil scraping buku resmi (${sourceLabel}) — ${new Date().toISOString()}\nUSE \`db_denvora_lexora\`;\n\nINSERT INTO \`books\` (\`book_code\`, \`title\`, \`author\`, \`publisher\`, \`publication_year\`, \`category_id\`, \`stock_total\`, \`stock_available\`, \`shelf_location\`, \`description\`, \`cover_url\`) VALUES\n${valuesSql}\nON DUPLICATE KEY UPDATE\n  \`title\` = VALUES(\`title\`),\n  \`author\` = VALUES(\`author\`),\n  \`publisher\` = VALUES(\`publisher\`),\n  \`publication_year\` = VALUES(\`publication_year\`),\n  \`shelf_location\` = VALUES(\`shelf_location\`),\n  \`description\` = VALUES(\`description\`),\n  \`cover_url\` = VALUES(\`cover_url\`);\n`;

  await fs.writeFile(SQL_OUTPUT, sqlContent, 'utf8');
  console.log(`SCRAPE_SEED_SQL_WRITTEN source="${sourceLabel}" count=${records.length}`);

  if (applyDb && records.length > 0) {
    for (const b of records) {
      await pool.execute(
        `INSERT INTO books (book_code, title, author, publisher, publication_year, category_id, stock_total, stock_available, shelf_location, description, cover_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE title = VALUES(title), author = VALUES(author), publisher = VALUES(publisher), publication_year = VALUES(publication_year), shelf_location = VALUES(shelf_location), description = VALUES(description), cover_url = VALUES(cover_url)`,
        [
          b.book_code, b.title, b.author, b.publisher, b.publication_year,
          b.category_id, b.stock_total, b.stock_total, b.shelf_location,
          b.description, b.cover_url,
        ]
      );
    }
    console.log(`SCRAPE_SEED_DB_APPLIED inserted=${records.length}`);
  }
}

scrapeBooks()
  .catch((err) => {
    console.error('SCRAPE_SEED_FAILED:', err instanceof Error ? err.message : err);
    process.exit(1);
  })
  .finally(async () => {
    await pool.end().catch(() => {});
  });
