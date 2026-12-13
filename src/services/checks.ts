// Outils > À vérifier : points de qualité des données.
import { sql } from 'kysely';
import { db } from '../db.js';
import { brandKey } from './brands.js';
import { modelGroups, type ModelGroup } from './models.js';

const IGNORED_KEY = 'checks_ignored';

export async function ignoredChecks(): Promise<Set<string>> {
  const row = await db.selectFrom('app_meta').select('v').where('k', '=', IGNORED_KEY).executeTakeFirst();
  try {
    return new Set(JSON.parse(row?.v ?? '[]'));
  } catch {
    return new Set();
  }
}

export async function ignoreCheck(key: string) {
  const set = await ignoredChecks();
  set.add(key.slice(0, 400));
  const v = JSON.stringify([...set].slice(-3000));
  await db.insertInto('app_meta').values({ k: IGNORED_KEY, v }).onDuplicateKeyUpdate({ v }).execute();
}

interface ItemRef {
  id: number;
  name: string;
  brand: string | null;
  model: string | null;
  serial: string | null;
}

export interface DuplicateGroup {
  key: string;
  label: string;
  items: ItemRef[];
}

export interface BrandAsModel {
  id: number;
  name: string;
  count: number;
  maker: string | null;
  reason: string;
  examples: string[];
}

export interface Checks {
  serials: DuplicateGroup[];
  names: DuplicateGroup[];
  brandsAsModels: BrandAsModel[];
  models: ModelGroup[];
  unclassified: { noCategory: number; noLocation: number; toSort: number; toSortId: number | null };
  total: number;
}

export async function runChecks(): Promise<Checks> {
  const ignored = await ignoredChecks();
  const items = await db
    .selectFrom('items')
    .select(['id', 'name', sql<string | null>`items.brand COLLATE utf8mb4_bin`.as('brand'), 'model', 'serial', 'category_id', 'location_id'])
    .where('deleted_at', 'is', null)
    .orderBy('name')
    .execute();

  // N° de série en double (même marque ; casse et espaces ignorés).
  const bySerial = new Map<string, ItemRef[]>();
  for (const i of items) {
    if (!i.serial) continue;
    const s = i.serial.replace(/\s+/g, '').toUpperCase();
    if (!s) continue;
    const k = `serial:${i.brand ?? ''}|${s}`;
    bySerial.set(k, [...(bySerial.get(k) ?? []), i]);
  }
  const serials = [...bySerial].filter(([k, v]) => v.length > 1 && !ignored.has(k)).map(([key, v]) => ({ key, label: `${v[0].brand ? v[0].brand + ' · ' : ''}${v[0].serial}`, items: v }));

  // Noms en double (casse et espaces ignorés).
  const byName = new Map<string, ItemRef[]>();
  for (const i of items) {
    const k = `name:${i.name.replace(/\s+/g, ' ').trim().toLocaleLowerCase('fr')}`;
    byName.set(k, [...(byName.get(k) ?? []), i]);
  }
  const names = [...byName].filter(([k, v]) => v.length > 1 && !ignored.has(k)).map(([key, v]) => ({ key, label: v[0].name, items: v }));

  // Marques qui sont en fait des produits ou des gammes (iMac, Yoga…) :
  // introuvables sur Wikidata, et soit reconnues comme produit d'un fabricant, soit reprises au début du nom de leurs objets.
  const brands = await db.selectFrom('brands').select(['id', 'name', 'info_status', 'maker_hint', 'info_error']).execute();
  const brandsAsModels: BrandAsModel[] = [];
  const itemsOfBrand = new Map<string, typeof items>();
  for (const i of items) {
    if (!i.brand) continue;
    const l = itemsOfBrand.get(i.brand);
    if (l) l.push(i);
    else itemsOfBrand.set(i.brand, [i]);
  }
  for (const b of brands) {
    if (b.info_status === 'ok' || b.info_status === 'manual' || ignored.has(`brandmodel:${b.name}`)) continue;
    const own = itemsOfBrand.get(b.name) ?? [];
    if (!own.length) continue;
    // Signal sûr : Wikidata y voit le produit d'un fabricant ; sinon, des objets nommés exactement comme la marque (« Yoga », « Power »).
    const k = brandKey(b.name);
    const namedLikeIt = own.filter((i) => brandKey(i.name) === k).length;
    if (!b.maker_hint && namedLikeIt === 0) continue;
    brandsAsModels.push({
      id: b.id,
      name: b.name,
      count: own.length,
      maker: b.maker_hint,
      reason: b.maker_hint ? `Wikidata : produit ou gamme de ${b.maker_hint}` : `introuvable comme marque, et ${namedLikeIt === 1 && own.length === 1 ? 'son objet porte le même nom' : `${namedLikeIt} objet(s) portent exactement ce nom`}`,
      examples: own.slice(0, 3).map((i) => [i.name, i.model].filter(Boolean).join(' · ')),
    });
  }

  const models = await modelGroups();

  const toSortLoc = await db.selectFrom('locations').select('id').where('name', '=', 'À classer').executeTakeFirst();
  const unclassified = {
    noCategory: items.filter((i) => !i.category_id).length,
    noLocation: items.filter((i) => !i.location_id).length,
    toSort: toSortLoc ? items.filter((i) => i.location_id === toSortLoc.id).length : 0,
    toSortId: toSortLoc?.id ?? null,
  };
  const total = serials.length + names.length + brandsAsModels.length + models.length + (unclassified.noCategory ? 1 : 0) + (unclassified.noLocation ? 1 : 0) + (unclassified.toSort ? 1 : 0);
  return { serials, names, brandsAsModels, models, unclassified, total };
}
