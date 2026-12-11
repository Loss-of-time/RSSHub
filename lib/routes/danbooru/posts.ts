import type { Context } from 'hono';
import { FetchError } from 'ofetch';

import InvalidParameterError from '@/errors/types/invalid-parameter';
import type { DataItem, Route } from '@/types';
import { ViewType } from '@/types';
import got from '@/utils/got';
import { getRouteLimit } from '@/utils/route-limit';
import { parseDate } from '@/utils/time';

const BASE_URL = 'https://danbooru.donmai.us';
const API_URL = `${BASE_URL}/posts.json`;
// Danbooru 在 Cloudflare 后面：从数据中心 IP 用浏览器 UA 访问会拿到 403 挑战页
// (`Just a moment...`)，而 RSSHub 默认会生成随机 Chrome UA，所以这里必须显式覆盖。
const USER_AGENT = 'RSSHub/1.0 (+http://github.com/DIYgod/RSSHub; like FeedFetcher-Google)';
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;
const DEFAULT_QUALITY = 'original';
// cdn.donmai.us 要求请求带 Referer，否则 403；阅读器默认整页 no-referrer，
// 所以图片统一走 RSSHub 自己的 /danbooru/img 代理（服务端补 Referer 取图）。
const IMAGE_PROXY_PATH = '/danbooru/img';

// 默认用当前请求的域名拼绝对地址（反向代理需透传 Host / X-Forwarded-Proto），
// 特殊部署可以用 DANBOORU_IMAGE_PROXY 显式覆盖。
function imageProxyBase(ctx: Context): string {
    const override = process.env.DANBOORU_IMAGE_PROXY;
    if (override) {
        return override.replace(/\/+$/, '');
    }
    const requested = new URL(ctx.req.url);
    const proto = ctx.req.header('x-forwarded-proto')?.split(',')[0]?.trim() || requested.protocol.replace(/:$/, '');
    const host = ctx.req.header('x-forwarded-host')?.split(',')[0]?.trim() || requested.host;
    return `${proto}://${host}${IMAGE_PROXY_PATH}`;
}

const FIELDS = [
    'id',
    'created_at',
    'file_url',
    'large_file_url',
    'preview_file_url',
    'file_ext',
    'file_size',
    'rating',
    'score',
    'source',
    'image_width',
    'image_height',
    'tag_string',
    'tag_string_artist',
    'tag_string_character',
    'tag_string_copyright',
    'media_asset',
].join(',');
const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif']);
const RATING_LABELS: Record<string, string> = {
    g: 'General',
    s: 'Sensitive',
    q: 'Questionable',
    e: 'Explicit',
};

interface DanbooruVariant {
    type: string;
    url: string;
    width?: number;
    height?: number;
    file_ext: string;
}

interface DanbooruPost {
    id: number;
    created_at: string;
    file_url?: string | null;
    large_file_url?: string | null;
    preview_file_url?: string | null;
    file_ext?: string | null;
    file_size?: number | null;
    rating?: string | null;
    score?: number | null;
    source?: string | null;
    image_width?: number | null;
    image_height?: number | null;
    tag_string?: string | null;
    tag_string_artist?: string | null;
    tag_string_character?: string | null;
    tag_string_copyright?: string | null;
    media_asset?: {
        variants?: DanbooruVariant[] | null;
    } | null;
}

type ImageQuality = 'original' | 'sample';

