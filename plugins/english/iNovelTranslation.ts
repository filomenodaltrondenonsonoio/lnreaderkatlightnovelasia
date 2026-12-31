import { load as parseHTML } from 'cheerio';
import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { NovelStatus } from '@libs/novelStatus';
import { defaultCover } from '@libs/defaultCover';
import { FilterTypes, Filters } from '@libs/filterInputs';
import { storage } from '@libs/storage';

/**
 * iNovel Translation (https://inoveltranslation.com)
 *
 * A Next.js site on Payload CMS. Lists come from its public REST API:
 *  - novels:   /api/novels      (title, cover, tags, author, publication)
 *  - chapters: /api/chapters    (number, title, tier, volume, createdAt)
 * Chapter text is not in the API; it is read from /chapters/<id>, where the
 * page streams it into a hidden block (div[id^="S:"]).
 *
 * Chapters with a supporter tier are NOT bypassed: they show with a lock and
 * opening one shows a short note.
 */
const SITE = 'https://inoveltranslation.com';
const API = SITE + '/api';
const PER_PAGE = 20;

const GENRES = [
  'Action', 'Adventure', 'Comedy', 'Cultivation', 'Drama', 'Fantasy', 'Female protagonist',
  'Game elements', 'Harem', 'Historical', 'Horror', 'Isekai', 'Magic', 'Male protagonist',
  'Martial arts', 'Mature', 'Modern day', 'Mystery solving', 'Overpowered protagonist',
  'Psychological', 'Reincarnation', 'Romance', 'School life', 'Sci-fi', 'Slice of life',
  'Supernatural', 'Survival', 'System', 'Transmigration', 'Urban fiction', 'Virtual reality',
  'Weak to strong', 'Western fantasy', 'Xianxia', 'Xuanhuan', 'Yaoi', 'Yuri',
];

type Media = { url?: string; sizes?: Record<string, { url?: string } | undefined> };
type ApiNovel = {
  id: string;
  title: string;
  originalTitle?: string;
  cover?: Media | string | null;
  tags?: ({ name?: string } | string)[];
  author?: { name?: string } | string | null;
  publication?: string;
  sypnosis?: LexNode;
};
type ApiChapter = {
  id: string;
  title?: string | null;
  chapter?: number | null;
  tier?: unknown;
  volume?: number | null;
  volumeTitle?: string | null;
  createdAt?: string;
};
type LexNode = { root?: LexNode; type?: string; text?: string; children?: LexNode[] };
type Page<T> = { docs: T[]; hasNextPage?: boolean; totalPages?: number };

function qs(params: [string, string | number][]): string {
  return params.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v))).join('&');
}

function coverOf(c: ApiNovel['cover']): string {
  if (!c || typeof c === 'string') return defaultCover;
  const url = c.sizes?.cover?.url || c.sizes?.thumbnail?.url || c.url;
  if (!url) return defaultCover;
  return /^https?:/i.test(url) ? url : SITE + url;
}

/** Lexical rich text -> plain text with paragraph breaks. */
function lexText(node: LexNode | undefined): string {
  if (!node) return '';
  if (node.root) return lexText(node.root);
  if (typeof node.text === 'string') return node.text;
  const kids = (node.children || []).map(lexText);
  if (node.type === 'root') return kids.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return kids.join('');
}

const NOVEL_FIELDS = ['title', 'cover', 'tags', 'author', 'publication'];

class INovelTranslationPlugin implements Plugin.PluginBase {
  id = 'inoveltranslation';
  name = 'iNovel Translation';
  icon = 'src/en/inoveltranslation/icon.png';
  site = SITE;
  version = '1.0.0';

  pluginSettings = {
    hideLocked: {
      value: false,
      label: 'Hide supporter-only chapters',
      type: 'Switch',
    },
  };

