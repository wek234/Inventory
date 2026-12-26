// Recherche automatique des informations d'une marque sur Wikidata : description, site officiel, pays, logo.
// Une marque à la fois, en tâche de fond. Une fiche modifiée à la main (statut « manual ») n'est jamais écrasée.
import { promises as fs } from 'node:fs';
import sharp from 'sharp';
import type { FastifyBaseLogger } from 'fastify';
import { db } from '../db.js';
import { config } from '../config.js';
import { randomToken } from '../security.js';
import { sql } from 'kysely';
import { brandKey, logoDir, logoPath, removeLogo, setNewBrandHook, pruneUnusedBrands } from './brands.js';
import { loadTree } from './tree.js';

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

/** Le libellé ou un alias est exactement le nom de la marque (sans casse, accents ni ponctuation). */
function exactName(e: any, name: string): boolean {
  const k = brandKey(name);
  return [e?.labels?.fr?.value, e?.labels?.en?.value, ...aliases(e)].filter(Boolean).some((n: string) => brandKey(n) === k);
}

/** Libellé « Nom Quelque chose » (« Kenwood Corporation », « Dell Technologies », mais aussi « Audax Renovables »). */
function prefixName(e: any, name: string): boolean {
  const n = name.toLocaleLowerCase('fr') + ' ';
  return [e?.labels?.fr?.value, e?.labels?.en?.value, ...aliases(e)].filter(Boolean).some((l: string) => l.toLocaleLowerCase('fr').startsWith(n));
}

function isBrandLike(e: any): boolean {
  const p31 = claimIds(e, 'P31');
  if (p31.some((x) => EXCLUDED.has(x))) return false;
  return p31.some((x) => BUSINESS.has(x)) || claimIds(e, 'P452').length > 0; // P452 : secteur d'activité
}

// ---- Contexte : ce que sont les objets de cette marque ----
// Un domaine est reconnu dans les catégories et noms des objets (déclencheurs),
// puis cherché dans la description, le secteur et les produits de chaque candidat Wikidata (mots-clés).
interface Domain {
  id: string;
  label: string;
  triggers: string[];
  keywords: string[];
}
const DOMAINS: Domain[] = [
  {
    id: 'audio',
    label: 'audio, hi-fi',
    triggers: ['hi-fi', 'hifi', 'audio', 'son', 'enceinte', 'enceintes', 'ampli', 'amplis', 'amplificateur', 'platine', 'platines', 'tuner', 'haut-parleur', 'haut-parleurs', 'casque', 'k7', 'cassette', 'vinyle', 'lecteur cd', 'micro', 'sono', 'sources', 'preampli', 'subwoofer', 'caisson'],
    keywords: ['audio', 'son', 'sonore', 'haut-parleur', 'haut-parleurs', 'enceinte', 'enceintes', 'hi-fi', 'hifi', 'haute fidélité', 'acoustique', 'amplificateur', 'loudspeaker', 'loudspeakers', 'speaker', 'speakers', 'sound', 'stereo', 'stéréo', 'électroacoustique', 'musique', 'music', 'radio', 'électronique', 'electronics', 'electronic', 'audiovisuel'],
  },
  // Avant l'informatique : à égalité (« fixes », « portables »), la téléphonie l'emporte.
  {
    id: 'telephonie',
    label: 'téléphonie',
    triggers: ['téléphonie', 'téléphone', 'téléphones', 'smartphone', 'smartphones', 'iphone', 'gsm', 'dect', 'voip', 'combiné'],
    keywords: ['téléphone', 'téléphones', 'téléphonie', 'telephone', 'telephones', 'phone', 'phones', 'smartphone', 'smartphones', 'téléphone mobile', 'mobile phone', 'mobile phones', 'télécommunications', 'télécommunication', 'telecommunications', 'telecommunication', 'telecom', 'électronique', 'electronics', 'electronic', 'technologie', 'technology', 'informatique', 'computer'],
  },
  {
    id: 'informatique',
    label: 'informatique',
    triggers: ['informatique', 'ordinateur', 'ordinateurs', 'portable', 'portables', 'laptop', 'pc', 'serveur', 'serveurs', 'fixe', 'fixes', 'tablette', 'tablettes', 'réseau', 'imprimante', 'écran', 'moniteur', 'stockage', 'nas', 'switch', 'routeur'],
    keywords: ['informatique', 'ordinateur', 'ordinateurs', 'computer', 'computers', 'computing', 'hardware', 'matériel', 'technologie', 'technologies', 'technology', 'logiciel', 'software', 'électronique', 'electronics', 'electronic', 'semi-conducteur', 'semiconductor', 'réseau', 'networking', 'télécommunications', 'telecommunications', 'internet'],
  },
  {
    id: 'video',
    label: 'télévision, vidéo, photo',
    triggers: ['tv', 'télé', 'téléviseur', 'téléviseurs', 'télévision', 'vidéo', 'video', 'caméra', 'camera', 'appareil photo', 'projecteur', 'magnétoscope', 'dvd', 'blu-ray'],
    keywords: ['télévision', 'television', 'téléviseur', 'vidéo', 'video', 'électronique', 'electronics', 'electronic', 'photographie', 'photography', 'camera', 'caméra', 'optique', 'optics', 'audiovisuel', 'imaging'],
  },
];
// Secteurs qui ne fabriquent jamais de matériel : un candidat qui s'y rattache est écarté.
const UNRELATED = ['énergie', 'energy', 'énergies renouvelables', 'renewable', 'renovables', 'électricité', 'electricity', 'gaz', 'banque', 'bank', 'banking', 'assurance', 'insurance', 'finance', 'financial', 'immobilier', 'real estate', 'pharmaceutique', 'pharmaceutical', 'alimentaire', 'food', 'boisson', 'beverage', 'club de football', 'football club', 'équipe', 'team', 'compagnie aérienne', 'airline', 'hôtel', 'hotel', 'restaurant', 'mode', 'fashion', 'cosmétique', 'cosmetics', 'transport', 'construction', 'btp', 'pétrole', 'oil', 'mining', 'minière'];

