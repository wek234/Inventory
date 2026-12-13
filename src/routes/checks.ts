// Outils > À vérifier : doublons, marques qui sont des produits, fiches non classées, modèles à uniformiser.
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { db } from '../db.js';
import { render, redirect, setFlash } from '../views.js';
import { audit } from '../services/audit.js';
import { Body, str, strs, id } from '../services/forms.js';
import { runChecks, ignoreCheck } from '../services/checks.js';
import { mergeModels, ignoreModelGroup, cleanModel } from '../services/models.js';
import { cleanBrand, ensureBrand, pruneUnusedBrands, resolveBrand } from '../services/brands.js';

export async function checkRoutes(app: FastifyInstance) {
  app.get('/verifier', async (req, reply) => {
    const checks = await runChecks();
    const brands = (await db.selectFrom('brands').select('name').execute()).map((b) => b.name).sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' }));
    return render(req, reply, 'checks', { title: 'À vérifier', checks, brands });
  });

  // « Ce n'est pas un problème » : le point n'est plus signalé.
  app.post('/verifier/ignorer', async (req, reply) => {
    const key = str(req.body as Body, 'key', 400);
    if (/^(serial|name|brandmodel):/.test(key)) {
      await ignoreCheck(key);
      setFlash(reply, 'ok', 'Ce point ne sera plus signalé.');
    }
    return redirect(req, reply, '/verifier');
  });

  // Uniformiser les modèles d'une marque.
  app.post('/verifier/modeles', async (req, reply) => {
    const body = req.body as Body;
    const brand = cleanBrand(str(body, 'brand', 200));
    const models = strs(body, 'm', 300).map(cleanModel).filter(Boolean);
    const target = cleanModel(str(body, 'target', 300));
    if (!brand || !models.includes(target) || models.length < 2) {
      setFlash(reply, 'erreur', 'Choisissez le modèle à garder.');
      return redirect(req, reply, '/verifier#modeles');
    }
    const changed = await mergeModels(brand, target, models);
    for (const i of changed) await audit(req, 'objet', i.id, 'modification', `Modèle uniformisé sur « ${i.name} »`, { Modèle: { avant: i.before, apres: target } });
    setFlash(reply, 'ok', `${brand} : ${models.filter((m) => m !== target).map((m) => `« ${m} »`).join(', ')} → « ${target} » (${changed.length} objet(s)).`);
    return redirect(req, reply, '/verifier#modeles');
  });

  app.post('/verifier/modeles/ignorer', async (req, reply) => {
    const body = req.body as Body;
    const brand = cleanBrand(str(body, 'brand', 200));
    const models = strs(body, 'm', 300).map(cleanModel).filter(Boolean);
    if (brand && models.length >= 2) {
      await ignoreModelGroup(brand, models);
      setFlash(reply, 'ok', `${models.map((m) => `« ${m} »`).join(' et ')} ne seront plus proposés au regroupement.`);
    }
    return redirect(req, reply, '/verifier#modeles');
  });

  // Une « marque » qui est un produit : ses objets prennent la vraie marque, et l'ancien nom passe au début du modèle.
  app.post('/verifier/marque-modele', async (req, reply) => {
    const body = req.body as Body;
    const bid = id(body.brand_id);
    const old = bid ? await db.selectFrom('brands').select(['id', 'name']).where('id', '=', bid).executeTakeFirst() : undefined;
    if (!old) return reply.callNotFound();
    const typed = cleanBrand(str(body, 'new_brand', 200));
    if (!typed || typed === old.name) {
      setFlash(reply, 'erreur', 'Indiquez la vraie marque.');
      return redirect(req, reply, '/verifier#marques');
    }
    const r = await resolveBrand(typed);
    const newBrand = r?.caseFixed ? r.name : typed;
    const prefix = str(body, 'prefix') === '1';
    const items = await db.selectFrom('items').select(['id', 'name', 'model']).where(sql<boolean>`items.brand COLLATE utf8mb4_bin = ${old.name}`).execute();
    await db.transaction().execute(async (trx) => {
      for (const i of items) {
        const model = prefix && !(i.model ?? '').toLocaleLowerCase('fr').startsWith(old.name.toLocaleLowerCase('fr')) ? cleanModel(`${old.name} ${i.model ?? ''}`) : i.model;
        await trx.updateTable('items').set({ brand: newBrand, model: model || null }).where('id', '=', i.id).execute();
      }
      await ensureBrand(newBrand, trx);
    });
    for (const i of items) {
      const model = prefix && !(i.model ?? '').toLocaleLowerCase('fr').startsWith(old.name.toLocaleLowerCase('fr')) ? cleanModel(`${old.name} ${i.model ?? ''}`) : i.model;
      const changes: Record<string, { avant: unknown; apres: unknown }> = { Marque: { avant: old.name, apres: newBrand } };
      if (model !== i.model) changes['Modèle'] = { avant: i.model, apres: model };
      await audit(req, 'objet', i.id, 'modification', `Marque corrigée sur « ${i.name} »`, changes);
    }
    await pruneUnusedBrands();
    setFlash(reply, 'ok', `« ${old.name} » → marque « ${newBrand} »${prefix ? `, « ${old.name} » ajouté au début du modèle` : ''} (${items.length} objet(s)).`);
    return redirect(req, reply, '/verifier#marques');
  });
}
