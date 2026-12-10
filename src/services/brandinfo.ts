// Recherche automatique des informations d'une marque sur Wikidata : description, site officiel, pays, logo.
// Une marque à la fois, en tâche de fond. Une fiche modifiée à la main (statut « manual ») n'est jamais écrasée.
import { promises as fs } from 'node:fs';
import sharp from 'sharp';
import type { FastifyBaseLogger } from 'fastify';
import { db } from '../db.js';
import { config } from '../config.js';
import { randomToken } from '../security.js';
import { brandKey, logoDir, logoPath, removeLogo, setNewBrandHook } from './brands.js';

const API = 'https://www.wikidata.org/w/api.php';
const COMMONS = 'https://commons.wikimedia.org/wiki/Special:FilePath/';
const TIMEOUT = 8000;
const MAX_LOGO_BYTES = 3 * 1024 * 1024;
const RETRY_ERROR_MS = 24 * 3600_000;

// Classes Wikidata d'une entreprise ou d'une marque (« nature de l'élément », P31).
const BUSINESS = new Set([
  'Q4830453', // entreprise
  'Q6881511', // entreprise (enterprise)
  'Q783794', // compagnie
  'Q891723', // société cotée
  'Q167037', // corporation
  'Q1589009', // société privée
  'Q431289', // marque
  'Q18388277', // entreprise technologique
  'Q219577', // holding
  'Q658255', // filiale
  'Q2085381', // éditeur
  'Q1137109', // fabricant d'électronique grand public
  'Q15265344', // fabricant
  'Q210167', // fabricant de jeux vidéo
  'Q1058914', // éditeur de logiciels
]);
// Jamais une marque : page d'homonymie, personne, prénom, nom de famille, ville.
const EXCLUDED = new Set(['Q4167410', 'Q5', 'Q202444', 'Q101352', 'Q515', 'Q486972', 'Q3624078']);

const userAgent = () => `InventaireAutoHeberge (https://github.com/${config.updateRepo || 'wek234/Inventory'})`;

