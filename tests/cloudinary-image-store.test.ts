import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CloudinaryProductImageStore, imageStoreFromEnv } from '@/lib/cloudinary-image-store';

/** Stockage des images de produits GestStock sur Cloudinary (lot 3, J9), pour le passage de synchronisation. */
describe('Stockage Cloudinary des images GestStock', () => {
  const VARIABLES = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of VARIABLES) saved[name] = process.env[name];
  });

  afterEach(() => {
    for (const name of VARIABLES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  function fakeUploader(result: { secure_url?: string } | Error) {
    const received: { options: Record<string, unknown>; data: Buffer[] } = { options: {}, data: [] };
    const uploader = {
      upload_stream: vi.fn((options: Record<string, unknown>, callback: (error: unknown, res?: unknown) => void) => {
        received.options = options;
        return {
          end: (data: Buffer) => {
            received.data.push(data);
            if (result instanceof Error) callback(result);
            else callback(undefined, result);
          },
        };
      }),
    };
    return { uploader, received };
  }

  it('image envoyée sous geststock/<id du produit>, remplacée à chaque version ; URL https rendue', async () => {
    const { uploader, received } = fakeUploader({ secure_url: 'https://res.cloudinary.com/x/image/upload/geststock/p.jpg' });
    const store = new CloudinaryProductImageStore(uploader);
    const data = Buffer.from([0xff, 0xd8, 0xff]);

    const url = await store.upload('3f2b6c1e-7a1d-4c6e-9f00-0123456789ab', data);

    expect(url).toBe('https://res.cloudinary.com/x/image/upload/geststock/p.jpg');
    expect(received.options).toMatchObject({
      folder: 'geststock', public_id: '3f2b6c1e-7a1d-4c6e-9f00-0123456789ab', overwrite: true, resource_type: 'image',
    });
    expect(received.data).toEqual([data]);
  });

  it.each(['../autre', 'a/b', '', 'x'.repeat(65)])('identifiant refusé (%s) : aucun envoi', async (id) => {
    const { uploader } = fakeUploader({ secure_url: 'https://x' });
    await expect(new CloudinaryProductImageStore(uploader).upload(id, Buffer.from([1]))).rejects.toThrow();
    expect(uploader.upload_stream).not.toHaveBeenCalled();
  });

  it('échec de Cloudinary ou réponse sans URL : erreur (le consommateur la journalise et garde l’ancienne image)', async () => {
    const failing = fakeUploader(new Error('quota'));
    await expect(new CloudinaryProductImageStore(failing.uploader).upload('p1', Buffer.from([1]))).rejects.toThrow();
    const empty = fakeUploader({});
    await expect(new CloudinaryProductImageStore(empty.uploader).upload('p1', Buffer.from([1]))).rejects.toThrow();
  });

  it('configuration : stockage seulement si les trois variables Cloudinary sont définies', () => {
    for (const name of VARIABLES) delete process.env[name];
    expect(imageStoreFromEnv()).toBeUndefined();
    process.env.CLOUDINARY_CLOUD_NAME = 'demo';
    process.env.CLOUDINARY_API_KEY = 'key';
    expect(imageStoreFromEnv()).toBeUndefined();
    process.env.CLOUDINARY_API_SECRET = 'secret';
    expect(imageStoreFromEnv()).toBeInstanceOf(CloudinaryProductImageStore);
  });
});
