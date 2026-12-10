import type { Context } from 'hono';

/**
 * Danbooru 图片直通代理。
 *
 * cdn.donmai.us 前面挂了 Cloudflare 的防盗链规则：请求没有 Referer 时返回 403，
 * 「跨站图片 + 空 Referer」是最常见的情况。而 FreshRSS 这类阅读器默认整页
 * `no-referrer`（FreshRSS 的 allow_referrer 是全局开关），又没办法逐张图指定
 * referrerpolicy（FreshRSS 的 HTML 消毒器会把该属性删掉）。
 *
 * 所以这里由服务器补上 Referer 去取图，再把字节原样吐给客户端：
 * 图片地址不再依赖客户端发什么 Referer，手机端/第三方阅读器也能显示。
 *
 * 只允许 cdn.donmai.us，避免变成任意 URL 的开放代理。
 */
const UPSTREAM_ORIGIN = 'https://cdn.donmai.us';
const UPSTREAM_REFERER = 'https://danbooru.donmai.us/';
const USER_AGENT = 'RSSHub/1.0 (+http://github.com/DIYgod/RSSHub; like FeedFetcher-Google)';
export const DANBOORU_IMAGE_PREFIX = '/danbooru/img';
const MAX_REDIRECTS = 3;

export async function danbooruImageHandler(ctx: Context): Promise<Response> {
    const requestUrl = new URL(ctx.req.url);
    const suffix = requestUrl.pathname.slice(DANBOORU_IMAGE_PREFIX.length);
    if (!suffix || suffix === '/') {
        return new Response('not found', { status: 404 });
    }

    let target: URL;
    try {
        target = new URL(`${UPSTREAM_ORIGIN}${suffix}${requestUrl.search}`);
    } catch {
        return new Response('bad request', { status: 400 });
    }
    if (target.origin !== UPSTREAM_ORIGIN) {
        return new Response('forbidden', { status: 403 });
    }

    try {
        const upstream = await fetchUpstream(target);
        if (!upstream.ok) {
            return new Response(null, { status: upstream.status });
        }

        const headers = new Headers();
        const contentType = upstream.headers.get('content-type') ?? '';
        headers.set('content-type', contentType.startsWith('image/') ? contentType : 'application/octet-stream');
        const contentLength = upstream.headers.get('content-length');
        if (contentLength) {
            headers.set('content-length', contentLength);
        }
        const etag = upstream.headers.get('etag');
        if (etag) {
            headers.set('etag', etag);
        }
        headers.set('cache-control', 'public, max-age=604800');
        headers.set('x-content-type-options', 'nosniff');

        return new Response(upstream.body, { status: 200, headers });
    } catch {
        return new Response('upstream error', { status: 502 });
    }
}

async function fetchUpstream(url: URL, redirectsLeft = MAX_REDIRECTS): Promise<Response> {
    const response = await fetch(url, {
        headers: {
            referer: UPSTREAM_REFERER,
            'user-agent': USER_AGENT,
            accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        },
        redirect: 'manual',
    });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
        if (redirectsLeft <= 0) {
            throw new Error('too many redirects');
        }
        const next = new URL(location, url);
        if (next.origin !== UPSTREAM_ORIGIN) {
            throw new Error('unexpected redirect target');
        }
        return fetchUpstream(next, redirectsLeft - 1);
    }
    return response;
}
