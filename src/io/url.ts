/** Return a normalized http(s) URL if the whole text is one, else null. */
export function parseUrl(text: string): string | null {
  const s = text.trim();
  if (!s || /\s/.test(s)) return null;
  const candidate = /^https?:\/\//i.test(s) ? s : /^www\.[^\s.]+\.[^\s]+$/i.test(s) ? 'https://' + s : null;
  if (!candidate) return null;
  try {
    return new URL(candidate).href;
  } catch {
    return null;
  }
}

/** URLs from a text/uri-list payload (comment lines start with #). */
export function parseUriList(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('#')) continue;
    const u = parseUrl(line);
    if (u) out.push(u);
  }
  return out;
}

/** Player URL for sites that offer an embeddable one. */
export function embedUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  let yt: string | null = null;
  if (host === 'youtu.be') yt = u.pathname.slice(1).split('/')[0];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const m = /^\/(?:shorts|embed|live)\/([^/]+)/.exec(u.pathname);
    yt = u.pathname === '/watch' ? u.searchParams.get('v') : m ? m[1] : null;
  }
  if (yt && /^[\w-]{6,20}$/.test(yt)) {
    const start = parseInt(u.searchParams.get('t') ?? u.searchParams.get('start') ?? '', 10);
    return `https://www.youtube-nocookie.com/embed/${yt}?autoplay=1${start > 0 ? `&start=${start}` : ''}`;
  }
  if (host === 'vimeo.com') {
    const m = /^\/(\d+)/.exec(u.pathname);
    if (m) return `https://player.vimeo.com/video/${m[1]}?autoplay=1`;
  }
  return null;
}