export const route: Route = {
    path: '/posts/:tags?',
    categories: ['anime'],
    view: ViewType.Pictures,
    example: '/danbooru/posts/yuri',
    parameters: {
        tags: '标签，多个标签用空格分隔（URL 里写作 `%20` 或 `+`）；Danbooru 匿名 API 一次最多只能搜 2 个标签',
        img: '图片质量：`original`（默认，原图）或 `sample`（最长边约 1280 的缩略图，省流量）',
    },
    features: {
        requireConfig: false,
        requirePuppeteer: false,
        antiCrawler: false,
        supportRadar: true,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
        nsfw: true,
    },
    radar: [
        {
            source: ['danbooru.donmai.us/posts'],
        },
    ],
    name: 'Posts',
    maintainers: ['Loss-of-time'],
    description: `- 最新投稿：\`/danbooru/posts\`
- 单标签：\`/danbooru/posts/yuri\`
- 两个标签：\`/danbooru/posts/yuri%20rating:general\`（yuri + 仅全年龄；不传分级则和 Danbooru 默认一样包含所有分级）
- 按热度 / 门槛筛选：\`/danbooru/posts/yuri%20score:>=100\`
- 改用缩略图省流量：\`/danbooru/posts/yuri?img=sample\`

**可选的 URL 参数**

- \`limit\`：返回条数，默认 20，可选 1 \\~ 200
- \`img\`：\`original\`（默认，原图 \`file_url\`）或 \`sample\`（最长边约 1280 的缩略图）

图片默认输出原图；视频（mp4/webm）和动图（ugoira）只显示 720×720 封面帧，点击图片到 Danbooru 原帖查看。

图片经本实例的 \`/danbooru/img\` 代理输出（服务端补上 Referer 再取图），所以阅读器设成 \`no-referrer\` 也能正常显示。`,
    handler,
};

async function handler(ctx: Context) {
    const tags = (ctx.req.param('tags') ?? '').trim().replaceAll('+', ' ');
    const limit = Math.min(getRouteLimit(ctx, DEFAULT_LIMIT), MAX_LIMIT);
    const quality: ImageQuality = ctx.req.query('img') === 'sample' ? 'sample' : DEFAULT_QUALITY;

    let response;
    try {
        response = await got(API_URL, {
            headers: {
                'user-agent': USER_AGENT,
                accept: 'application/json',
            },
            searchParams: {
                tags,
                limit,
                only: FIELDS,
            },
        });
    } catch (error) {
        if (error instanceof FetchError) {
            if (error.statusCode === 422) {
                throw new InvalidParameterError('Danbooru 匿名 API 最多只能同时搜索 2 个标签，请减少标签数量');
            }
            if (error.statusCode === 403) {
                throw new Error('Danbooru 返回 403（Cloudflare 挑战），请检查出口 IP 或 UA 是否被拦截', { cause: error });
            }
            if (error.statusCode === 429) {
                throw new Error('Danbooru API 触发限流（约 10 req/s），请降低刷新频率', { cause: error });
            }
        }
        throw error;
    }

    const posts: DanbooruPost[] = Array.isArray(response.data) ? response.data : [];
    const query = tags ? `?tags=${encodeURIComponent(tags)}` : '';

    const proxyBase = imageProxyBase(ctx);

    return {
        title: tags ? `Danbooru - ${tags}` : 'Danbooru - latest posts',
        link: `${BASE_URL}/posts${query}`,
        description: tags ? `Danbooru posts tagged ${tags}` : 'Danbooru latest posts',
        icon: `${BASE_URL}/favicon.ico`,
        logo: `${BASE_URL}/favicon.ico`,
        allowEmpty: true,
        item: posts.map((post) => toItem(post, quality, proxyBase)),
    };
}

function toItem(post: DanbooruPost, quality: ImageQuality, proxyBase: string): DataItem {
    const link = `${BASE_URL}/posts/${post.id}`;
    const image = proxiedImageUrl(imageUrl(post, quality), proxyBase);
    const artists = splitTags(post.tag_string_artist);

    return {
        title: itemTitle(post),
        link,
        id: String(post.id),
        guid: link,
        pubDate: parseDate(post.created_at),
        updated: parseDate(post.created_at),
        description: renderDescription(post, link, image),
        author: artists.length > 0 ? artists.map((artist) => humanize(artist)).join(', ') : undefined,
        category: splitTags(post.tag_string),
        image,
        media: image
            ? {
                  content: { url: image },
              }
            : undefined,
    };
}

function splitTags(value: string | null | undefined): string[] {
    return (value ?? '').split(' ').filter(Boolean);
}

function humanize(value: string): string {
    return value.replaceAll('_', ' ');
}

function isVideoPost(post: DanbooruPost): boolean {
    const ext = (post.file_ext ?? '').toLowerCase();
    return ext.length > 0 && !IMAGE_EXTENSIONS.has(ext);
}

