// Marques : orthographe de référence, détection des orthographes proches, uniformisation, lien vers le support.
import { sql, type Kysely, type Transaction } from 'kysely';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { db, type Database, type Brand } from '../db.js';
import { config } from '../config.js';
import { casing } from './models.js';

type Exec = Kysely<Database> | Transaction<Database>;

/** Espaces superflus retirés ; chaîne vide si rien. */
export function cleanBrand(raw: string | null | undefined): string {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

/** Clé de comparaison : sans casse, sans accents, sans ponctuation ni espaces (« Cambridge-Audio » = « cambridge audio »). */
export function brandKey(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/** Distance d'édition (insertion, suppression, substitution, inversion de deux lettres voisines). */
export function editDistance(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const d: number[][] = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[m][n];
}

/** Deux orthographes « proches » : même clé, ou une à deux fautes de frappe selon la longueur. */
export function similarKeys(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const min = Math.min(a.length, b.length);
  const max = min <= 2 ? 0 : min <= 4 ? 1 : 2;
  return max > 0 && Math.abs(a.length - b.length) <= max && editDistance(a, b) <= max;
}

/** Nombre d'objets (hors corbeille) par orthographe exacte. */
export async function brandUsage(): Promise<Map<string, number>> {
  const rows = await db
    .selectFrom('items')
    .select([sql<string>`items.brand COLLATE utf8mb4_bin`.as('b'), db.fn.countAll<number>().as('n')])
    .where('deleted_at', 'is', null)
    .where('brand', 'is not', null)
    .groupBy(sql`items.brand COLLATE utf8mb4_bin`)
    .execute();
  return new Map(rows.map((r) => [String(r.b), Number(r.n)]));
}

export interface BrandResolution {
  /** Orthographe à enregistrer. */
  name: string;
  /** La saisie ne différait que par la casse (ou les espaces) d'une marque connue : corrigée sans rien demander. */
  caseFixed: boolean;
  /** Marque connue à l'orthographe proche, à proposer (« Phillips » → « Philips »). */
  suggestion: string | null;
}

/** Compare une saisie aux marques connues. */
export async function resolveBrand(raw: string): Promise<BrandResolution | null> {
  const input = cleanBrand(raw);
  if (!input) return null;
  const brands = await db.selectFrom('brands').select('name').execute();
  if (brands.some((b) => b.name === input)) return { name: input, caseFixed: false, suggestion: null };
  const usage = await brandUsage();
  const byUse = (a: string, b: string) => (usage.get(b) ?? 0) - (usage.get(a) ?? 0) || casing(b) - casing(a) || a.localeCompare(b, 'fr');
  // Même mot à la casse près : l'orthographe la plus utilisée gagne, sans question.
  const sameCase = brands.map((b) => b.name).filter((n) => n.toLocaleLowerCase('fr') === input.toLocaleLowerCase('fr')).sort(byUse);
  if (sameCase.length) return { name: sameCase[0], caseFixed: true, suggestion: null };
  // Orthographe proche : on demande.
  const key = brandKey(input);
  const close = brands
    .map((b) => b.name)
    .filter((n) => similarKeys(brandKey(n), key))
    .sort((a, b) => editDistance(brandKey(a), key) - editDistance(brandKey(b), key) || byUse(a, b));
  return { name: input, caseFixed: false, suggestion: close[0] ?? null };
}

// Pages support connues (modifiables sur la page de la marque). {sn} est remplacé par le n° de série.
// Seul Dell accepte le n° de série dans l'adresse ; pour les autres, la fiche propose de copier le n° avant d'ouvrir la page.
const SUPPORT_DEFAULTS: Record<string, string> = {
  dell: 'https://www.dell.com/support/home/fr-fr/product-support/servicetag/{sn}/overview',
  hp: 'https://support.hp.com/fr-fr/check-warranty',
  lenovo: 'https://pcsupport.lenovo.com/fr/fr',
  apple: 'https://checkcoverage.apple.com/fr/fr/',
  asus: 'https://www.asus.com/fr/support/',
  acer: 'https://www.acer.com/fr-fr/support',
  samsung: 'https://www.samsung.com/fr/support/',
};
export const defaultSupportUrl = (name: string) => SUPPORT_DEFAULTS[brandKey(name)] ?? null;

/** Adresse de la page support pour un n° de série donné. */
export function supportLink(template: string | null, serial: string | null): { url: string; withSerial: boolean } | null {
  if (!template || !/^https?:\/\//i.test(template)) return null;
  if (template.includes('{sn}')) {
    if (!serial) return { url: template.replace(/\/?\{sn\}.*$/, ''), withSerial: false };
    return { url: template.replaceAll('{sn}', encodeURIComponent(serial)), withSerial: true };
  }
  return { url: template, withSerial: false };
}

let onNewBrand: (() => void) | null = null;
export function setNewBrandHook(fn: () => void) {
  onNewBrand = fn;
}

/** Crée la marque si elle n'existe pas encore (avec sa page support connue), puis lance la recherche d'informations. */
export async function ensureBrand(name: string | null, trx: Exec = db): Promise<void> {
  if (!name) return;
  const r = await trx.insertInto('brands').ignore().values({ name, support_url: defaultSupportUrl(name), info_status: config.brandInfo ? 'pending' : 'off' }).executeTakeFirst();
  if (Number(r.numInsertedOrUpdatedRows ?? 0) > 0) onNewBrand?.();
}

export const logoDir = () => path.join(config.dataDir, 'marques');
export const logoPath = (logoName: string) => path.join(logoDir(), logoName);
export async function removeLogo(logoName: string | null) {
  if (!logoName || !/^[A-Za-z0-9_-]+\.(png|webp)$/.test(logoName)) return;
  await fs.rm(logoPath(logoName), { force: true });
}

export interface BrandGroup {
  kind: 'casse' | 'proche';
  brands: (Brand & { count: number })[];
}

const IGNORED_KEY = 'brand_pairs_ignored';
const pairKey = (a: string, b: string) => [a, b].sort().join('\u0000');

/** Paires d'orthographes proches déclarées différentes (« iMac » et « Mac »). */
async function ignoredPairs(): Promise<Set<string>> {
  const row = await db.selectFrom('app_meta').select('v').where('k', '=', IGNORED_KEY).executeTakeFirst();
  try {
    return new Set(JSON.parse(row?.v ?? '[]'));
  } catch {
    return new Set();
  }
}

/** Ne plus proposer de regrouper ces marques entre elles. */
export async function ignoreBrandGroup(names: string[]) {
  const set = await ignoredPairs();
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) set.add(pairKey(names[i], names[j]));
  const v = JSON.stringify([...set].slice(-2000));
  await db.insertInto('app_meta').values({ k: IGNORED_KEY, v }).onDuplicateKeyUpdate({ v }).execute();
}

/** Orthographes à uniformiser : marques identiques à la casse près, ou très proches (sauf paires déclarées différentes). */
export async function brandGroups(): Promise<BrandGroup[]> {
  const brands = await db.selectFrom('brands').selectAll().orderBy('name').execute();
  const usage = await brandUsage();
  const ignored = await ignoredPairs();
  const parent = brands.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const keys = brands.map((b) => brandKey(b.name));
  for (let i = 0; i < brands.length; i++) {
    for (let j = i + 1; j < brands.length; j++) {
      const sameCase = brands[i].name.toLocaleLowerCase('fr') === brands[j].name.toLocaleLowerCase('fr');
      if (similarKeys(keys[i], keys[j]) && (sameCase || !ignored.has(pairKey(brands[i].name, brands[j].name)))) parent[find(i)] = find(j);
    }
  }
  const groups = new Map<number, number[]>();
  brands.forEach((_, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), i]));
  const out: BrandGroup[] = [];
  for (const idx of groups.values()) {
    if (idx.length < 2) continue;
    const members = idx.map((i) => ({ ...brands[i], count: usage.get(brands[i].name) ?? 0 })).sort((a, b) => b.count - a.count || casing(b.name) - casing(a.name) || a.name.localeCompare(b.name, 'fr'));
    const lower = new Set(members.map((m) => m.name.toLocaleLowerCase('fr')));
    out.push({ kind: lower.size === 1 ? 'casse' : 'proche', brands: members });
  }
  return out.sort((a, b) => (a.kind === b.kind ? a.brands[0].name.localeCompare(b.brands[0].name, 'fr') : a.kind === 'casse' ? -1 : 1));
}

