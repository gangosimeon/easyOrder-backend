// import { NextRequest, NextResponse } from 'next/server';
// import { writeFile, mkdir } from 'fs/promises';
// import path from 'path';
// import { randomUUID } from 'crypto';

// const MAX_SIZE_BYTES = 5 * 1024 * 1024;
// const ALLOWED_TYPES  = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

// export async function POST(request: NextRequest) {
//   try {
//     const formData = await request.formData();
//     const file = formData.get('file') as File | null;

//     if (!file || !file.size) {
//       return NextResponse.json({ error: 'Aucun fichier fourni' }, { status: 400 });
//     }

//     if (!ALLOWED_TYPES.includes(file.type)) {
//       return NextResponse.json({ error: 'Type de fichier non supporté (jpeg, png, webp, gif uniquement)' }, { status: 400 });
//     }

//     if (file.size > MAX_SIZE_BYTES) {
//       return NextResponse.json({ error: 'Fichier trop lourd (max 5 Mo)' }, { status: 400 });
//     }

//     const bytes  = await file.arrayBuffer();
//     const buffer = Buffer.from(bytes);

//     const ext      = file.name.split('.').pop()?.toLowerCase() ?? 'jpg';
//     const filename = `${randomUUID()}.${ext}`;

//     const uploadsDir = path.join(process.cwd(), 'public', 'uploads');
//     await mkdir(uploadsDir, { recursive: true });
//     await writeFile(path.join(uploadsDir, filename), buffer);

//     const baseUrl = (process.env.BACKEND_URL ?? 'https://easy-order.duckdns.org').replace(/\/$/, '');
//     const url     = `${baseUrl}/uploads/${filename}`;

//     return NextResponse.json({ url });
//   } catch (err) {
//     console.error('[upload] error:', err);
//     return NextResponse.json({ error: "Erreur lors de l'upload" }, { status: 500 });
//   }
// }


import { NextRequest, NextResponse } from 'next/server';
import { v2 as cloudinary } from 'cloudinary';
import { requireAuthUser } from '@/lib/auth';
import { checkRateLimit } from '@/lib/tracking-guard';

const MAX_SIZE_BYTES = 5 * 1024 * 1024;
const ALLOWED_TYPES  = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

/** Taille maximale enregistrée. Une couverture s'affiche sur toute la largeur : 800 px y seraient flous. */
const DEFAULT_SIZE = { width: 800, height: 800 };
const COVER_SIZE   = { width: 1600, height: 1600 };

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key:    process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure:     true,
});

export async function POST(request: NextRequest) {
  try {
    const authUser = await requireAuthUser(request);

    // Quota anti-abus (coût/stockage Cloudinary) : 20 uploads / heure / utilisateur.
    if (await checkRateLimit(`upload:${authUser.userId}`, 20, 60 * 60_000)) {
      return NextResponse.json({ error: 'Trop d\'uploads, réessayez plus tard' }, { status: 429 });
    }

    const formData = await request.formData();
    const file = formData.get('file') as File | null;

    if (!file || !file.size) {
      return NextResponse.json({ error: 'Aucun fichier fourni' }, { status: 400 });
    }

    if (!ALLOWED_TYPES.includes(file.type)) {
      return NextResponse.json({ error: 'Type de fichier non supporté (jpeg, png, webp, gif uniquement)' }, { status: 400 });
    }

    if (file.size > MAX_SIZE_BYTES) {
      return NextResponse.json({ error: 'Fichier trop lourd (max 5 Mo)' }, { status: 400 });
    }

    const bytes  = await file.arrayBuffer();
    const buffer = Buffer.from(bytes);
    const size   = formData.get('usage') === 'cover' ? COVER_SIZE : DEFAULT_SIZE;
    const base64 = `data:${file.type};base64,${buffer.toString('base64')}`;

    const result = await cloudinary.uploader.upload(base64, {
      folder:         'burkina-shop',
      transformation: [{ ...size, crop: 'limit', quality: 'auto' }],
    });

    return NextResponse.json({ url: result.secure_url });
  } catch (err) {
    const e = err as { message?: string };
    if (e.message === 'Non authentifié') {
      return NextResponse.json({ error: 'Non authentifié' }, { status: 401 });
    }
    console.error('[upload] error:', err);
    return NextResponse.json({ error: "Erreur lors de l'upload" }, { status: 500 });
  }
}