const norm = (s: string) => ` ${s.toLocaleLowerCase('fr').normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
const hits = (text: string, words: string[]) => words.filter((w) => text.includes(norm(w))).length;

export interface BrandContext {
  domains: Domain[];
  /** Texte décrivant le contexte, affiché sur la page de la marque. */
  summary: string;
}

/** Domaines des objets de la marque (corbeille comprise), d'après leurs catégories, noms et modèles. */
export async function brandContext(name: string): Promise<BrandContext> {
  const items = await db
    .selectFrom('items')
    .select(['name', 'model', 'category_id'])
    .where(sql<boolean>`items.brand COLLATE utf8mb4_bin = ${name}`)
    .execute();
  const cats = await loadTree('categories');
  const text = norm(items.map((i) => [i.category_id ? cats.byId.get(i.category_id)?.path : '', i.name, i.model].filter(Boolean).join(' ')).join(' '));
  const scored = DOMAINS.map((d) => ({ d, n: hits(text, d.triggers) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  const domains = scored.map((x) => x.d);
  return { domains, summary: domains.length ? domains.map((d) => d.label).join(' ; ') : '' };
}

/** Libellés français/anglais d'éléments Wikidata (secteur, nature, produits), en une requête. */
async function labelsOf(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const uniq = [...new Set(ids)].filter((x) => /^Q\d+$/.test(x)).slice(0, 50);
  if (!uniq.length) return out;
  const r = await getJson({ action: 'wbgetentities', ids: uniq.join('|'), props: 'labels', languages: 'fr|en' });
  for (const id of uniq) {
    const e = r?.entities?.[id];
    out.set(id, [e?.labels?.fr?.value, e?.labels?.en?.value].filter(Boolean).join(' '));
  }
  return out;
}

export interface BrandInfo {
  wikidataId: string;
  description: string | null;
  website: string | null;
  country: string | null;
  logoFile: string | null;
}

export interface LookupResult {
  info: BrandInfo | null;
  context: string;
  /** Raison d'un échec, affichée sur la page de la marque. */
  reason: string | null;
  /** Le nom est un produit ou une gamme d'un fabricant (« iMac » → Apple) : nom du fabricant. */
  maker?: string | null;
}

/** « iMac », « MacBook » : un élément au nom exact qui a un fabricant (P176) ou une marque (P1716) est une gamme de produits. */
async function productMaker(ents: any, ids: string[], name: string): Promise<string | null> {
  for (const id of ids) {
    const e = ents?.entities?.[id];
    if (!e || e.missing || !exactName(e, name)) continue;
    const maker = claimIds(e, 'P176')[0] ?? claimIds(e, 'P1716')[0];
    if (maker) {
      const m = await getJson({ action: 'wbgetentities', ids: maker, props: 'labels', languages: 'fr|en' });
      const l = label(m?.entities?.[maker]);
      if (l) return l.slice(0, 120);
    }
  }
  return null;
}

/**
 * Cherche la marque sur Wikidata en tenant compte de ce que sont ses objets :
 * pour des enceintes, « Audax » doit être un fabricant de haut-parleurs, pas une entreprise d'énergie.
 * Sans contexte (aucun objet classé), seul un libellé exact est accepté.
 */
export async function lookupBrand(name: string, ctx?: BrandContext): Promise<LookupResult> {
  const context = ctx ?? (await brandContext(name));
  const search = await getJson({ action: 'wbsearchentities', search: name, language: 'fr', uselang: 'fr', type: 'item', limit: '10' });
  const ids: string[] = (search?.search ?? []).map((r: any) => r.id).filter((x: any) => /^Q\d+$/.test(x));
  if (!ids.length) return { info: null, context: context.summary, reason: 'aucun résultat sur Wikidata' };
  const ents = await getJson({ action: 'wbgetentities', ids: ids.join('|'), props: 'labels|aliases|descriptions|claims', languages: 'fr|en' });
  const candidates = ids
    .map((i) => ents?.entities?.[i])
    .filter((e) => e && !e.missing && isBrandLike(e))
    .map((e) => ({ e, exact: exactName(e, name), prefix: prefixName(e, name) }))
    .filter((c) => c.exact || c.prefix);
  if (!candidates.length) {
    const maker = await productMaker(ents, ids, name);
    return { info: null, context: context.summary, reason: maker ? `« ${name} » est un produit ou une gamme de ${maker}, pas une marque` : 'aucune entreprise ou marque de ce nom sur Wikidata', maker };
  }

  // Texte de chaque candidat : description, secteur (P452), nature (P31), produits (P1056).
  const labels = await labelsOf(candidates.flatMap((c) => [...claimIds(c.e, 'P452'), ...claimIds(c.e, 'P31'), ...claimIds(c.e, 'P1056')]));
  const scored = candidates.map((c) => {
    const parts = [c.e?.descriptions?.fr?.value, c.e?.descriptions?.en?.value, ...['P452', 'P31', 'P1056'].flatMap((p) => claimIds(c.e, p).map((id) => labels.get(id) ?? ''))];
    const text = norm(parts.filter(Boolean).join(' '));
    const unrelated = hits(text, UNRELATED);
    const fit = context.domains.reduce((sum, d, i) => sum + hits(text, d.keywords) * (i === 0 ? 2 : 1), 0);
    return { ...c, fit, unrelated, score: fit * 3 - unrelated * 5 + (c.exact ? 2 : 0) };
  });

  let chosen: (typeof scored)[number] | undefined;
  if (context.domains.length) {
    // Il faut au moins un indice du bon domaine et aucun secteur sans rapport plus fort que lui.
    chosen = scored.filter((c) => c.fit > 0 && c.fit > c.unrelated).sort((a, b) => b.score - a.score)[0];
    if (!chosen) return { info: null, context: context.summary, reason: `aucune entreprise « ${name} » du domaine ${context.domains[0].label} sur Wikidata` };
  } else {
    chosen = scored.filter((c) => c.exact && c.unrelated === 0)[0];
    if (!chosen) return { info: null, context: '', reason: 'résultat incertain : classez un objet de cette marque dans une catégorie pour affiner la recherche' };
  }
  const entity = chosen.e;
  const website = claimIds(entity, 'P856').find((u) => /^https?:\/\//i.test(u)) ?? null;
  const logoFile = claimIds(entity, 'P154')[0] ?? null;
  const countryId = claimIds(entity, 'P17')[0] ?? claimIds(entity, 'P495')[0] ?? null;
  let country: string | null = null;
  if (countryId) {
    const c = await getJson({ action: 'wbgetentities', ids: countryId, props: 'labels', languages: 'fr|en' });
    country = label(c?.entities?.[countryId]) || null;
  }
  const description = entity?.descriptions?.fr?.value ?? entity?.descriptions?.en?.value ?? null;
  return {
    info: { wikidataId: entity.id, description: description ? description.slice(0, 500) : null, website: website ? website.slice(0, 500) : null, country: country ? country.slice(0, 120) : null, logoFile },
    context: context.summary,
    reason: null,
  };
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
    const r = await lookupBrand(b.name);
    const info = r.info;
    if (!info) {
      // Plus rien de sûr : les informations trouvées automatiquement auparavant sont retirées (la page support reste).
      // (une fiche saisie à la main n'est jamais vidée)
      const wasAuto = !!b.wikidata_id && b.info_status !== 'manual';
      const clear = wasAuto ? { wikidata_id: null, description: null, website: null, country: null, logo_name: null } : {};
      await db.updateTable('brands').set({ ...clear, info_status: 'notfound', info_checked_at: new Date(), info_error: r.reason, info_context: r.context || null, maker_hint: r.maker ?? null }).where('id', '=', b.id).execute();
      if (wasAuto) await removeLogo(b.logo_name);
      return 'notfound';
    }
    let logo: string | null = null;
    if (info.logoFile) logo = await downloadLogo(info.logoFile).catch(() => null);
    // Même entreprise qu'avant : une information déjà présente n'est remplacée que si Wikidata en donne une.
    // Autre entreprise (la précédente était une erreur) : tout est remplacé.
    const same = !b.wikidata_id || b.wikidata_id === info.wikidataId;
    const keep = <T,>(v: T | null, old: T | null) => v ?? (same ? old : null);
    await db
      .updateTable('brands')
      .set({
        wikidata_id: info.wikidataId,
        description: keep(info.description, b.description),
        website: keep(info.website, b.website),
        country: keep(info.country, b.country),
        logo_name: logo ?? (same ? b.logo_name : null),
        info_status: 'ok',
        info_checked_at: new Date(),
        info_error: null,
        info_context: r.context || null,
        maker_hint: null,
      })
      .where('id', '=', b.id)
      .execute();
    if (b.logo_name && (logo || !same)) await removeLogo(b.logo_name);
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
    let full = false;
    do {
      again = false;
      const todo = await db
        .selectFrom('brands')
        .select(['id', 'name'])
        .where((eb) => eb.or([eb('info_status', '=', 'pending'), eb.and([eb('info_status', '=', 'error'), eb('info_checked_at', '<', new Date(Date.now() - RETRY_ERROR_MS))])]))
        .orderBy('id')
        .limit(50)
        .execute();
      // Plus de 50 marques en attente : la suite est traitée sans attendre le prochain passage.
      full = todo.length === 50;
      for (const b of todo) {
        const r = await refreshBrand(b.id);
        log.info({ marque: b.name, resultat: r }, 'informations de marque');
        await new Promise((res) => setTimeout(res, 1000)); // une requête par seconde, par politesse
      }
    } while (again || full);
  } catch (e) {
    log.warn({ err: e }, 'recherche des informations de marques interrompue');
  } finally {
    running = false;
  }
}

export function startBrandInfoWorker(log: FastifyBaseLogger) {
  if (!config.brandInfo) return;
  setNewBrandHook(() => void runQueue(log));
  setTimeout(() => void pruneUnusedBrands().catch(() => {}), 5_000);
  setTimeout(() => void runQueue(log), 15_000);
  setInterval(() => void runQueue(log), 30 * 60_000).unref();
}

export function kickBrandInfo(log: FastifyBaseLogger) {
  void runQueue(log);
}
