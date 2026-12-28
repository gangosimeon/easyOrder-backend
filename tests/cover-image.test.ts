import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const { upload } = vi.hoisted(() => ({ upload: vi.fn() }));
vi.mock('cloudinary', () => ({ v2: { config: vi.fn(), uploader: { upload } } }));

import { PUT as updateMe } from '@/app/api/auth/me/route';
import { GET as getShop } from '@/app/api/public/shop/[slug]/route';
import { POST as uploadImage } from '@/app/api/upload/route';
import { createShop, freshIp, jsonRequest, TestShop } from './helpers';

const COVER = 'https://res.cloudinary.com/demo/image/upload/v1/couverture.jpg';

const update = (shop: TestShop, body: object) =>
  updateMe(jsonRequest('/api/auth/me', body, { token: shop.token, method: 'PUT' }));

async function publicCompany(shop: TestShop) {
  const res = await getShop(new Request(`http://localhost/api/public/shop/${shop.slug}`),
    { params: Promise.resolve({ slug: shop.slug }) });
  return (await res.json()).data.company;
}

describe('image de couverture', () => {
  it('absente par défaut : la vitrine garde la couleur de la boutique', async () => {
    const shop = await createShop('Awa', '70000101');
    expect(await publicCompany(shop)).toMatchObject({ coverImage: '', coverColor: '#a04343' });
  });

  it('enregistrée puis retirée par le commerçant, sans toucher à la couleur', async () => {
    const shop = await createShop('Awa', '70000102');
    const saved = await update(shop, { coverImage: COVER });
    expect((await saved.json()).data.coverImage).toBe(COVER);
    expect(await publicCompany(shop)).toMatchObject({ coverImage: COVER, coverColor: '#a04343' });

    // Une mise à jour qui n'en parle pas la conserve.
    await update(shop, { name: 'Awa Mode' });
    expect((await publicCompany(shop)).coverImage).toBe(COVER);

    expect((await update(shop, { coverImage: '' })).status).toBe(200);
    expect((await publicCompany(shop)).coverImage).toBe('');
  });

  it('mode d\'affichage : image en fond par défaut, « image seule » au choix, autre valeur refusée', async () => {
    const shop = await createShop('Awa', '70000105');
    expect((await publicCompany(shop)).coverMode).toBe('background');
    const saved = await update(shop, { coverImage: COVER, coverMode: 'banner' });
    expect((await saved.json()).data.coverMode).toBe('banner');
    expect((await publicCompany(shop)).coverMode).toBe('banner');
    expect((await update(shop, { coverMode: 'autre' })).status).toBe(400);
  });

  it.each(['data:image/png;base64,AAAA', 'http://exemple.com/a.jpg', 'https://127.0.0.1/a.jpg', 'javascript:alert(1)', 'a.jpg'])(
    'refuse %s', async value => {
      const shop = await createShop('Awa', '70000103');
      expect((await update(shop, { coverImage: value })).status).toBe(400);
    });
});

describe('envoi d\'une image', () => {
  beforeEach(() => { upload.mockReset().mockResolvedValue({ secure_url: COVER }); });

  async function send(shop: TestShop, usage?: string) {
    const form = new FormData();
    form.append('file', new File(['x'], 'a.png', { type: 'image/png' }));
    if (usage) form.append('usage', usage);
    const res = await uploadImage(new Request('http://localhost/api/upload', {
      method: 'POST', body: form, headers: { authorization: `Bearer ${shop.token}`, 'x-real-ip': freshIp() },
    }) as NextRequest);
    expect(res.status).toBe(200);
    return upload.mock.calls[0][1].transformation[0];
  }

  it('une couverture est gardée en 1600 px, les autres images en 800 px', async () => {
    const shop = await createShop('Awa', '70000104');
    expect(await send(shop, 'cover')).toMatchObject({ width: 1600, height: 1600, crop: 'limit' });
    upload.mockClear();
    expect(await send(shop)).toMatchObject({ width: 800, height: 800, crop: 'limit' });
  });
});
