import fs from 'node:fs/promises';
import path from 'node:path';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { config } from '../config.js';

const DEV_R2_DIR = path.resolve(process.cwd(), '.dev-r2');

let s3Client: S3Client | null = null;

function isR2Configured(): boolean {
  return Boolean(
    config.r2AccountId &&
      config.r2AccessKeyId &&
      config.r2SecretAccessKey &&
      config.r2BucketName,
  );
}

function getS3Client(): S3Client {
  if (!s3Client) {
    s3Client = new S3Client({
      region: 'auto',
      endpoint: `https://${config.r2AccountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: config.r2AccessKeyId,
        secretAccessKey: config.r2SecretAccessKey,
      },
    });
  }
  return s3Client;
}

export function resolveCdnUrl(key: string | null | undefined): string | null {
  if (!key) return null;
  if (/^https?:\/\//i.test(key)) return key;
  const cleanKey = key.replace(/^\/+/, '');
  return `${config.r2PublicUrl}/${cleanKey}`;
}

export interface UploadResult {
  key: string;
  url: string;
  mocked: boolean;
  bytes: number;
}

export async function uploadBufferToR2(params: {
  key: string;
  body: Buffer | Uint8Array;
  contentType: string;
  cacheControl?: string;
}): Promise<UploadResult> {
  const cleanKey = params.key.replace(/^\/+/, '');
  const buffer = Buffer.isBuffer(params.body) ? params.body : Buffer.from(params.body);

  if (isR2Configured()) {
    const client = getS3Client();
    await client.send(
      new PutObjectCommand({
        Bucket: config.r2BucketName,
        Key: cleanKey,
        Body: buffer,
        ContentType: params.contentType,
        CacheControl: params.cacheControl ?? 'public, max-age=31536000, immutable',
      }),
    );

    return {
      key: cleanKey,
      url: resolveCdnUrl(cleanKey)!,
      mocked: false,
      bytes: buffer.byteLength,
    };
  }

  // Graceful local dev fallback writing to ./.dev-r2
  const targetPath = path.resolve(DEV_R2_DIR, cleanKey);
  if (!targetPath.startsWith(DEV_R2_DIR)) {
    throw new Error('Invalid R2 object key');
  }
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, buffer);

  return {
    key: cleanKey,
    url: resolveCdnUrl(cleanKey)!,
    mocked: true,
    bytes: buffer.byteLength,
  };
}

export async function readDevR2Object(
  key: string,
): Promise<{ data: Buffer; contentType: string } | null> {
  const cleanKey = key.replace(/^\/+/, '');
  const targetPath = path.resolve(DEV_R2_DIR, cleanKey);
  if (!targetPath.startsWith(DEV_R2_DIR)) return null;

  try {
    const data = await fs.readFile(targetPath);
    const ext = path.extname(cleanKey).toLowerCase();
    const contentType =
      ext === '.png'
        ? 'image/png'
        : ext === '.jpg' || ext === '.jpeg'
          ? 'image/jpeg'
          : ext === '.webp'
            ? 'image/webp'
            : ext === '.gif'
              ? 'image/gif'
              : 'application/octet-stream';
    return { data, contentType };
  } catch {
    return null;
  }
}
