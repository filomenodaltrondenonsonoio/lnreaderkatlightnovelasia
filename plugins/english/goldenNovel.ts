import { load as parseHTML } from 'cheerio';
import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { NovelStatus } from '@libs/novelStatus';
import { defaultCover } from '@libs/defaultCover';
import { FilterTypes, Filters } from '@libs/filterInputs';
import { storage } from '@libs/storage';

/**
 * Golden Novel (https://goldennovel.com)
 *
 * A WordPress site where each novel is a category, read as HTML:
 *  - /index.php/novel-list/ is one table with every novel (no covers)
 *  - /index.php/category/<genre>/ shows up to 48 novels of a genre with covers
 *  - /index.php/category/<genre>/<novel>/?chpage=N lists 50 chapters per page
 *  - /index.php/<genre>/<novel>/<chapter>/ holds the chapter text
 *
 * The catalog (novel list plus covers from the genre pages) is saved on the
 * device for a few hours, so browsing and search don't reload it each time.
 */
const SITE = 'https://goldennovel.com';
const PAGE_SIZE = 30;
const CATALOG_KEY = 'catalog';
const CATALOG_MAX_AGE = 6 * 60 * 60 * 1000;
const CHAPTER_PAGE_BATCH = 4;

type Entry = {
  name: string;
  path: string;
  original: string;
  author: string;
  genre: string;
  status: string;
  cover: string;
};

type Catalog = { at: number; novels: Entry[] };

class GoldenNovelPlugin implements Plugin.PluginBase {
  id = 'goldenNovel';
  name = 'Golden Novel';
  icon = 'src/en/goldennovel/icon.png';
  site = SITE;
  version = '1.0.0';

  private catalogLoad: Promise<Catalog> | null = null;

  filters = {
    sort: {
      type: FilterTypes.Picker,
      label: 'Show',
      value: 'all',
      options: [
        { label: 'All novels (A-Z)', value: 'all' },
        { label: 'Popular (site picks)', value: 'popular' },
        { label: "Editor's picks", value: 'editor' },
      ],
    },
    genre: {
      type: FilterTypes.Picker,
      label: 'Genre (all novels only)',
      value: '',
      options: [
        { label: 'All', value: '' },
        { label: 'Apocalypse', value: 'Apocalypse' },
        { label: 'Beast Master', value: 'Beast Master' },
        { label: 'Fanfiction', value: 'Fanfiction' },
        { label: 'Fantasy', value: 'Fantasy' },
        { label: 'Game World', value: 'Game World' },
        { label: 'History', value: 'History' },
        { label: 'Horror', value: 'Horror' },
        { label: 'Leisure Life', value: 'Leisure Life' },
        { label: 'Light Novel', value: 'Light Novel' },
        { label: 'Medical Cheat', value: 'Medical Cheat' },
        { label: 'Modern', value: 'Modern' },
        { label: 'Officialdom Fiction', value: 'Officialdom Fiction' },
        { label: 'Return by Death', value: 'Return by Death' },
        { label: 'Romance', value: 'Romance' },
        { label: 'Science Fiction', value: 'Science Fiction' },
        { label: 'Wuxia', value: 'Wuxia' },
        { label: 'Xianxia', value: 'Xianxia' },
        { label: 'Xuanhuan', value: 'Xuanhuan' },
      ],
    },
    status: {
      type: FilterTypes.Picker,
      label: 'Status (all novels only)',
      value: '',
      options: [
        { label: 'All', value: '' },
        { label: 'Ongoing', value: 'ongoing' },
        { label: 'Completed', value: 'completed' },
        { label: 'Hiatus', value: 'hiatus' },
      ],
    },
  } satisfies Filters;

  resolveUrl = (path: string) => SITE + '/' + path;

