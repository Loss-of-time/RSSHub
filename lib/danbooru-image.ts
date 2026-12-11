import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { Context } from 'hono';

import { sha1 } from '@/utils/hash';
import logger from '@/utils/logger';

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
 * 另外按 Accept 做格式协商：客户端声明 `image/jxl` 且源图是 JPEG/PNG 时，
 * 用 cjxl 无损转成 JPEG XL（JPEG 源是无损 JPEG 重压缩，体积约原图 80–90%；
 * PNG 源无损重编码，通常减半）。其余客户端原样返回，不做任何有损处理。
 *
 * 只允许 cdn.donmai.us，避免变成任意 URL 的开放代理。
 */
const UPSTREAM_ORIGIN = 'https://cdn.donmai.us';
const UPSTREAM_REFERER = 'https://danbooru.donmai.us/';
const USER_AGENT = 'RSSHub/1.0 (+http://github.com/DIYgod/RSSHub; like FeedFetcher-Google)';
export const DANBOORU_IMAGE_PREFIX = '/danbooru/img';
const MAX_REDIRECTS = 3;

// 转码缓存：默认放在容器内 /app 下（compose 里挂了命名卷），也可用环境变量改到别处
const PREFERRED_CACHE_DIR = process.env.DANBOORU_IMAGE_CACHE ?? '/app/.danbooru-image-cache';
let resolvedCacheDir: string | undefined;
const CACHE_VERSION = 'jxl1';
const CACHE_MAX_BYTES = Number(process.env.DANBOORU_IMAGE_CACHE_MAX_MB ?? 512) * 1024 * 1024;
const TRANSCODE_TIMEOUT_MS = Number(process.env.DANBOORU_IMAGE_TRANSCODE_TIMEOUT_MS ?? 60000);
const MAX_CONCURRENT_TRANSCODES = Number(process.env.DANBOORU_IMAGE_CONCURRENCY ?? 2);

const CJXL = process.env.CJXL_PATH ?? 'cjxl';
const TRANSCODABLE_TYPES = new Set(['image/jpeg', 'image/png']);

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

    const acceptsJxl = wantsJxl(ctx.req.header('accept'));
    if (acceptsJxl) {
        const cached = await readCachedJxl(target);
        if (cached) {
            return jxlResponse(cached);
        }
    }

    let upstream: Response;
    try {
        upstream = await fetchUpstream(target);
    } catch {
        return new Response('upstream error', { status: 502 });
    }
    if (!upstream.ok) {
        return new Response(null, { status: upstream.status });
    }

    const contentType = (upstream.headers.get('content-type') ?? '').toLowerCase().split(';', 1)[0].trim();
    if (!acceptsJxl || !TRANSCODABLE_TYPES.has(contentType)) {
        return streamThrough(upstream, contentType);
    }

    const source = Buffer.from(await upstream.arrayBuffer());
    let body: Buffer = source;
    let servedType = contentType;
    try {
        body = await transcodeCached(target, source, contentType);
        servedType = 'image/jxl';
    } catch (error) {
        logger.warn(`danbooru image: 转码失败，回退原图 (${target.pathname}): ${(error as Error).message}`);
    }

    return servedType === 'image/jxl' ? jxlResponse(body) : binarResponse(body, servedType);
}

function jxlResponse(body: Buffer): Response {
    return binarResponse(body, 'image/jxl');
}

function binarResponse(body: Buffer, contentType: string): Response {
    const headers = new Headers();
    headers.set('content-type', contentType);
    headers.set('content-length', String(body.byteLength));
    headers.set('cache-control', 'public, max-age=604800');
    headers.set('vary', 'accept');
    headers.set('x-content-type-options', 'nosniff');
    return new Response(new Uint8Array(body), { status: 200, headers });
}

function wantsJxl(accept: string | undefined): boolean {
    if (!accept) {
        return false;
    }
    return accept.split(',').some((part) => part.split(';', 1)[0].trim().toLowerCase() === 'image/jxl');
}

