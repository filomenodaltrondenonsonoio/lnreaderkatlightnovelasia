import { load as parseHTML } from 'cheerio';
import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { NovelStatus } from '@libs/novelStatus';
import { defaultCover } from '@libs/defaultCover';
import { FilterTypes, Filters } from '@libs/filterInputs';
import { storage } from '@libs/storage';

/**
 * Curspe (https://curspe.com/novels/)
 *
 * A WordPress site, read as HTML:
 *  - list:    /novels/?pg=N&orderby=...&status=...&genres=...  (24 per page)
 *  - novel:   /novels/<slug>/  (lists every chapter)
 *  - chapter: /novels/<slug>/<chapter-slug>/, text in .chapter-content
 *
 * Premium chapters are NOT bypassed: the site sends no text for them, and the
 * plugin shows a short note (with the date they become free, when given).
 */
const SITE = 'https://curspe.com';

const GENRES: [string, string][] = [
  ['Action', 'action'], ['Adult', 'adult'], ['Adventure', 'adventure'], ['Comedy', 'comedy'],
  ['Cultivation', 'cultivation'], ['Drama', 'drama'], ['Ecchi', 'ecchi'], ['Fantasy', 'fantasy'],
  ['Game', 'game'], ['Gender Bender', 'gender-bender'], ['Harem', 'harem'],
  ['Historical', 'historical'], ['Horror', 'horror'], ['Josei', 'josei'],
  ['Martial Arts', 'martial-arts'], ['Mature', 'mature'], ['Mecha', 'mecha'],
  ['Modern Day', 'modern-day'], ['Mystery', 'mystery'], ['Psychological', 'psychological'],
  ['Reincarnation', 'reincarnation'], ['Romance', 'romance'], ['School Life', 'school-life'],
  ['Sci-fi', 'sci-fi'], ['Seinen', 'seinen'], ['Shoujo', 'shoujo'], ['Shounen', 'shounen'],
  ['Slice of Life', 'slice-of-life'], ['Sports', 'sports'], ['Supernatural', 'supernatural'],
  ['System', 'system'], ['Tragedy', 'tragedy'], ['Transmigration', 'transmigration'],
  ['Virtual Reality', 'virtual-reality'], ['Wuxia', 'wuxia'], ['Xianxia', 'xianxia'],
];

class CurspePlugin implements Plugin.PluginBase {
  id = 'curspe';
  name = 'Curspe';
  icon = 'src/en/curspe/icon.png';
  site = SITE;
  version = '1.0.0';

  pluginSettings = {
    hideLocked: {
      value: false,
      label: 'Hide premium chapters',
      type: 'Switch',
    },
  };

  filters = {
    orderby: {
      type: FilterTypes.Picker,
      label: 'Sort by',
      value: 'views',
      options: [
        { label: 'Popular', value: 'views' },
        { label: 'Latest update', value: 'date' },
        { label: 'Trending', value: 'trending' },
        { label: 'Most bookmarked', value: 'favorites' },
        { label: 'Rating', value: 'rating' },
        { label: 'Most chapters', value: 'chapters' },
        { label: 'Title', value: 'title' },
      ],
    },
    status: {
      type: FilterTypes.Picker,
      label: 'Status',
      value: '',
      options: [
        { label: 'All', value: '' },
        { label: 'Translating', value: 'translating' },
        { label: 'Completed', value: 'completed' },
        { label: 'On hold', value: 'onhold' },
        { label: 'Hiatus', value: 'hiatus' },
        { label: 'Dropped', value: 'dropped' },
        { label: 'Licensed', value: 'licensed' },
      ],
    },
    genre: {
      type: FilterTypes.Picker,
      label: 'Genre',
      value: '',
      options: [{ label: 'All', value: '' }].concat(
        GENRES.map(g => ({ label: g[0], value: g[1] })),
      ),
    },
  } satisfies Filters;

  resolveUrl = (path: string) => SITE + '/' + path;

