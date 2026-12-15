import sharp from 'sharp';

interface ImageObject {
  key: string;
  body: Buffer;
  contentType: string;
}

// Sharp can report an animated PNG as one page. Its animation control
// chunk must precede the first image data chunk.
function isAnimatedPng(input: Buffer) {
  for (let offset = 8; offset + 12 <= input.length; offset += input.readUInt32BE(offset) + 12) {
    const type = input.toString('latin1', offset + 4, offset + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT') return false;
  }
  return false;
}

// The v1 filename tells the web client which smaller siblings exist.
// Only return the primary key to the editor after all siblings are stored.
export async function prepareAdminImage(
  baseKey: string,
  input: Buffer,
  mimeType: string,
): Promise<{ primary: ImageObject; previews: ImageObject[] }> {
  const image = sharp(input, { limitInputPixels: 50_000_000, failOn: 'warning' });
  const metadata = await image.metadata();
  if (!['jpeg', 'png', 'webp', 'gif'].includes(metadata.format) ||
      mimeType !== `image/${metadata.format}`) {
    throw new Error('Image format does not match its content type');
  }

  // A single-frame conversion would silently discard animation.
  if ((metadata.pages ?? 1) > 1 || (metadata.format === 'png' && isAnimatedPng(input))) {
    return {
      primary: { key: `${baseKey}.${metadata.format}`, body: input, contentType: mimeType },
      previews: [],
    };
  }

  const receipt = baseKey.startsWith('receipts/');
  // Render each size from the input to avoid compounding lossy compression.
  // Sharp strips EXIF (including GPS) after applying the camera orientation.
  const render = (width: number, quality: number) =>
    image.clone().autoOrient()
      .resize({ width, height: 2400, fit: 'inside', withoutEnlargement: true })
      .webp({ quality, effort: 4, smartSubsample: true })
      .toBuffer({ resolveWithObject: true });

  const { data, info } = await render(1600, receipt ? 85 : 81);
  const primary = {
    key: `${baseKey}.v1-${info.width}x${info.height}.webp`,
    body: data,
    contentType: 'image/webp',
  };
  const previews: ImageObject[] = [];
  for (const width of [480, 800]) {
    if (width >= info.width) break;
    const preview = await render(width, receipt ? 80 : 74);
    previews.push({
      key: `${baseKey}.v1-${width}w.webp`,
      body: preview.data,
      contentType: 'image/webp',
    });
  }
  return { primary, previews };
}
