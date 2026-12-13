// Modèles : uniformisation à l'intérieur d'une même marque.
// Deux modèles ne sont « proches » que s'ils ont la même marque et exactement les mêmes chiffres :
// « Lattitude 7430 » et « Latitude 7430 » oui ; « Latitude 5280 » et « Latitude 5530 », ou « PMA-710AE » et « PMA-720AE », non.
import { sql } from 'kysely';
import { db } from '../db.js';
import { editDistance } from './brands.js';

/** À égalité d'usage, on préfère l'orthographe qui a des majuscules (« Latitude 5530 » plutôt que « latitude 5530 »), sans tout en capitales. */
export function casing(s: string): number {
  const letters = s.replace(/[^\p{L}]/gu, '');
  if (!letters) return 0;
  const up = letters.replace(/[^\p{Lu}]/gu, '').length;
  if (up === letters.length && letters.length > 3) return 1;
  return up > 0 ? 2 : 0;
}

export function cleanModel(raw: string | null | undefined): string {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
}

const modelKey = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const digits = (s: string) => s.replace(/\D/g, '');

/** Même modèle mal saisi : ponctuation et espaces mis à part identiques, ou une à deux lettres de différence avec les mêmes chiffres. */
export function similarModels(a: string, b: string): boolean {
  const ka = modelKey(a), kb = modelKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  if (digits(ka) !== digits(kb)) return false;
  const la = ka.replace(/\d/g, ''), lb = kb.replace(/\d/g, '');
  const min = Math.min(la.length, lb.length);
  const max = min <= 2 ? 0 : min <= 5 ? 1 : 2;
  return max > 0 && Math.abs(ka.length - kb.length) <= max && editDistance(ka, kb) <= max;
}

/** Modèles déjà saisis pour une marque (orthographe exacte), les plus utilisés d'abord. */
export async function modelsOfBrand(brand: string): Promise<{ model: string; n: number }[]> {
  if (!brand) return [];
  const rows = await db
    .selectFrom('items')
    .select([sql<string>`items.model COLLATE utf8mb4_bin`.as('model'), db.fn.countAll<number>().as('n')])
    .where(sql<boolean>`items.brand COLLATE utf8mb4_bin = ${brand}`)
    .where('items.model', 'is not', null)
    .where('items.model', '!=', '')
    .groupBy(sql`items.model COLLATE utf8mb4_bin`)
    .orderBy('n', 'desc')
    .orderBy(sql`items.model COLLATE utf8mb4_bin`)
    .execute();
  return rows.map((r) => ({ model: String(r.model), n: Number(r.n) }));
}

export interface ModelResolution {
  name: string;
  caseFixed: boolean;
  suggestion: string | null;
}

/** Compare un modèle saisi aux modèles connus de la même marque. */
export async function resolveModel(brand: string, raw: string): Promise<ModelResolution | null> {
  const input = cleanModel(raw);
  if (!input || !brand) return null;
  const known = await modelsOfBrand(brand);
  if (known.some((k) => k.model === input)) return { name: input, caseFixed: false, suggestion: null };
  const sameCase = known.filter((k) => k.model.toLocaleLowerCase('fr') === input.toLocaleLowerCase('fr'));
  if (sameCase.length) return { name: sameCase.sort((a, b) => b.n - a.n || casing(b.model) - casing(a.model))[0].model, caseFixed: true, suggestion: null };
  const close = known.filter((k) => similarModels(k.model, input));
  return { name: input, caseFixed: false, suggestion: close[0]?.model ?? null };
}

const IGNORED_KEY = 'model_pairs_ignored';
const pairKey = (brand: string, a: string, b: string) => [brand, ...[a, b].sort()].join('\u0000');

async function ignoredPairs(): Promise<Set<string>> {
  const row = await db.selectFrom('app_meta').select('v').where('k', '=', IGNORED_KEY).executeTakeFirst();
  try {
    return new Set(JSON.parse(row?.v ?? '[]'));
  } catch {
    return new Set();
  }
}

export async function ignoreModelGroup(brand: string, models: string[]) {
  const set = await ignoredPairs();
  for (let i = 0; i < models.length; i++) for (let j = i + 1; j < models.length; j++) set.add(pairKey(brand, models[i], models[j]));
  const v = JSON.stringify([...set].slice(-3000));
  await db.insertInto('app_meta').values({ k: IGNORED_KEY, v }).onDuplicateKeyUpdate({ v }).execute();
}

export interface ModelGroup {
  brand: string;
  kind: 'casse' | 'proche';
  models: { model: string; n: number }[];
}

/** Modèles à uniformiser, marque par marque. */
export async function modelGroups(): Promise<ModelGroup[]> {
  const rows = await db
    .selectFrom('items')
    .select([sql<string>`items.brand COLLATE utf8mb4_bin`.as('brand'), sql<string>`items.model COLLATE utf8mb4_bin`.as('model'), db.fn.countAll<number>().as('n')])
    .where('items.brand', 'is not', null)
    .where('items.model', 'is not', null)
    .where('items.model', '!=', '')
    .where('items.deleted_at', 'is', null)
    .groupBy([sql`items.brand COLLATE utf8mb4_bin`, sql`items.model COLLATE utf8mb4_bin`])
    .execute();
  const ignored = await ignoredPairs();
  const byBrand = new Map<string, { model: string; n: number }[]>();
  for (const r of rows) {
    const b = String(r.brand);
    byBrand.set(b, [...(byBrand.get(b) ?? []), { model: String(r.model), n: Number(r.n) }]);
  }
  const out: ModelGroup[] = [];
  for (const [brand, models] of byBrand) {
    const parent = models.map((_, i) => i);
    const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < models.length; i++) {
      for (let j = i + 1; j < models.length; j++) {
        const a = models[i].model, b = models[j].model;
        const sameCase = a.toLocaleLowerCase('fr') === b.toLocaleLowerCase('fr');
        if (similarModels(a, b) && (sameCase || !ignored.has(pairKey(brand, a, b)))) parent[find(i)] = find(j);
      }
    }
    const groups = new Map<number, number[]>();
    models.forEach((_, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), i]));
    for (const idx of groups.values()) {
      if (idx.length < 2) continue;
      const ms = idx.map((i) => models[i]).sort((a, b) => b.n - a.n || casing(b.model) - casing(a.model) || a.model.localeCompare(b.model, 'fr'));
      out.push({ brand, kind: new Set(ms.map((m) => m.model.toLocaleLowerCase('fr'))).size === 1 ? 'casse' : 'proche', models: ms });
    }
  }
  return out.sort((a, b) => a.brand.localeCompare(b.brand, 'fr') || a.models[0].model.localeCompare(b.models[0].model, 'fr'));
}

/** Les objets de la marque portant un des modèles « sources » prennent le modèle « cible ». Renvoie les objets modifiés. */
export async function mergeModels(brand: string, target: string, sources: string[]): Promise<{ id: number; name: string; before: string }[]> {
  const others = sources.filter((s) => s !== target);
  if (!others.length) return [];
  const items = await db
    .selectFrom('items')
    .select(['id', 'name', sql<string>`items.model COLLATE utf8mb4_bin`.as('before')])
    .where(sql<boolean>`items.brand COLLATE utf8mb4_bin = ${brand}`)
    .where(sql<boolean>`items.model COLLATE utf8mb4_bin IN (${sql.join(others)})`)
    .execute();
  if (items.length) await db.updateTable('items').set({ model: target }).where('id', 'in', items.map((i) => i.id)).execute();
  return items.map((i) => ({ id: i.id, name: i.name, before: String(i.before) }));
}