  private toPath(href: string): string {
    const path = href.replace(/^https?:\/\/[^/]+/, '').replace(/^\//, '').replace(/[?#].*$/, '');
    return path && !path.endsWith('/') ? path + '/' : path;
  }

  private async html(path: string): Promise<string> {
    const res = await fetchApi(SITE + path);
    if (!res.ok) throw new Error('Golden Novel error ' + res.status);
    // Scripts are a large part of each page and aren't needed.
    return (await res.text()).replace(/<script[\s\S]*?<\/script>/gi, '');
  }

  // ---------- catalog ----------

  private loadCatalog(): Promise<Catalog> {
    if (this.catalogLoad) return this.catalogLoad;
    this.catalogLoad = (async () => {
      try {
        const $ = parseHTML(await this.html('/index.php/novel-list/'));
        const novels: Entry[] = [];
        $('.novel-list-tbody tr').each((_, el) => {
          const row = $(el);
          const link = row.find('.nl-title-en a').first();
          const path = this.toPath(link.attr('href') || '');
          if (!path) return;
          novels.push({
            name: link.text().trim(),
            path,
            original: row.find('.nl-title-zh').text().trim(),
            author: row.find('.nl-author-zh').text().trim(),
            genre: row.find('.nl-genre').text().trim(),
            status: (row.attr('data-status') || '').toLowerCase(),
            cover: '',
          });
        });
        if (!novels.length) throw new Error('Could not read the novel list');

        // Covers come from the genre pages (each shows up to 48 novels).
        const genrePages: string[] = [];
        $('a[href*="/index.php/category/"]').each((_, el) => {
          const path = this.toPath($(el).attr('href') || '');
          if (/^index\.php\/category\/[^/]+\/$/.test(path) && genrePages.indexOf(path) < 0) {
            genrePages.push(path);
          }
        });
        const covers: Record<string, string> = {};
        const pages = await Promise.all(
          genrePages.map(p => this.html('/' + p).catch(() => '')),
        );
        pages.forEach(page => {
          const g = parseHTML(page);
          g('article.np-novel-card').each((_, el) => {
            const card = g(el);
            const path = this.toPath(card.find('.np-novel-card__title a').attr('href') || '');
            const img = card.find('img').first();
            if (path) covers[path] = img.attr('data-src') || img.attr('src') || '';
          });
        });
        novels.forEach(n => {
          n.cover = covers[n.path] || '';
        });

        const catalog: Catalog = { at: Date.now(), novels };
        storage.set(CATALOG_KEY, catalog);
        return catalog;
      } finally {
        this.catalogLoad = null;
      }
    })();
    return this.catalogLoad;
  }

  private async catalog(): Promise<Entry[]> {
    const saved: Catalog | undefined = storage.get(CATALOG_KEY);
    if (saved && saved.novels && saved.novels.length) {
      if (Date.now() - saved.at > CATALOG_MAX_AGE) this.loadCatalog().catch(() => undefined);
      return saved.novels;
    }
    return (await this.loadCatalog()).novels;
  }

  private toItem(n: Entry): Plugin.NovelItem {
    return { name: n.name, path: n.path, cover: n.cover || defaultCover };
  }

  /** Novel links from one section of the home page, in the site's order. */
  private async homeSection(heading: string): Promise<Plugin.NovelItem[]> {
    const $ = parseHTML(await this.html('/'));
    const title = $('h2, h3')
      .filter((_, el) => $(el).text().indexOf(heading) >= 0)
      .first();
    const section = title.closest('section');
    const paths: string[] = [];
    section.find('a[href*="/index.php/category/"]').each((_, el) => {
      const path = this.toPath($(el).attr('href') || '');
      if (/^index\.php\/category\/[^/]+\/[^/]+\/$/.test(path) && paths.indexOf(path) < 0) {
        paths.push(path);
      }
    });
    const novels = await this.catalog();
    const byPath: Record<string, Entry> = {};
    novels.forEach(n => {
      byPath[n.path] = n;
    });
    return paths
      .filter(p => byPath[p])
      .map(p => this.toItem(byPath[p]));
  }

  async popularNovels(
    pageNo: number,
    { showLatestNovels, filters }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const show = filters?.sort?.value || 'all';
    if (showLatestNovels || show !== 'all') {
      if (pageNo > 1) return [];
      const heading = showLatestNovels
        ? 'Latest Updates'
        : show === 'editor'
          ? 'Editor'
          : 'Popular Novels';
      return this.homeSection(heading);
    }
    let novels = await this.catalog();
    const genre = filters?.genre?.value;
    const status = filters?.status?.value;
    if (genre) novels = novels.filter(n => n.genre === genre);
    if (status) novels = novels.filter(n => n.status === status);
    return novels
      .slice((pageNo - 1) * PAGE_SIZE, pageNo * PAGE_SIZE)
      .map(n => this.toItem(n));
  }

  async searchNovels(searchTerm: string, pageNo: number): Promise<Plugin.NovelItem[]> {
    if (pageNo > 1) return [];
    const clean = (s: string) => s.toLowerCase().replace(/['’‘`]/g, '');
    const term = clean(searchTerm).trim();
    const words = term.split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean);
    if (!words.length) return [];
    return (await this.catalog())
      .filter(n => {
        const text = clean([n.name, n.original, n.author, n.path].join(' '));
        return words.every(w => text.indexOf(w) >= 0);
      })
      .map(n => this.toItem(n));
  }

  // ---------- novel & chapters ----------

  private mapStatus(s: string): string {
    const v = s.toLowerCase();
    if (v.indexOf('ongoing') >= 0) return NovelStatus.Ongoing;
    if (v.indexOf('complete') >= 0) return NovelStatus.Completed;
    if (v.indexOf('hiatus') >= 0) return NovelStatus.OnHiatus;
    return NovelStatus.Unknown;
  }

  private readChapters(html: string, out: Plugin.ChapterItem[], seen: Record<string, boolean>) {
    const $ = parseHTML(html);
    $('.np-toc__item').each((_, el) => {
      const item = $(el);
      const link = item.find('a.np-toc__link').first();
      const path = this.toPath(link.attr('href') || '');
      if (!path || seen[path]) return;
      seen[path] = true;
      const name = link.text().replace(/\s+/g, ' ').trim();
      const num = item.find('.np-toc__num').text().match(/(\d+)/) || name.match(/(\d+(?:\.\d+)?)/);
      out.push({ name: name || path, path, chapterNumber: num ? Number(num[1]) : undefined });
    });
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const html = await this.html('/' + novelPath);
    const $ = parseHTML(html);

    const fact = (label: string) => {
      const li = $('.np-novel__facts li')
        .filter((_, el) => $(el).find('.np-fact-label').text().trim() === label)
        .first()
        .clone();
      li.find('.np-fact-label').remove();
      return li;
    };

    const synopsis = $('.np-novel__synopsis .np-prose').first().clone();
    synopsis.find('.np-novel__original').remove();
    synopsis.find('br').replaceWith('\n');
    synopsis.find('p').after('\n\n');
    const img = $('.np-novel__cover img').first();

    const novel: Plugin.SourceNovel = {
      path: novelPath,
      name: $('.np-novel__title').first().text().trim() || $('h1').first().text().trim(),
      cover: img.attr('data-src') || img.attr('src') || defaultCover,
      author: fact('Author').text().replace(/\s+/g, ' ').trim() || undefined,
      status: this.mapStatus(fact('Status').text()),
      genres: fact('Genres')
        .find('a')
        .map((_, el) => $(el).text().trim())
        .get()
        .join(','),
      summary: synopsis.text().replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*/g, '\n\n').trim(),
      chapters: [],
    };

    const chapters: Plugin.ChapterItem[] = [];
    const seen: Record<string, boolean> = {};
    this.readChapters(html, chapters, seen);

    // The chapter list has 50 per page; load the rest a few pages at a time.
    let last = 1;
    $('.np-toc__pager a.page-numbers, .np-pagination a.page-numbers').each((_, el) => {
      const n = Number((($(el).attr('href') || '').match(/[?&]chpage=(\d+)/) || [])[1]);
      if (n > last) last = n;
    });
    for (let page = 2; page <= last; page += CHAPTER_PAGE_BATCH) {
      const batch: Promise<string>[] = [];
      for (let p = page; p < page + CHAPTER_PAGE_BATCH && p <= last; p++) {
        batch.push(this.html('/' + novelPath + '?chpage=' + p));
      }
      (await Promise.all(batch)).forEach(page => this.readChapters(page, chapters, seen));
    }
    novel.chapters = chapters;
    return novel;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const $ = parseHTML(await this.html('/' + chapterPath));
    const content = $('.np-chapter__content').first();
    if (!content.length) throw new Error('Chapter text not found');
    content.find('style, iframe, ins, .np-ad, [aria-hidden="true"]').remove();
    const html = (content.html() || '')
      .replace(/(\s*<br\s*\/?>\s*)+/gi, '</p><p>')
      .replace(/<p[^>]*>(\s|&nbsp;|\u00a0)*<\/p>/gi, '')
      .trim();
    if (!html) throw new Error('Chapter has no text');
    return html;
  }
}

export default new GoldenNovelPlugin();
