import { v2 as cloudinary } from 'cloudinary';

import type { ProductImageStore } from '@/services/catalog-consumer.service';

/**
 * Stockage des images de produits GestStock sur Cloudinary (lot 3, J9), utilisé par le passage de synchronisation.
 * Une image par produit GestStock : `geststock/<id du produit>`, remplacée à chaque nouvelle version (le
 * consommateur ne la retélécharge que si son empreinte change).
 */

/** Identifiant de produit GestStock accepté comme nom de fichier (UUID en pratique) : pas de `/` ni de `..`. */
const PRODUCT_ID = /^[A-Za-z0-9_-]{1,64}$/;

interface UploadStream {
  end(data: Buffer): void;
}

/** Sous-ensemble de `cloudinary.uploader` utilisé (injecté dans les tests). */
export interface CloudinaryUploader {
  upload_stream(
    options: Record<string, unknown>,
    callback: (error: unknown, result?: { secure_url?: string }) => void
  ): UploadStream;
}

export class CloudinaryProductImageStore implements ProductImageStore {
  constructor(private readonly uploader: CloudinaryUploader = cloudinary.uploader as unknown as CloudinaryUploader) {}

  upload(externalProductId: string, data: Buffer): Promise<string> {
    if (!PRODUCT_ID.test(externalProductId)) {
      return Promise.reject(new Error('Identifiant de produit GestStock invalide pour une image.'));
    }
    return new Promise((resolve, reject) => {
      const stream = this.uploader.upload_stream(
        { folder: 'geststock', public_id: externalProductId, overwrite: true, resource_type: 'image' },
        (error, result) => {
          if (error) reject(new Error('Envoi de l’image à Cloudinary refusé.'));
          else if (!result?.secure_url) reject(new Error('Réponse de Cloudinary sans URL.'));
          else resolve(result.secure_url);
        }
      );
      stream.end(data);
    });
  }
}

/**
 * Stockage configuré depuis `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` et `CLOUDINARY_API_SECRET` (mêmes variables
 * que `/api/upload`). Sans elles : `undefined`, les images ne sont pas copiées (empreinte et ETag tout de même suivis).
 */
export function imageStoreFromEnv(): ProductImageStore | undefined {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
  const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
  const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();
  if (!cloudName || !apiKey || !apiSecret) return undefined;
  cloudinary.config({ cloud_name: cloudName, api_key: apiKey, api_secret: apiSecret, secure: true });
  return new CloudinaryProductImageStore();
}