  private toPath(href: string): string {
    const path = href.replace(/^https?:\/\/[^/]+/, '').replace(/^\//, '').replace(/[?#].*$/, '');
    return path && !path.endsWith('/') ? path + '/' : path;
  }

  private async html(path: string): Promise<string> {
    const res = await fetchApi(SITE + path);
    if (!res.ok) throw new Error('Curspe error ' + res.status);
    return res.text();
  }

  private async listPage(
    pageNo: number,
    params: Record<string, string>,
  ): Promise<{ novels: Plugin.NovelItem[]; maxPages: number }> {
    const query = Object.keys(params)
      .filter(k => params[k])
      .map(k => k + '=' + encodeURIComponent(params[k]));
    if (pageNo > 1) query.push('pg=' + pageNo);
    const $ = parseHTML(await this.html('/novels/' + (query.length ? '?' + query.join('&') : '')));
    const novels: Plugin.NovelItem[] = [];
    $('article.jarc-card').each((_, el) => {
      const card = $(el);
      const link = card.find('a.jarc-name').first();
      const path = this.toPath(link.attr('href') || '');
      if (!path) return;
      const img = card.find('.jarc-cover img').first();
      novels.push({
        name: link.text().trim(),
        path,
        cover: img.attr('data-src') || img.attr('src') || defaultCover,
      });
    });
    const maxPages = Number($('[data-max-pages]').first().attr('data-max-pages')) || 1;
    return { novels, maxPages };
  }

  async popularNovels(
    pageNo: number,
    { showLatestNovels, filters }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const page = await this.listPage(pageNo, {
      orderby: showLatestNovels ? 'date' : filters?.orderby?.value || 'views',
      status: showLatestNovels ? '' : filters?.status?.value || '',
      genres: showLatestNovels ? '' : filters?.genre?.value || '',
    });
    // The last page has no page count, so trust the cards themselves.
    return page.novels;
  }

  /** The catalog is small, so search matches titles across every page of it. */
  async searchNovels(searchTerm: string, pageNo: number): Promise<Plugin.NovelItem[]> {
    if (pageNo > 1) return [];
    const clean = (s: string) => s.toLowerCase().replace(/['’‘`]/g, '');
    const words = clean(searchTerm).split(/[^a-z0-9]+/).filter(Boolean);
    if (!words.length) return [];

    const first = await this.listPage(1, { orderby: 'title' });
    const all = first.novels.slice();
    const rest: Promise<{ novels: Plugin.NovelItem[] }>[] = [];
    for (let p = 2; p <= Math.min(first.maxPages, 20); p++) {
      rest.push(this.listPage(p, { orderby: 'title' }));
    }
    (await Promise.all(rest)).forEach(page => all.push(...page.novels));

    const seen: Record<string, boolean> = {};
    return all.filter(n => {
      if (seen[n.path]) return false;
      seen[n.path] = true;
      const text = clean(n.name + ' ' + n.path);
      return words.every(w => text.indexOf(w) >= 0);
    });
  }

  private mapStatus(s: string): string {
    const v = s.toLowerCase();
    if (v.indexOf('translating') >= 0 || v.indexOf('ongoing') >= 0) return NovelStatus.Ongoing;
    if (v.indexOf('complete') >= 0) return NovelStatus.Completed;
    if (v.indexOf('hiatus') >= 0 || v.indexOf('hold') >= 0) return NovelStatus.OnHiatus;
    if (v.indexOf('drop') >= 0) return NovelStatus.Cancelled;
    if (v.indexOf('licensed') >= 0) return NovelStatus.Licensed;
    return NovelStatus.Unknown;
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const $ = parseHTML(await this.html('/' + novelPath));
    const meta = (label: string) =>
      $('.wn-meta-row')
        .filter((_, el) => $(el).find('.wn-meta-label').text().trim().toLowerCase() === label)
        .first()
        .find('.wn-meta-value')
        .text()
        .replace(/\s+/g, ' ')
        .trim();

    const synopsis = $('.wn-synopsis').first().clone();
    synopsis.find('.wn-see-more, button').remove();
    synopsis.find('br').replaceWith('\n');
    synopsis.find('p').after('\n\n');
    const img = $('.wn-cover img').first();

    const novel: Plugin.SourceNovel = {
      path: novelPath,
      name: $('h1.wn-title').first().text().trim(),
      cover: img.attr('data-src') || img.attr('src') || defaultCover,
      author: meta('author') || undefined,
      status: this.mapStatus(meta('status')),
      genres: $('.wn-genre-list a')
        .map((_, el) => $(el).text().trim())
        .get()
        .join(','),
      summary: synopsis.text().replace(/\n{3,}/g, '\n\n').trim(),
      chapters: [],
    };

    const hideLocked = !!storage.get('hideLocked');
    const seen: Record<string, boolean> = {};
    const chapters: Plugin.ChapterItem[] = [];
    $('a.wn-chapter-item').each((_, el) => {
      const a = $(el);
      const path = this.toPath(a.attr('href') || '');
      if (!path || seen[path]) return;
      seen[path] = true;
      const locked = a.attr('data-locked') === '1' || a.hasClass('locked');
      if (locked && hideLocked) return;
      const title = a.find('.wn-chapter-title').first().text().replace(/\s+/g, ' ').trim();
      const num = title.match(/(\d+(?:\.\d+)?)/);
      const date = new Date(a.find('.wn-chapter-meta span').first().text().trim());
      const day = (n: number) => (n < 10 ? '0' : '') + n;
      chapters.push({
        name: (locked ? '🔒 ' : '') + (title || path),
        path,
        releaseTime: isNaN(date.getTime())
          ? undefined
          : date.getFullYear() + '-' + day(date.getMonth() + 1) + '-' + day(date.getDate()),
        chapterNumber: num ? Number(num[1]) : undefined,
      });
    });
    novel.chapters = chapters;
    return novel;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const $ = parseHTML(await this.html('/' + chapterPath));
    const content = $('.chapter-content').first();
    if (!content.length) {
      const page = $('main').length ? $('main').text() : $('body').text();
      if (/Premium Chapter|to unlock this chapter/i.test(page)) {
        const free = page.replace(/\s+/g, ' ').match(/Becomes Free In ([^.]*?)(?= Login| Create|$)/i);
        return (
          '<p><b>This is a premium chapter on Curspe.</b> ' +
          (free ? 'It becomes free in ' + free[1].trim() + '. ' : '') +
          'Open it on the website to unlock and read it.</p>'
        );
      }
      throw new Error('Chapter text not found');
    }
    // Hidden decoy links readers never see, plus page scripts.
    content.find('[aria-hidden="true"], script, style, iframe, ins, h1').remove();
    const html = (content.html() || '')
      .replace(/(\s*<br\s*\/?>\s*)+/gi, '</p><p>')
      .replace(/<p[^>]*>(\s|&nbsp;| )*<\/p>/gi, '')
      .trim();
    if (!html) throw new Error('Chapter has no text');
    return html;
  }
}

export default new CurspePlugin();
