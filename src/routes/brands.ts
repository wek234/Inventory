// Classement > Marques : liste, orthographes à uniformiser, fiche d'une marque (informations, logo, page support).
import type { FastifyInstance } from 'fastify';
import { createReadStream, promises as fs } from 'node:fs';
import { sql } from 'kysely';
import { db } from '../db.js';
import { render, redirect, setFlash } from '../views.js';
import { audit } from '../services/audit.js';
import { Body, str, optStr, id } from '../services/forms.js';
import { config } from '../config.js';
import { brandGroups, brandUsage, cleanBrand, mergeBrands, logoPath, removeLogo, defaultSupportUrl, ignoreBrandGroup } from '../services/brands.js';
import { refreshBrand } from '../services/brandinfo.js';
import { checkMultipartCsrf } from '../auth.js';
import { fileTypeFromBuffer } from 'file-type';
import sharp from 'sharp';
import { randomToken } from '../security.js';
import { logoDir } from '../services/brands.js';

const STATUS_LABELS: Record<string, string> = {
  pending: 'recherche en attente',
  ok: 'trouvée sur Wikidata',
  notfound: 'introuvable sur Wikidata',
  error: 'erreur de recherche',
  manual: 'modifiée à la main',
  off: 'recherche désactivée',
};

const httpUrl = (s: string | null) => (s && /^https?:\/\/[^\s]+$/i.test(s) ? s.slice(0, 500) : null);

async function itemAuditForMerge(req: Parameters<typeof audit>[0], items: { id: number; name: string; before: string }[], after: string) {
  for (const i of items) {
    if (i.before === after) continue;
    await audit(req, 'objet', i.id, 'modification', `Marque uniformisée sur « ${i.name} »`, { Marque: { avant: i.before, apres: after } });
  }
}