function pickVariant(post: DanbooruPost, type: string): string | undefined {
    return post.media_asset?.variants?.find((variant) => variant.type === type && IMAGE_EXTENSIONS.has(variant.file_ext))?.url;
}

function imageUrl(post: DanbooruPost, quality: ImageQuality): string | undefined {
    if (!isVideoPost(post)) {
        if (quality === 'original') {
            return post.file_url || post.large_file_url || pickVariant(post, 'sample') || post.preview_file_url || undefined;
        }
        return post.large_file_url || post.file_url || pickVariant(post, 'sample') || post.preview_file_url || undefined;
    }
    return pickVariant(post, '720x720') || pickVariant(post, '360x360') || post.preview_file_url || undefined;
}

function proxiedImageUrl(url: string | undefined, proxyBase: string): string | undefined {
    if (!url) {
        return undefined;
    }
    try {
        const parsed = new URL(url);
        if (parsed.hostname !== 'cdn.donmai.us') {
            return url;
        }
        return `${proxyBase}${parsed.pathname}${parsed.search}`;
    } catch {
        return url;
    }
}

function itemTitle(post: DanbooruPost): string {
    const characters = splitTags(post.tag_string_character);
    const artists = splitTags(post.tag_string_artist);
    const characterPart =
        characters.length > 0
            ? `${characters
                  .slice(0, 2)
                  .map((character) => humanize(character))
                  .join(' & ')}${characters.length > 2 ? ` +${characters.length - 2}` : ''}`
            : `#${post.id}`;
    const artistPart = artists
        .slice(0, 2)
        .map((artist) => humanize(artist))
        .join(' & ');
    return artistPart ? `${characterPart} · ${artistPart}` : characterPart;
}

function renderDescription(post: DanbooruPost, link: string, image: string | undefined): string {
    const parts: string[] = [];

    if (image) {
        parts.push(`<p><a href="${escapeHtml(link)}"><img src="${escapeHtml(image)}" alt="Danbooru #${post.id}" loading="lazy"></a></p>`);
    }

    const meta = [
        RATING_LABELS[post.rating ?? ''] ?? post.rating ?? 'unknown',
        `Score ${post.score ?? 0}`,
        post.image_width && post.image_height ? `${post.image_width}×${post.image_height}` : '',
        (post.file_ext ?? '').toUpperCase(),
        formatSize(post.file_size),
    ].filter(Boolean);
    parts.push(`<p>${escapeHtml(meta.join(' · '))}</p>`);

    if (isVideoPost(post)) {
        parts.push(`<p>▶ ${post.file_ext === 'zip' ? '动图' : '视频'}，点击封面打开原帖</p>`);
    }

    parts.push(renderTagLine('Artist', post.tag_string_artist), renderTagLine('Characters', post.tag_string_character), renderTagLine('Copyright', post.tag_string_copyright));

    const tags = splitTags(post.tag_string);
    if (tags.length > 0) {
        parts.push(`<p>Tags: ${escapeHtml(tags.map((tag) => humanize(tag)).join(' '))}</p>`);
    }

    if (post.source && /^https?:\/\//i.test(post.source)) {
        let host = post.source;
        try {
            host = new URL(post.source).host;
        } catch {
            // keep the raw value
        }
        parts.push(`<p>Source: <a href="${escapeHtml(post.source)}">${escapeHtml(host)}</a></p>`);
    }

    return parts.filter(Boolean).join('\n');
}

function renderTagLine(label: string, value: string | null | undefined): string {
    const tags = splitTags(value);
    if (tags.length === 0) {
        return '';
    }
    return `<p>${label}: ${tags.map((tag) => `<a href="${escapeHtml(`${BASE_URL}/posts?tags=${encodeURIComponent(tag)}`)}">${escapeHtml(humanize(tag))}</a>`).join(', ')}</p>`;
}

function formatSize(bytes: number | null | undefined): string {
    if (typeof bytes !== 'number' || bytes <= 0) {
        return '';
    }
    if (bytes >= 1024 * 1024) {
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }
    return `${Math.round(bytes / 1024)} KB`;
}

function escapeHtml(value: string): string {
    return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