  filters = {
    sort: {
      label: 'Sort by',
      value: 'latest',
      options: [
        { label: 'Latest chapter', value: 'latest' },
        { label: 'Newest novels', value: '-createdAt' },
        { label: 'Title A-Z', value: 'title' },
        { label: 'Title Z-A', value: '-title' },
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
      label: 'Genre',
      value: '',
      options: [{ label: 'All', value: '' }, ...GENRES.map(g => ({ label: g, value: g }))],
      type: FilterTypes.Picker,
    },
  } satisfies Filters;

  private latestIds?: { at: number; ids: string[] };

  private async json<T>(path: string): Promise<T> {
    const res = await fetchApi(API + path, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('iNovel Translation returned ' + res.status);
    return (await res.json()) as T;
  }

  private novelQuery(extra: [string, string | number][]): string {
    const p: [string, string | number][] = [['depth', 1], ['joins', 'false'], ...extra];
    NOVEL_FIELDS.forEach(f => p.push(['select[' + f + ']', 'true']));
    return qs(p);
  }

  private toItem(n: ApiNovel): Plugin.NovelItem {
    return { name: (n.title || '').trim(), path: 'novels/' + n.id, cover: coverOf(n.cover) };
  }

  private items(list: ApiNovel[]): Plugin.NovelItem[] {
    return list.filter(n => n && n.title && n.title.trim()).map(n => this.toItem(n));
  }

  /** Novel ids ordered by their newest chapter (kept 5 minutes). */
  private async latestNovelIds(total: number): Promise<string[]> {
    if (this.latestIds && Date.now() - this.latestIds.at < 5 * 60 * 1000) {
      return this.latestIds.ids;
    }
    const seen = new Set<string>();
    const ids: string[] = [];
    for (let page = 1; page <= 10; page++) {
      const res = await this.json<Page<{ novel?: string }>>(
        '/chapters?' + qs([
          ['sort', '-createdAt'], ['limit', 1000], ['page', page],
          ['depth', 0], ['select[novel]', 'true'],
        ]),
      );
      for (const c of res.docs) {
        if (c.novel && !seen.has(c.novel)) {
          seen.add(c.novel);
          ids.push(c.novel);
        }
      }
      if (!res.hasNextPage || ids.length >= total) break;
    }
    this.latestIds = { at: Date.now(), ids };
    return ids;
  }

  async popularNovels(
    pageNo: number,
    { showLatestNovels, filters }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const sort = showLatestNovels ? 'latest' : filters?.sort?.value || 'latest';
    const where: [string, string | number][] = [];
    const status = filters?.status?.value;
    if (status) where.push(['where[publication][equals]', status]);
    const genre = filters?.genre?.value;
    if (genre) where.push(['where[tags.name][like]', genre]);

    if (sort === 'latest') {
      // Novels with no chapters at all go to the end, in title order.
      const all = await this.json<Page<ApiNovel> & { totalDocs?: number }>(
        '/novels?' + this.novelQuery([['limit', 1000], ['sort', 'title'], ...where]),
      );
      // Count every novel (not just the filtered ones) so the scan can stop early.
      const total = where.length
        ? (await this.json<{ totalDocs?: number }>('/novels?' + qs([['limit', 1], ['depth', 0], ['select[title]', 'true']]))).totalDocs || 0
        : all.totalDocs || all.docs.length;
      const order = await this.latestNovelIds(total);
      const rank = new Map(order.map((id, i) => [id, i]));
      const list = all.docs.slice().sort(
        (a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9),
      );
      return this.items(list).slice((pageNo - 1) * PER_PAGE, pageNo * PER_PAGE);
    }

    const res = await this.json<Page<ApiNovel>>(
      '/novels?' + this.novelQuery([['limit', PER_PAGE], ['page', pageNo], ['sort', sort], ...where]),
    );
    if (res.totalPages !== undefined && pageNo > res.totalPages) return [];
    return this.items(res.docs);
  }

  async searchNovels(searchTerm: string, pageNo: number): Promise<Plugin.NovelItem[]> {
    // Payload's "like" matches every word, in any order; punctuation would
    // stop a match, so search on plain words only.
    const term = searchTerm
      .replace(/[\u2018\u2019']/g, '')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
    if (!term) return [];
    const res = await this.json<Page<ApiNovel>>(
      '/novels?' + this.novelQuery([
        ['limit', PER_PAGE], ['page', pageNo], ['sort', 'title'],
        ['where[or][0][title][like]', term],
        ['where[or][1][originalTitle][like]', term],
      ]),
    );
    if (res.totalPages !== undefined && pageNo > res.totalPages) return [];
    return this.items(res.docs);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const id = novelPath.replace(/\/+$/, '').split('/').pop() || '';
    const n = await this.json<ApiNovel>(
      '/novels/' + encodeURIComponent(id) + '?' + qs([['depth', 1], ['joins', 'false']]),
    );

    const novel: Plugin.SourceNovel = {
      path: 'novels/' + n.id,
      name: (n.title || '').trim() || 'Untitled',
      cover: coverOf(n.cover),
      chapters: [],
    };
    const summary = lexText(n.sypnosis);
    novel.summary = n.originalTitle ? summary + '\n\nOriginal title: ' + n.originalTitle : summary;
    if (n.author && typeof n.author === 'object' && n.author.name) novel.author = n.author.name;
    const tags = (n.tags || [])
      .map(t => (typeof t === 'object' && t ? (t.name || '').trim() : ''))
      .filter(Boolean);
    if (tags.length) novel.genres = Array.from(new Set(tags)).join(',');
    novel.status = n.publication === 'completed'
      ? NovelStatus.Completed
      : n.publication === 'ongoing'
        ? NovelStatus.Ongoing
        : NovelStatus.Unknown;

    const hideLocked = !!storage.get('hideLocked');
    const chapters: ApiChapter[] = [];
    for (let page = 1; page <= 20; page++) {
      const res = await this.json<Page<ApiChapter>>(
        '/chapters?' + qs([
          ['where[novel][equals]', n.id], ['sort', 'chapter'], ['limit', 1000], ['page', page],
          ['depth', 0], ['select[title]', 'true'], ['select[chapter]', 'true'],
          ['select[tier]', 'true'], ['select[volume]', 'true'],
          ['select[volumeTitle]', 'true'], ['select[createdAt]', 'true'],
        ]),
      );
      chapters.push(...res.docs);
      if (!res.hasNextPage) break;
    }
    const volumes = new Set(chapters.map(c => c.volume).filter(v => v !== null && v !== undefined));

    novel.chapters = chapters
      .filter(c => !(hideLocked && c.tier))
      .map((c, i) => {
        let name = (c.chapter !== null && c.chapter !== undefined ? 'Chapter ' + c.chapter : '') +
          (c.title ? (c.chapter !== null && c.chapter !== undefined ? ': ' : '') + c.title.trim() : '');
        if (volumes.size > 1 && c.volume !== null && c.volume !== undefined) {
          name = 'Vol. ' + c.volume + ' · ' + name;
        }
        return {
          name: (c.tier ? '🔒 ' : '') + (name || 'Chapter'),
          path: 'chapters/' + c.id,
          releaseTime: c.createdAt,
          chapterNumber: typeof c.chapter === 'number' ? c.chapter : i + 1,
        };
      });
    return novel;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const res = await fetchApi(SITE + '/' + chapterPath.replace(/^\/+/, ''));
    const $ = parseHTML(await res.text());

    // The text arrives in hidden streamed blocks; take the one with the most paragraphs.
    let best: ReturnType<typeof $> | undefined;
    let bestCount = 0;
    $('div[id^="S:"]').each((_, el) => {
      const count = $(el).find('section p').length;
      if (count > bestCount) {
        bestCount = count;
        best = $(el).find('section').first();
      }
    });

    if (!best || bestCount === 0) {
      const page = $('main').text();
      if (/Unlock this chapter|Log in to read this chapter|Supporters can read/i.test(page)) {
        return '<p>🔒 This chapter is for supporters of iNovel Translation. It is not ' +
          'available in this plugin; you can read it on the site after unlocking it.</p>';
      }
      throw new Error('Chapter text not found on the page.');
    }

    const paras: string[] = [];
    best.find('p').each((_, el) => {
      const p = $(el);
      p.find('span').each((_, s) => {
        const span = $(s);
        const style = (span.attr('style') || '').toLowerCase();
        let inner = span.html() || '';
        if (style.indexOf('italic') >= 0) inner = '<i>' + inner + '</i>';
        if (style.indexOf('bold') >= 0 || style.indexOf('font-weight') >= 0) inner = '<b>' + inner + '</b>';
        span.replaceWith(inner);
      });
      const html = (p.html() || '').trim();
      if (html && p.text().trim()) paras.push('<p>' + html + '</p>');
    });

    // The translator's note card, when there is one, goes first.
    const notes: string[] = [];
    $('main div.rounded-xl').each((_, el) => {
      const card = $(el);
      if (!/^\s*Notes/i.test(card.text())) return;
      card.find('p').each((_, p) => {
        const t = $(p).text().trim();
        if (t) notes.push('<p><i>' + $('<div>').text(t).html() + '</i></p>');
      });
    });

    return (notes.length ? notes.join('') + '<hr>' : '') + paras.join('\n');
  }

  resolveUrl(path: string): string {
    return SITE + '/' + path.replace(/^\/+/, '');
  }
}

export default new INovelTranslationPlugin();
