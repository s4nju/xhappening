import { defineMiddleware } from 'astro:middleware';

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

function isPastIsoDate(isoDate: string): boolean {
  const todayUtc = new Date().toISOString().slice(0, 10);
  return isoDate < todayUtc;
}

export const onRequest = defineMiddleware(async (context, next) => {
  const url = context.url;
  const method = context.request.method;

  // 1. Canonical host redirect: www.xhappening.com -> xhappening.com (301)
  if (url.hostname === 'www.xhappening.com') {
    const target = new URL(url.href);
    target.protocol = 'https:';
    target.hostname = 'xhappening.com';
    return new Response(null, {
      status: 301,
      headers: {
        Location: target.toString(),
        ...SECURITY_HEADERS,
      },
    });
  }

  // 2. Strip trailing slashes on non-root GET/HEAD paths (301)
  if (
    (method === 'GET' || method === 'HEAD') &&
    url.pathname.length > 1 &&
    url.pathname.endsWith('/')
  ) {
    const target = new URL(url.href);
    target.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return new Response(null, {
      status: 301,
      headers: {
        Location: target.toString(),
        ...SECURITY_HEADERS,
      },
    });
  }

  const response = await next();
  const headers = new Headers(response.headers);

  // 3. Apply baseline security headers
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(key)) {
      headers.set(key, value);
    }
  }

  // 4. Ensure HTML responses declare UTF-8 charset explicitly
  const contentType = headers.get('Content-Type') ?? '';
  if (contentType === 'text/html') {
    headers.set('Content-Type', 'text/html; charset=utf-8');
  }

  // 5. Prevent search engines from indexing internal HTML partial fragments
  if (url.pathname.startsWith('/partials/')) {
    headers.set('X-Robots-Tag', 'noindex, nofollow');
  }

  // 6. Add edge caching for public SSR HTML pages when route hasn't set Cache-Control
  if (
    (method === 'GET' || method === 'HEAD') &&
    !headers.has('Cache-Control') &&
    contentType.startsWith('text/html')
  ) {
    if (response.status >= 400) {
      headers.set('Cache-Control', 'no-store');
    } else if (url.pathname === '/about' || url.pathname === '/submit') {
      headers.set('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
    } else if (url.pathname.startsWith('/day/')) {
      const datePart = url.pathname.slice('/day/'.length);
      if (/^\d{4}-\d{2}-\d{2}$/.test(datePart) && isPastIsoDate(datePart)) {
        headers.set('Cache-Control', 'public, s-maxage=1800, stale-while-revalidate=86400');
      } else {
        headers.set('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
      }
    } else {
      headers.set('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    }
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
});
