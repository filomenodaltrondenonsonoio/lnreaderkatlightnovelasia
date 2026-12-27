import { load as parseHTML } from 'cheerio';
import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { NovelStatus } from '@libs/novelStatus';
import { defaultCover } from '@libs/defaultCover';
import { FilterTypes, Filters } from '@libs/filterInputs';

/**
 * Deadly Translations (https://deadlytranslations.lol)
 *
 * A small hand-made PHP site, read as HTML:
 *  - catalog: /books.php           (every book on one page)
 *  - novel:   /book.php?id=N       (every chapter, grouped in volumes)
 *  - chapter: /chapter.php?id=N    (text in article.chapter-content)
 *
 * The site's host puts a JavaScript browser check in front of every page.
 * This plugin does NOT solve that check itself: you pass it by opening the
 * site in LNReader's WebView once, which stores the host's cookie (valid
 * about 6 hours) that the app then sends with the plugin's requests.
 */
const SITE = 'https://deadlytranslations.lol';
const CHECK_MSG =
  "Deadly Translations' host wants a quick browser check. Open the site in " +
  'WebView (globe icon), wait until the page shows, then go back and retry. ' +
  'It lasts about 6 hours.';

type Book = {
  id: string;
  name: string;
  cover: string;
  status: string;
  genres: string[];
  chapters: number;
  rating: number;
  updated: number;
};

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/** "Dec 14, 2026 9:19 AM" or "Dec 14, 2026" -> Date, or undefined. */
function parseDate(text: string): Date | undefined {
  const m = text.match(
    /([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),\s*(\d{4})(?:\s+(?:at\s+)?(\d{1,2}):(\d{2})\s*([AP]M))?/i,
  );
  if (!m) return undefined;
  const mon = MONTHS[m[1].toLowerCase()];
  if (mon === undefined) return undefined;
  let h = m[4] ? parseInt(m[4], 10) % 12 : 0;
  if (m[6] && m[6].toUpperCase() === 'PM') h += 12;
  return new Date(
    parseInt(m[3], 10), mon, parseInt(m[2], 10), h, m[5] ? parseInt(m[5], 10) : 0,
  );
}

function abs(src: string | undefined): string {
  if (!src) return defaultCover;
  if (/^https?:/i.test(src)) return src;
  return SITE + '/' + src.replace(/^\/+/, '');
}

function words(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[\u2018\u2019']/g, '')
    .split(/[^a-z0-9\u00c0-\uffff]+/)
    .filter(Boolean);
}

class DeadlyTranslationsPlugin implements Plugin.PluginBase {
  id = 'deadlyTranslations';
  name = 'Deadly Translations';
  icon = 'src/en/deadlytranslations/icon.png';
  site = SITE;
  version = '1.0.0';

  filters = {
    sort: {
      label: 'Sort by',
      value: 'site',
      options: [
        { label: 'Site order (A-Z)', value: 'site' },
        { label: 'Recently updated', value: 'updated' },
        { label: 'Rating', value: 'rating' },
        { label: 'Most chapters', value: 'chapters' },
      ],
      type: FilterTypes.Picker,
    },
    status: {
      label: 'Status',
      value: '',
      options: [
        { label: 'All', value: '' },
        { label: 'Ongoing', value: 'ongoing' },
        { label: 'Completed', value: 'completed' },
      ],
      type: FilterTypes.Picker,
    },
    genre: {
      label: 'Genre (word, e.g. Fantasy)',
      value: '',
      type: FilterTypes.TextInput,
    },
  } satisfies Filters;

  private catalog?: { at: number; books: Book[] };

  /** Fetches a page; throws a clear message when the host's check shows up. */
  private async html(path: string): Promise<string> {
    const res = await fetchApi(SITE + '/' + path.replace(/^\/+/, ''), {
      headers: { Referer: SITE + '/' },
    });
    const body = await res.text();
    if (body.indexOf('slowAES') >= 0 || body.indexOf('/aes.js') >= 0) {
      throw new Error(CHECK_MSG);
    }
    if (!res.ok) throw new Error('Deadly Translations returned ' + res.status);
    return body;
  }

  private async books(): Promise<Book[]> {
    if (this.catalog && Date.now() - this.catalog.at < 10 * 60 * 1000) {
      return this.catalog.books;
    }
    const $ = parseHTML(await this.html('books.php'));
    const books: Book[] = [];
    $('article.book-card').each((_, el) => {
      const card = $(el);
      const link = card.find('h2 a').first();
      const id = (link.attr('href') || '').match(/id=(\d+)/)?.[1];
      if (!id) return;
      const meta = card.find('.book-meta');
      const metaText = meta.text().replace(/\s+/g, ' ');
      const genreText = meta.find('a[href*="genre="]').first().text().trim();
      books.push({
        id,
        name: link.text().trim(),
        cover: abs(card.find('img').first().attr('src')),
        status: meta.find('span').first().text().trim(),
        genres: genreText.split(/\s*[,/]\s*/).filter(Boolean),
        chapters: parseInt(metaText.match(/(\d+)\s+chapters/i)?.[1] || '0', 10),
        rating: parseFloat(metaText.match(/★\s*([\d.]+)/)?.[1] || '0'),
        updated: parseDate(metaText.match(/Updated\s+(.+?\d{4})/i)?.[1] || '')?.getTime() || 0,
      });
    });
    this.catalog = { at: Date.now(), books };
    return books;
  }

  private toItem(b: Book): Plugin.NovelItem {
    return { name: b.name, path: 'book.php?id=' + b.id, cover: b.cover };
  }

  async popularNovels(
    pageNo: number,
    { showLatestNovels, filters }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    if (pageNo > 1) return []; // the whole catalog is one page
    let list = (await this.books()).slice();

    const status = filters?.status?.value;
    if (status) list = list.filter(b => b.status.toLowerCase().indexOf(status) >= 0);
    const genre = (filters?.genre?.value || '').trim().toLowerCase();
    if (genre) {
      list = list.filter(b => b.genres.some(g => g.toLowerCase().indexOf(genre) >= 0));
    }

    const sort = showLatestNovels ? 'updated' : filters?.sort?.value || 'site';
    if (sort === 'updated') list.sort((a, b) => b.updated - a.updated);
    else if (sort === 'rating') list.sort((a, b) => b.rating - a.rating);
    else if (sort === 'chapters') list.sort((a, b) => b.chapters - a.chapters);
    return list.map(b => this.toItem(b));
  }

  async searchNovels(searchTerm: string, pageNo: number): Promise<Plugin.NovelItem[]> {
    if (pageNo > 1) return [];
    const want = words(searchTerm);
    if (!want.length) return [];
    return (await this.books())
      .filter(b => {
        const have = words(b.name);
        return want.every(w => have.some(h => h.indexOf(w) === 0));
      })
      .map(b => this.toItem(b));
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const $ = parseHTML(await this.html(novelPath));
    const head = $('header.chapter-header').first();

    const novel: Plugin.SourceNovel = {
      path: novelPath,
      name: head.find('h1').first().text().trim() || 'Untitled',
      cover: abs(head.find('img').first().attr('src')),
      chapters: [],
    };

    const syn = head.find('.chapter-meta').first();
    syn.find('br').replaceWith('\n');
    novel.summary = syn.text().replace(/[ \t]+/g, ' ').replace(/\n /g, '\n').trim();

    const statusText = head.find('span').filter((_, e) =>
      /ongoing|completed|hiatus|dropped/i.test($(e).text()),
    ).first().text().toLowerCase();
    novel.status = statusText.indexOf('ongoing') >= 0
      ? NovelStatus.Ongoing
      : statusText.indexOf('complete') >= 0
        ? NovelStatus.Completed
        : statusText.indexOf('hiatus') >= 0
          ? NovelStatus.OnHiatus
          : NovelStatus.Unknown;

    const genre = head.find('a[href*="genre="]').first().text().trim();
    if (genre) novel.genres = genre.split(/\s*,\s*/).join(',');
    novel.author = 'Deadly Translations (translator)';

    // Chapter numbers restart in each volume, so number them across the book
    // and put the volume in front when the book has more than one.
    const volumes = $('h3').filter((_, e) => /^\s*volume\b/i.test($(e).text())).length;
    const chapters: Plugin.ChapterItem[] = [];
    let volume = '';
    $('h3, li').each((_, el) => {
      const node = $(el);
      if (el.tagName === 'h3') {
        const t = node.text().trim();
        const v = t.match(/^volume\s+(\d+)/i);
        if (v) volume = 'Vol. ' + v[1];
        return;
      }
      const a = node.children('a[href*="chapter.php?id="]').first();
      const href = a.attr('href');
      if (!href) return;
      const id = href.match(/id=(\d+)/)?.[1];
      if (!id) return;
      const title = a.text().replace(/\s+/g, ' ').trim().replace(/^\d+\.\s+/, '');
      const date = parseDate(node.children('span').last().text());
      chapters.push({
        name: volumes > 1 && volume ? volume + ' · ' + title : title,
        path: 'chapter.php?id=' + id,
        releaseTime: date ? date.toISOString() : undefined,
        chapterNumber: chapters.length + 1,
      });
    });
    novel.chapters = chapters;
    return novel;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const $ = parseHTML(await this.html(chapterPath));
    const body = $('article.chapter-content').first();
    if (!body.length) throw new Error('Chapter text not found on the page.');
    body.find('script, style, ins, iframe, .adsbygoogle').remove();
    return body.html() || '';
  }

  resolveUrl(path: string): string {
    return SITE + '/' + path.replace(/^\/+/, '');
  }
}

export default new DeadlyTranslationsPlugin();