/**
 * Regroupe des marques sous une seule : les objets prennent l'orthographe de la cible,
 * la cible complète ses informations vides avec celles des autres, puis les autres sont supprimées.
 * Renvoie, pour l'historique, la liste des objets modifiés et leur ancienne orthographe.
 */
export async function mergeBrands(targetId: number, sourceIds: number[]): Promise<{ target: Brand; items: { id: number; name: string; before: string }[] } | null> {
  const ids = [...new Set(sourceIds.filter((x) => x !== targetId))];
  const target = await db.selectFrom('brands').selectAll().where('id', '=', targetId).executeTakeFirst();
  if (!target || !ids.length) return target ? { target, items: [] } : null;
  const sources = await db.selectFrom('brands').selectAll().where('id', 'in', ids).execute();
  if (!sources.length) return { target, items: [] };
  const names = sources.map((s) => s.name);
  const items = await db
    .selectFrom('items')
    .select(['id', 'name', sql<string>`items.brand COLLATE utf8mb4_bin`.as('before')])
    .where(sql<boolean>`items.brand COLLATE utf8mb4_bin IN (${sql.join(names)})`)
    .execute();
  const fill: Partial<Brand> = {};
  for (const k of ['website', 'country', 'description', 'support_url', 'wikidata_id'] as const) {
    if (!target[k]) {
      const from = sources.find((s) => s[k]);
      if (from) (fill as Record<string, unknown>)[k] = from[k];
    }
  }
  let logoTaken: string | null = null;
  if (!target.logo_name) {
    const from = sources.find((s) => s.logo_name);
    if (from) logoTaken = fill.logo_name = from.logo_name;
  }
  if (target.info_status !== 'ok' && target.info_status !== 'manual' && sources.some((s) => s.info_status === 'ok' || s.info_status === 'manual')) {
    fill.info_status = sources.find((s) => s.info_status === 'manual')?.info_status ?? 'ok';
  }
  await db.transaction().execute(async (trx) => {
    await trx.updateTable('items').set({ brand: target.name }).where(sql<boolean>`items.brand COLLATE utf8mb4_bin IN (${sql.join(names)})`).execute();
    if (Object.keys(fill).length) await trx.updateTable('brands').set(fill).where('id', '=', target.id).execute();
    await trx.deleteFrom('brands').where('id', 'in', sources.map((s) => s.id)).execute();
  });
  for (const s of sources) if (s.logo_name !== logoTaken) await removeLogo(s.logo_name);
  return { target: { ...target, ...fill } as Brand, items: items.map((i) => ({ id: i.id, name: i.name, before: String(i.before) })) };
}

/**
 * Supprime les marques qu'aucun objet ne porte plus, corbeille comprise
 * (après une modification, une uniformisation ou la suppression définitive du dernier objet).
 */
export async function pruneUnusedBrands(): Promise<string[]> {
  const unused = await db
    .selectFrom('brands')
    .select(['id', 'name', 'logo_name'])
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom('items').select('items.id').where(sql<boolean>`items.brand COLLATE utf8mb4_bin = brands.name`))))
    .execute();
  if (!unused.length) return [];
  await db.deleteFrom('brands').where('id', 'in', unused.map((b) => b.id)).execute();
  for (const b of unused) {
    await removeLogo(b.logo_name);
    await db.insertInto('audit_log').values({ user_id: null, entity: 'marque', entity_id: b.id, action: 'suppression', summary: `Marque « ${b.name} » supprimée : plus aucun objet ne la porte`, changes: null, ip: null }).execute();
  }
  return unused.map((b) => b.name);
}