function streamThrough(upstream: Response, contentType: string): Response {
    const headers = new Headers();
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
    headers.set('vary', 'accept');
    headers.set('x-content-type-options', 'nosniff');
    return new Response(upstream.body, { status: 200, headers });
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

function cacheKey(target: URL): string {
    return sha1(`${CACHE_VERSION}:${target.pathname}${target.search}`);
}

async function readCachedJxl(target: URL): Promise<Buffer | undefined> {
    try {
        const cacheDir = await resolveCacheDir();
        return await readFile(path.join(cacheDir, `${cacheKey(target)}.jxl`));
    } catch {
        return undefined;
    }
}

async function transcodeCached(target: URL, source: Buffer, contentType: string): Promise<Buffer> {
    const key = cacheKey(target);
    const encoded = await withTranscodeSlot(() => encodeJxl(source, contentType, key));
    const cacheDir = await resolveCacheDir();
    await saveCache(path.join(cacheDir, `${key}.jxl`), encoded);
    return encoded;
}

async function encodeJxl(source: Buffer, contentType: string, key: string): Promise<Buffer> {
    const extension = contentType === 'image/png' ? 'png' : 'jpg';
    const inputPath = path.join(tmpdir(), `danbooru-${key}.${extension}`);
    const outputPath = path.join(tmpdir(), `danbooru-${key}.jxl`);
    try {
        await writeFile(inputPath, source);
        // -d 0：无损；JPEG 输入时 cjxl 会做无损 JPEG 重压缩，解出来的像素与源文件完全一致
        await runCommand(CJXL, [inputPath, outputPath, '-d', '0'], TRANSCODE_TIMEOUT_MS);
        return await readFile(outputPath);
    } finally {
        await Promise.allSettled([rm(inputPath, { force: true }), rm(outputPath, { force: true })]);
    }
}

function runCommand(command: string, args: string[], timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`${command} 超时（${timeoutMs}ms）`));
        }, timeoutMs);
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
        });
        child.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`${command} 退出码 ${code}: ${stderr.trim().slice(0, 300)}`));
            }
        });
    });
}

let activeTranscodes = 0;
const waitingTranscodes: Array<() => void> = [];

async function withTranscodeSlot<T>(task: () => Promise<T>): Promise<T> {
    if (activeTranscodes >= MAX_CONCURRENT_TRANSCODES) {
        await new Promise<void>((resolve) => {
            waitingTranscodes.push(resolve);
        });
    }
    activeTranscodes++;
    try {
        return await task();
    } finally {
        activeTranscodes--;
        waitingTranscodes.shift()?.();
    }
}

async function saveCache(cachedPath: string, body: Buffer): Promise<void> {
    try {
        // 先写临时文件再 rename，避免并发读到半截文件
        await writeFile(`${cachedPath}.tmp`, body);
        await rename(`${cachedPath}.tmp`, cachedPath);
    } catch {
        // 缓存写失败不影响本次响应
    }
    if (body.byteLength >= 1024 * 1024) {
        void pruneCache();
    }
}

async function resolveCacheDir(): Promise<string> {
    if (resolvedCacheDir) {
        return resolvedCacheDir;
    }
    const fallback = path.join(tmpdir(), 'danbooru-image-cache');
    try {
        await mkdir(PREFERRED_CACHE_DIR, { recursive: true });
        resolvedCacheDir = PREFERRED_CACHE_DIR;
    } catch {
        // 容器外（本地 dev）没有 /app，退到系统临时目录
        await mkdir(fallback, { recursive: true });
        resolvedCacheDir = fallback;
    }
    return resolvedCacheDir;
}

let pruneInFlight = false;

async function pruneCache(): Promise<void> {
    if (pruneInFlight) {
        return;
    }
    pruneInFlight = true;
    try {
        const cacheDir = await resolveCacheDir();
        const entries = await readdir(cacheDir);
        const stats = await Promise.all(
            entries
                .filter((name) => name.endsWith('.jxl'))
                .map(async (name) => {
                    const filePath = path.join(cacheDir, name);
                    try {
                        const info = await stat(filePath);
                        return { path: filePath, size: info.size, mtimeMs: info.mtimeMs };
                    } catch {
                        return null; // 文件刚好被删，忽略
                    }
                })
        );
        const files = stats.filter((file): file is { path: string; size: number; mtimeMs: number } => file !== null);
        let total = files.reduce((sum, file) => sum + file.size, 0);
        if (total <= CACHE_MAX_BYTES) {
            return;
        }
        files.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const victims: string[] = [];
        for (const file of files) {
            if (total <= CACHE_MAX_BYTES) {
                break;
            }
            victims.push(file.path);
            total -= file.size;
        }
        await Promise.all(victims.map((filePath) => rm(filePath, { force: true })));
    } catch (error) {
        logger.warn(`danbooru image: 清理缓存失败：${(error as Error).message}`);
    } finally {
        pruneInFlight = false;
    }
}
