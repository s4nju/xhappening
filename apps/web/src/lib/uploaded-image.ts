// Only admin-image v1 keys guarantee preview files. Legacy and external
// images must keep their original URL, including any query parameters.
export function inlineImage(src: string) {
  const match = /\/(?:posters|receipts)\/\d{4}-\d{2}-\d{2}\/[a-f0-9-]{36}\.v1-(\d+)x(\d+)\.webp$/.exec(src);
  if (!match) return { src };

  const width = Number(match[1]);
  const height = Number(match[2]);
  const candidate = (size: number) => size === width
    ? src
    : src.replace(/\d+x\d+\.webp$/, `${size}w.webp`);
  const small = Math.min(width, 480);
  const large = Math.min(width, 800);
  return {
    src: candidate(large),
    width,
    height,
    ...(small < large && {
      srcset: `${candidate(small)} ${small}w, ${candidate(large)} ${large}w`,
      sizes: '(max-width: 768px) 92vw, 720px',
    }),
  };
}