async function getJson(params: Record<string, string>): Promise<any> {
  const url = `${API}?${new URLSearchParams({ format: 'json', ...params })}`;
  const res = await fetch(url, { headers: { 'User-Agent': userAgent(), Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new Error(`Wikidata a répondu ${res.status}`);
  return res.json();
}

const claimIds = (e: any, prop: string): string[] =>
  (e?.claims?.[prop] ?? [])
    .filter((c: any) => c.rank !== 'deprecated')
    .sort((a: any, b: any) => (b.rank === 'preferred' ? 1 : 0) - (a.rank === 'preferred' ? 1 : 0))
    .map((c: any) => c?.mainsnak?.datavalue?.value)
    .map((v: any) => (typeof v === 'object' && v ? v.id : v))
    .filter((v: any) => typeof v === 'string' && v);

const label = (e: any) => e?.labels?.fr?.value ?? e?.labels?.en?.value ?? '';
const aliases = (e: any): string[] => [...(e?.aliases?.fr ?? []), ...(e?.aliases?.en ?? [])].map((a: any) => a.value);

/** Le nom de la marque correspond-il à l'élément (libellé, alias, ou libellé « Nom Corporation ») ? */
function nameMatches(e: any, name: string): boolean {
  const k = brandKey(name);
  const names = [e?.labels?.fr?.value, e?.labels?.en?.value, ...aliases(e)].filter(Boolean) as string[];
  if (names.some((n) => brandKey(n) === k)) return true;
  // « Kenwood » → « Kenwood Corporation », « Dell » → « Dell Technologies »
  return names.some((n) => n.toLocaleLowerCase('fr').startsWith(name.toLocaleLowerCase('fr') + ' '));
}

function isBrandLike(e: any): boolean {
  const p31 = claimIds(e, 'P31');
  if (p31.some((x) => EXCLUDED.has(x))) return false;
  return p31.some((x) => BUSINESS.has(x)) || claimIds(e, 'P452').length > 0; // P452 : secteur d'activité
}

export interface BrandInfo {
  wikidataId: string;
  description: string | null;
  website: string | null;
  country: string | null;
  logoFile: string | null;
}

/** Cherche la marque sur Wikidata et renvoie ses informations, ou null si rien de sûr n'est trouvé. */
export async function lookupBrand(name: string): Promise<BrandInfo | null> {
  const search = await getJson({ action: 'wbsearchentities', search: name, language: 'fr', uselang: 'fr', type: 'item', limit: '8' });
  const ids: string[] = (search?.search ?? []).map((r: any) => r.id).filter((x: any) => /^Q\d+$/.test(x));
  if (!ids.length) return null;
  const ents = await getJson({ action: 'wbgetentities', ids: ids.join('|'), props: 'labels|aliases|descriptions|claims', languages: 'fr|en' });
  const entity = ids.map((i) => ents?.entities?.[i]).find((e) => e && nameMatches(e, name) && isBrandLike(e));
  if (!entity) return null;
  const website = claimIds(entity, 'P856').find((u) => /^https?:\/\//i.test(u)) ?? null;
  const logoFile = claimIds(entity, 'P154')[0] ?? null;
  // Pays : P17 (pays), sinon P495 (pays d'origine).
  const countryId = claimIds(entity, 'P17')[0] ?? claimIds(entity, 'P495')[0] ?? null;
  let country: string | null = null;
  if (countryId) {
    const c = await getJson({ action: 'wbgetentities', ids: countryId, props: 'labels', languages: 'fr|en' });
    country = label(c?.entities?.[countryId]) || null;
  }
  const description = entity?.descriptions?.fr?.value ?? entity?.descriptions?.en?.value ?? null;
  return { wikidataId: entity.id, description: description ? description.slice(0, 500) : null, website: website ? website.slice(0, 500) : null, country: country ? country.slice(0, 120) : null, logoFile };
}

/** Télécharge le logo depuis Wikimedia Commons (vignette PNG de 256 px), le réduit et le stocke sans métadonnées. */
async function downloadLogo(file: string): Promise<string | null> {
  const res = await fetch(`${COMMONS}${encodeURIComponent(file.replace(/ /g, '_'))}?width=256`, { headers: { 'User-Agent': userAgent() }, signal: AbortSignal.timeout(TIMEOUT), redirect: 'follow' });
  if (!res.ok) return null;
  const type = res.headers.get('content-type') ?? '';
  if (!/^image\/(png|jpeg|webp|gif)/.test(type)) return null;
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > MAX_LOGO_BYTES) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_LOGO_BYTES) return null;
  const png = await sharp(buf, { limitInputPixels: 16_000_000 }).resize(256, 256, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  const name = `${randomToken(18)}.png`;
  await fs.mkdir(logoDir(), { recursive: true, mode: 0o750 });
  await fs.writeFile(logoPath(name), png, { mode: 0o640 });
  return name;
}

/** Met à jour une marque depuis Wikidata. force : même si elle a été modifiée à la main. */
export async function refreshBrand(brandId: number, force = false): Promise<'ok' | 'notfound' | 'error' | 'skipped'> {
  const b = await db.selectFrom('brands').selectAll().where('id', '=', brandId).executeTakeFirst();
  if (!b || (!force && (b.info_status === 'manual' || b.info_status === 'off'))) return 'skipped';
  try {
    const info = await lookupBrand(b.name);
    if (!info) {
      await db.updateTable('brands').set({ info_status: 'notfound', info_checked_at: new Date(), info_error: null }).where('id', '=', b.id).execute();
      return 'notfound';
    }
    let logo: string | null = null;
    if (info.logoFile) logo = await downloadLogo(info.logoFile).catch(() => null);
    // Une information déjà présente n'est remplacée que si Wikidata en donne une.
    await db
      .updateTable('brands')
      .set({
        wikidata_id: info.wikidataId,
        description: info.description ?? b.description,
        website: info.website ?? b.website,
        country: info.country ?? b.country,
        logo_name: logo ?? b.logo_name,
        info_status: 'ok',
        info_checked_at: new Date(),
        info_error: null,
      })
      .where('id', '=', b.id)
      .execute();
    if (logo && b.logo_name) await removeLogo(b.logo_name);
    return 'ok';
  } catch (e: any) {
    const msg = e?.name === 'TimeoutError' ? 'Wikidata ne répond pas (délai dépassé).' : e?.cause?.code === 'ENOTFOUND' ? 'Wikidata injoignable depuis le serveur.' : String(e?.message ?? e).slice(0, 300);
    await db.updateTable('brands').set({ info_status: 'error', info_checked_at: new Date(), info_error: msg }).where('id', '=', b.id).execute();
    return 'error';
  }
}

let running = false;
let again = false;

/** Traite les marques en attente (et les erreurs de plus de 24 h), une à une. */
async function runQueue(log: FastifyBaseLogger) {
  if (!config.brandInfo) return;
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      const todo = await db
        .selectFrom('brands')
        .select(['id', 'name'])
        .where((eb) => eb.or([eb('info_status', '=', 'pending'), eb.and([eb('info_status', '=', 'error'), eb('info_checked_at', '<', new Date(Date.now() - RETRY_ERROR_MS))])]))
        .orderBy('id')
        .limit(50)
        .execute();
      for (const b of todo) {
        const r = await refreshBrand(b.id);
        log.info({ marque: b.name, resultat: r }, 'informations de marque');
        await new Promise((res) => setTimeout(res, 1000)); // une requête par seconde, par politesse
      }
    } while (again);
  } catch (e) {
    log.warn({ err: e }, 'recherche des informations de marques interrompue');
  } finally {
    running = false;
  }
}

export function startBrandInfoWorker(log: FastifyBaseLogger) {
  if (!config.brandInfo) return;
  setNewBrandHook(() => void runQueue(log));
  setTimeout(() => void runQueue(log), 15_000);
  setInterval(() => void runQueue(log), 30 * 60_000).unref();
}

export function kickBrandInfo(log: FastifyBaseLogger) {
  void runQueue(log);
}
