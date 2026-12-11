# Local changes in this fork

A personal fork of [DIYgod/RSSHub](https://github.com/DIYgod/RSSHub). `master` mirrors upstream; the local delta
lives on the two branches below.

| Branch          | Contains                                                                       |
| --------------- | ------------------------------------------------------------------------------ |
| `master`        | upstream `master`, fast-forwarded only                                         |
| `bili-noembed`  | upstream + drop the embedded `<iframe>` player from Bilibili feed descriptions |
| `custom-routes` | `bili-noembed` + the `/danbooru/*` routes and image proxy                      |

## `bili-noembed`: no autoplaying player in Bilibili feeds

`lib/routes/bilibili/templates/description.tsx` no longer renders the `player.bilibili.com` /
`blackboard/html5mobileplayer.html` iframe. Feed readers such as FreshRSS embed the iframe as-is, and the player
starts playing by itself. The `/:embed?` URL parameter is still accepted for URL compatibility but renders nothing.

## `custom-routes`: Danbooru

- `/danbooru/posts/:tags?` reads `https://danbooru.donmai.us/posts.json` and emits inline images plus rating, score,
  size, artist, characters, copyright, tags and source.
    - `?img=original` (default) uses `file_url`; `?img=sample` falls back to `large_file_url` (longest edge ~1280).
    - `?limit=1..200`, default 20.
    - Multiple tags are space separated (`%20` or `+`). The anonymous API accepts at most two tags.
    - Video and ugoira posts show their 720×720 cover frame; nothing is embedded.
    - The request must use a non-browser `User-Agent`: Danbooru sits behind Cloudflare and answers 403 to browser UAs
      coming from datacenter IPs. RSSHub generates a random Chrome UA by default, so the route overrides it.
- `/danbooru/img/*` proxies `cdn.donmai.us` and adds the `Referer` the CDN requires. Readers commonly send
  `no-referrer` for the whole page, which makes every image 403, and a per-image `referrerpolicy` does not survive
  HTML sanitizers. The route therefore points images at this proxy.
    - Only `cdn.donmai.us` is allowed; redirects are followed at most 3 hops and must stay on that origin.
    - Clients that advertise `image/jxl` get a lossless JPEG XL conversion (`cjxl -d 0`, cached on disk); everybody
      else gets the original bytes. The Dockerfile installs `libjxl-tools` for this.
    - The absolute image base is derived from the incoming request. Behind a reverse proxy, forward `Host` and
      `X-Forwarded-Proto`. `DANBOORU_IMAGE_PROXY` overrides it with a fixed URL.

Encoding behaviour is covered in the commit messages of `custom-routes`.

No deployment scripts, hostnames, credentials or other instance-specific configuration are part of this repository.