export async function brandRoutes(app: FastifyInstance) {
  app.get('/marques', async (req, reply) => {
    const [brands, usage, groups] = await Promise.all([db.selectFrom('brands').selectAll().execute(), brandUsage(), brandGroups()]);
    const rows = brands
      .map((b) => ({ ...b, count: usage.get(b.name) ?? 0 }))
      .sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }) || a.name.localeCompare(b.name));
    return render(req, reply, 'brands/index', { title: 'Marques', brands: rows, groups, statusLabels: STATUS_LABELS, brandInfo: config.brandInfo });
  });

  // Uniformiser un groupe : les objets prennent l'orthographe choisie.
  app.post('/marques/uniformiser', async (req, reply) => {
    const body = req.body as Body;
    const targetId = id(body.target);
    const ids = String(body.ids ?? '')
      .split(',')
      .map((x) => id(x))
      .filter((x): x is number => x !== null);
    if (!targetId || !ids.includes(targetId) || ids.length < 2) {
      setFlash(reply, 'erreur', 'Choisissez l’orthographe à garder.');
      return redirect(req, reply, '/marques');
    }
    const before = await db.selectFrom('brands').select(['id', 'name']).where('id', 'in', ids).execute();
    const r = await mergeBrands(targetId, ids);
    if (!r) return reply.callNotFound();
    await itemAuditForMerge(req, r.items, r.target.name);
    const others = before.filter((b) => b.id !== targetId).map((b) => `« ${b.name} »`);
    await audit(req, 'marque', r.target.id, 'uniformisation', `${others.join(', ')} uniformisé en « ${r.target.name} »`, { objets: r.items.length });
    setFlash(reply, 'ok', `${others.join(', ')} → « ${r.target.name} » : ${r.items.length} objet(s) mis à jour.`);
    return redirect(req, reply, '/marques#uniformiser');
  });

  // « Ce ne sont pas les mêmes » : le groupe n'est plus proposé.
  app.post('/marques/ignorer', async (req, reply) => {
    const ids = String((req.body as Body).ids ?? '')
      .split(',')
      .map((x) => id(x))
      .filter((x): x is number => x !== null);
    const names = ids.length ? (await db.selectFrom('brands').select('name').where('id', 'in', ids).execute()).map((b) => b.name) : [];
    if (names.length >= 2) {
      await ignoreBrandGroup(names);
      setFlash(reply, 'ok', `${names.map((n) => `« ${n} »`).join(' et ')} ne seront plus proposés au regroupement.`);
    }
    return redirect(req, reply, '/marques#uniformiser');
  });

  app.get('/marques/:id', async (req, reply) => {
    const bid = id((req.params as Body).id);
    const brand = bid ? await db.selectFrom('brands').selectAll().where('id', '=', bid).executeTakeFirst() : undefined;
    if (!brand) return reply.callNotFound();
    const items = await db
      .selectFrom('items')
      .leftJoin('statuses', 'statuses.id', 'items.status_id')
      .select(['items.id', 'items.name', 'items.model', 'items.serial', 'statuses.name as status_name', 'statuses.color as status_color'])
      .where(sql<boolean>`items.brand COLLATE utf8mb4_bin = ${brand.name}`)
      .where('items.deleted_at', 'is', null)
      .orderBy('items.name')
      .execute();
    return render(req, reply, 'brands/show', { title: brand.name, brand, items, statusLabels: STATUS_LABELS, brandInfo: config.brandInfo, defaultSupport: defaultSupportUrl(brand.name) });
  });

  // Renommer et modifier les informations. Un nom déjà pris par une autre marque fusionne les deux.
  app.post('/marques/:id', async (req, reply) => {
    const bid = id((req.params as Body).id);
    const brand = bid ? await db.selectFrom('brands').selectAll().where('id', '=', bid).executeTakeFirst() : undefined;
    if (!brand) return reply.callNotFound();
    const body = req.body as Body;
    const name = cleanBrand(str(body, 'name', 200));
    if (!name) {
      setFlash(reply, 'erreur', 'Le nom de la marque est obligatoire.');
      return redirect(req, reply, `/marques/${brand.id}`);
    }
    const website = optStr(body, 'website', 500);
    const support = optStr(body, 'support_url', 500);
    if ((website && !httpUrl(website)) || (support && !httpUrl(support))) {
      setFlash(reply, 'erreur', 'Les adresses doivent commencer par http:// ou https://.');
      return redirect(req, reply, `/marques/${brand.id}`);
    }
    const info = {
      website: httpUrl(website),
      support_url: httpUrl(support),
      country: optStr(body, 'country', 120),
      description: optStr(body, 'description', 500),
    };
    const infoChanged = (['website', 'support_url', 'country', 'description'] as const).some((k) => (brand[k] ?? null) !== info[k]);
    const changes: Record<string, { avant: unknown; apres: unknown }> = {};
    for (const [k, l] of [['website', 'Site'], ['support_url', 'Page support'], ['country', 'Pays'], ['description', 'Description']] as const) {
      if ((brand[k] ?? null) !== info[k]) changes[l] = { avant: brand[k], apres: info[k] };
    }
    // Une saisie à la main ne sera plus écrasée par la recherche automatique.
    const status = infoChanged && brand.info_status !== 'off' ? 'manual' : brand.info_status;
    await db.updateTable('brands').set({ ...info, info_status: status }).where('id', '=', brand.id).execute();

    if (name !== brand.name) {
      const existing = await db.selectFrom('brands').select(['id', 'name']).where('name', '=', name).executeTakeFirst();
      if (existing) {
        // Le nom existe déjà : cette marque rejoint l'autre.
        const r = await mergeBrands(existing.id, [brand.id]);
        if (r) {
          await itemAuditForMerge(req, r.items, r.target.name);
          await audit(req, 'marque', existing.id, 'uniformisation', `« ${brand.name} » regroupé avec « ${existing.name} »`, { objets: r.items.length });
          setFlash(reply, 'ok', `« ${brand.name} » regroupé avec « ${existing.name} » : ${r.items.length} objet(s) mis à jour.`);
        }
        return redirect(req, reply, `/marques/${existing.id}`);
      }
      const items = await db
        .selectFrom('items')
        .select(['id', 'name'])
        .where(sql<boolean>`items.brand COLLATE utf8mb4_bin = ${brand.name}`)
        .execute();
      await db.transaction().execute(async (trx) => {
        await trx.updateTable('brands').set({ name }).where('id', '=', brand.id).execute();
        await trx.updateTable('items').set({ brand: name }).where(sql<boolean>`items.brand COLLATE utf8mb4_bin = ${brand.name}`).execute();
      });
      await itemAuditForMerge(req, items.map((i) => ({ ...i, before: brand.name })), name);
      changes['Nom'] = { avant: brand.name, apres: name };
    }
    if (Object.keys(changes).length) await audit(req, 'marque', brand.id, 'modification', `Marque « ${name} » modifiée`, changes);
    setFlash(reply, 'ok', Object.keys(changes).length ? 'Marque enregistrée.' : 'Aucune modification.');
    return redirect(req, reply, `/marques/${brand.id}`);
  });

  // Relancer la recherche sur Internet (remplace les informations trouvées, même saisies à la main).
  app.post('/marques/:id/rechercher', async (req, reply) => {
    const bid = id((req.params as Body).id);
    const brand = bid ? await db.selectFrom('brands').select(['id', 'name']).where('id', '=', bid).executeTakeFirst() : undefined;
    if (!brand) return reply.callNotFound();
    if (!config.brandInfo) {
      setFlash(reply, 'erreur', 'La recherche sur Internet est désactivée (BRAND_INFO=0).');
      return redirect(req, reply, `/marques/${brand.id}`);
    }
    const r = await refreshBrand(brand.id, true);
    const msg = { ok: 'Informations mises à jour depuis Wikidata.', notfound: 'Aucune entreprise correspondante trouvée sur Wikidata.', error: 'La recherche a échoué (voir le détail ci-dessous).', skipped: 'Recherche ignorée.' }[r];
    setFlash(reply, r === 'ok' ? 'ok' : 'erreur', msg);
    return redirect(req, reply, `/marques/${brand.id}`);
  });

  // Logo envoyé à la main (marque introuvable sur Wikidata, ou logo à remplacer) : PNG, JPEG, WebP, GIF ou SVG, converti en PNG 256 px.
  app.post('/marques/:id/logo', async (req, reply) => {
    const bid = id((req.params as Body).id);
    const brand = bid ? await db.selectFrom('brands').select(['id', 'name', 'logo_name', 'info_status']).where('id', '=', bid).executeTakeFirst() : undefined;
    if (!brand) return reply.callNotFound();
    if (!req.isMultipart()) return reply.code(400).send('Formulaire invalide');
    const back = () => redirect(req, reply, `/marques/${brand.id}`);
    let csrfOk = false;
    let buf: Buffer | null = null;
    try {
      for await (const part of req.parts()) {
        if (!csrfOk) {
          if (part.type === 'field' && part.fieldname === '_csrf' && checkMultipartCsrf(req, part.value)) {
            csrfOk = true;
            continue;
          }
          return reply.code(403).type('text/plain; charset=utf-8').send('Jeton de sécurité invalide ou expiré. Rechargez la page et recommencez.');
        }
        if (part.type === 'file') {
          const b = await part.toBuffer();
          if (!buf && b.length) buf = b;
        }
      }
    } catch {
      setFlash(reply, 'erreur', 'Fichier trop volumineux.');
      return back();
    }
    if (!buf) {
      setFlash(reply, 'erreur', 'Choisissez une image.');
      return back();
    }
    const ft = await fileTypeFromBuffer(buf);
    const head = buf.subarray(0, 4096).toString('utf8');
    const isSvg = !ft && /<svg[\s>]/i.test(head) && buf.length < 2 * 1024 * 1024;
    if (!(ft && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(ft.mime)) && !isSvg) {
      setFlash(reply, 'erreur', 'Format non accepté : PNG, JPEG, WebP, GIF ou SVG.');
      return back();
    }
    if (isSvg && /<!ENTITY|href\s*=\s*["']\s*(?:https?:|file:|data:|\/)|url\(\s*["']?\s*(?:https?:|file:|data:|\/)|@import/i.test(buf.toString('utf8'))) {
      setFlash(reply, 'erreur', 'Ce SVG fait appel à des ressources externes : exportez-le en PNG.');
      return back();
    }
    let png: Buffer;
    try {
      png = await sharp(buf, { limitInputPixels: 25_000_000, density: isSvg ? 144 : undefined }).resize(256, 256, { fit: 'inside', withoutEnlargement: !isSvg }).png().toBuffer();
    } catch {
      setFlash(reply, 'erreur', 'Image illisible.');
      return back();
    }
    const name = `${randomToken(18)}.png`;
    await fs.mkdir(logoDir(), { recursive: true, mode: 0o750 });
    await fs.writeFile(logoPath(name), png, { mode: 0o640 });
    await db.updateTable('brands').set({ logo_name: name, info_status: brand.info_status === 'off' ? 'off' : 'manual' }).where('id', '=', brand.id).execute();
    await removeLogo(brand.logo_name);
    await audit(req, 'marque', brand.id, 'modification', `Logo de « ${brand.name} » envoyé à la main`);
    setFlash(reply, 'ok', 'Logo enregistré.');
    return back();
  });

  app.post('/marques/:id/logo/supprimer', async (req, reply) => {
    const bid = id((req.params as Body).id);
    const brand = bid ? await db.selectFrom('brands').select(['id', 'logo_name', 'info_status']).where('id', '=', bid).executeTakeFirst() : undefined;
    if (!brand) return reply.callNotFound();
    await db.updateTable('brands').set({ logo_name: null, info_status: brand.info_status === 'off' ? 'off' : 'manual' }).where('id', '=', brand.id).execute();
    await removeLogo(brand.logo_name);
    setFlash(reply, 'ok', 'Logo retiré.');
    return redirect(req, reply, `/marques/${brand.id}`);
  });

  // Supprimer une marque qui n'est plus utilisée par aucun objet (corbeille comprise).
  app.post('/marques/:id/supprimer', async (req, reply) => {
    const bid = id((req.params as Body).id);
    const brand = bid ? await db.selectFrom('brands').selectAll().where('id', '=', bid).executeTakeFirst() : undefined;
    if (!brand) return reply.callNotFound();
    const used = await db.selectFrom('items').select('id').where(sql<boolean>`items.brand COLLATE utf8mb4_bin = ${brand.name}`).executeTakeFirst();
    if (used) {
      setFlash(reply, 'erreur', 'Des objets portent encore cette marque (corbeille comprise).');
      return redirect(req, reply, `/marques/${brand.id}`);
    }
    await db.deleteFrom('brands').where('id', '=', brand.id).execute();
    await removeLogo(brand.logo_name);
    await audit(req, 'marque', brand.id, 'suppression', `Marque « ${brand.name} » supprimée`);
    setFlash(reply, 'ok', `Marque « ${brand.name} » supprimée.`);
    return redirect(req, reply, '/marques');
  });

  // Logo (servi aussi aux comptes en lecture seule, pour les fiches).
  app.get('/marques/:id/logo', async (req, reply) => {
    const bid = id((req.params as Body).id);
    const brand = bid ? await db.selectFrom('brands').select(['logo_name']).where('id', '=', bid).executeTakeFirst() : undefined;
    if (!brand?.logo_name || !/^[A-Za-z0-9_-]+\.png$/.test(brand.logo_name)) return reply.code(404).send();
    const file = logoPath(brand.logo_name);
    try {
      await fs.access(file);
    } catch {
      return reply.code(404).send();
    }
    return reply.header('Content-Type', 'image/png').header('Cache-Control', 'private, max-age=86400').header('X-Content-Type-Options', 'nosniff').send(createReadStream(file));
  });
}
