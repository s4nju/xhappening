import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { prepareAdminImage } from '../src/services/admin-image.js';
import { inlineImage } from '../../web/src/lib/uploaded-image.js';

const base = `posters/2026-01-02/${crypto.randomUUID()}`;
const cdn = 'https://cdn.example/';

test('poster previews match the URLs requested by the site after orientation and resizing', async () => {
  const input = await sharp({
    create: { width: 1000, height: 2000, channels: 3, background: 'blue' },
  }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const { primary, previews } = await prepareAdminImage(base, input, 'image/jpeg');
  assert.equal(primary.key, `${base}.v1-1600x800.webp`);
  assert.equal(primary.contentType, 'image/webp');
  assert.equal(previews.length, 2);
  for (const [index, file] of [...previews, primary].entries()) {
    const meta = await sharp(file.body).metadata();
    assert.equal(meta.format, 'webp');
    assert.equal(meta.width, [480, 800, 1600][index]);
    assert.equal(meta.height, meta.width / 2);
    assert.equal(meta.exif, undefined);
  }
  const attrs = inlineImage(cdn + primary.key);
  assert.equal(attrs.src, cdn + previews[1].key);
  assert.equal(attrs.srcset, `${cdn}${previews[0].key} 480w, ${cdn}${previews[1].key} 800w`);
});

test('transparent receipts are never enlarged and only advertise available previews', async () => {
  for (const width of [320, 480, 600, 800]) {
    const input = await sharp({
      create: { width, height: 500, channels: 4, background: '#ffffff80' },
    }).png().toBuffer();
    const { primary, previews } = await prepareAdminImage(base.replace('posters', 'receipts'), input, 'image/png');
    const meta = await sharp(primary.body).metadata();
    assert.equal(meta.width, width);
    assert.ok(meta.hasAlpha);
    assert.equal(previews.length, width > 480 ? 1 : 0);
    const attrs = inlineImage(cdn + primary.key);
    assert.equal(attrs.src, cdn + primary.key);
    assert.equal(attrs.srcset, width > 480 ? `${cdn}${previews[0].key} 480w, ${attrs.src} ${width}w` : undefined);
  }
});

test('legacy images and animations retain their original source', async () => {
  const gif = await sharp(Buffer.from([255, 0, 0, 0, 0, 255]), {
    raw: { width: 1, height: 2, channels: 3, pageHeight: 1 },
  }).gif().toBuffer();
  const { primary, previews } = await prepareAdminImage(base, gif, 'image/gif');
  assert.deepEqual(primary.body, gif);
  assert.equal(previews.length, 0);
  for (const src of [cdn + primary.key, cdn + base + '.webp', cdn + 'external.png?v=1']) {
    assert.deepEqual(inlineImage(src), { src });
  }
});

test('rejects malformed images and mismatched file types', async () => {
  const input = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).png().toBuffer();
  await assert.rejects(prepareAdminImage(base, input, 'image/jpeg'));
  await assert.rejects(prepareAdminImage(base, Buffer.from('invalid'), 'image/png'));
});

test('preserves animated PNGs even when the decoder only sees the first frame', async () => {
  // Two 1x1 frames, red and blue.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAABAAAAAQAAAAAAAAAAAAEACgAAWn8w0AAAAAxJREFUeJxj+M/AAAADAQEAyf6S7wAAABpmY1RMAAAAAQAAAAEAAAABAAAAAAAAAAAAAQAKAADBDNoEAAAAEGZkQVQAAAACeJxjYGD4DwABAwEAaL/t9AAAAABJRU5ErkJggg==',
    'base64',
  );
  const { primary } = await prepareAdminImage(base, png, 'image/png');
  assert.deepEqual(primary.body, png);
});
