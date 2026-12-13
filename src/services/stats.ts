// Statistiques : répartitions par catégorie, emplacement, marque, statut, année, et ajouts par mois.
import { sql } from 'kysely';
import { db } from '../db.js';
import { config } from '../config.js';
import { Tree, loadTree, subtreeTotals } from './tree.js';

export interface Bar {
  label: string;
  n: number;
  href: string;
  sub?: Bar[];
  color?: string;
}

const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

function treeBars(tree: Tree, counts: Map<number | null, number>, param: string, withSub: boolean): Bar[] {
  const totals = subtreeTotals(tree, counts);
  const total = (id: number) => totals.get(id) ?? 0;
  return tree.flat
    .filter((e) => e.depth === 0)
    .map((e) => ({
      label: e.name,
      n: total(e.id),
      href: `/objets?${param}=${e.id}`,
      sub: withSub
        ? (tree.byId.get(e.id)?.children ?? []).map((c) => ({ label: c.name, n: total(c.id), href: `/objets?${param}=${c.id}` })).filter((b) => b.n > 0).sort((a, b) => b.n - a.n)
        : undefined,
    }))
    .filter((b) => b.n > 0)
    .sort((a, b) => b.n - a.n);
}

/** Ajouts des 12 derniers mois (mois du fuseau de l'application), du plus ancien au plus récent. */
async function addedByMonth(months = 12): Promise<{ label: string; key: string; n: number }[]> {
  const rows = await db.selectFrom('items').select('created_at').where('deleted_at', 'is', null).where('created_at', '>=', new Date(Date.now() - (months + 1) * 31 * 86400_000)).execute();
  const fmt = new Intl.DateTimeFormat('fr-CA', { year: 'numeric', month: '2-digit', timeZone: config.timezone });
  const key = (d: Date) => fmt.format(d).slice(0, 7);
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(key(new Date(r.created_at)), (counts.get(key(new Date(r.created_at))) ?? 0) + 1);
  const out: { label: string; key: string; n: number }[] = [];
  const now = new Date();
  const [y0, m0] = key(now).split('-').map(Number);
  for (let i = months - 1; i >= 0; i--) {
    let y = y0, m = m0 - i;
    while (m <= 0) {
      m += 12;
      y--;
    }
    const k = `${y}-${String(m).padStart(2, '0')}`;
    out.push({ key: k, label: `${MONTHS[m - 1]}${m === 1 || i === months - 1 ? ' ' + y : ''}`, n: counts.get(k) ?? 0 });
  }
  return out;
}

/** Caractéristique « Année » (ou « Year ») : nombre d'objets par année. */
async function byYear(): Promise<{ attr: string | null; bars: Bar[] }> {
  const rows = await db
    .selectFrom('item_values')
    .innerJoin('items', 'items.id', 'item_values.item_id')
    .select(['item_values.name', 'item_values.value_number', 'item_values.value_text', 'item_values.value_date'])
    .where('items.deleted_at', 'is', null)
    .where(sql<boolean>`LOWER(item_values.name) IN ('année', 'annee', 'year', 'année de fabrication', 'année de sortie')`)
    .execute();
  if (!rows.length) return { attr: null, bars: [] };
  const attr = rows[0].name;
  const counts = new Map<number, number>();
  for (const r of rows) {
    const raw = r.value_number ?? r.value_date ?? r.value_text ?? '';
    const m = /(1[89]\d\d|20\d\d)/.exec(String(raw));
    if (m) counts.set(Number(m[1]), (counts.get(Number(m[1])) ?? 0) + 1);
  }
  const bars = [...counts]
    .sort((a, b) => a[0] - b[0])
    .map(([y, n]) => ({ label: String(y), n, href: `/objets?attr=${encodeURIComponent(attr)}&op=eq&val=${y}` }));
  return { attr, bars };
}

/** Barres par marque (lien vers la page de la marque si elle existe), des plus fréquentes aux plus rares. */
async function brandBars(counts: Map<string | null, number>): Promise<Bar[]> {
  const brandIds = new Map((await db.selectFrom('brands').select(['id', 'name']).execute()).map((b) => [b.name, b.id]));
  return [...counts]
    .filter(([b]) => b)
    .map(([b, n]) => ({ label: b as string, n, href: brandIds.has(b as string) ? `/marques/${brandIds.get(b as string)}` : `/objets?marque=${encodeURIComponent(b as string)}` }))
    .sort((a, b) => b.n - a.n || a.label.localeCompare(b.label, 'fr'));
}

/** Résumé du tableau de bord : ajouts sur 12 mois et marques, sans le reste des statistiques. */
export async function dashboardStats() {
  const rows = await db
    .selectFrom('items')
    .select([sql<string>`items.brand COLLATE utf8mb4_bin`.as('brand'), db.fn.countAll<number>().as('n')])
    .where('deleted_at', 'is', null)
    .where('brand', 'is not', null)
    .where('brand', '!=', '')
    .groupBy(sql`items.brand COLLATE utf8mb4_bin`)
    .execute();
  const [months, brands] = await Promise.all([addedByMonth(12), brandBars(new Map(rows.map((r) => [String(r.brand), Number(r.n)])))]);
  return { months, brands };
}

export async function computeStats() {
  const [cats, locs] = await Promise.all([loadTree('categories'), loadTree('locations')]);
  const items = await db
    .selectFrom('items')
    .select(['id', 'category_id', 'location_id', 'status_id', 'quantity', 'assigned_person_id', sql<string | null>`items.brand COLLATE utf8mb4_bin`.as('brand')])
    .where('deleted_at', 'is', null)
    .execute();
  const count = <K,>(key: (i: (typeof items)[number]) => K) => {
    const m = new Map<K, number>();
    for (const i of items) m.set(key(i), (m.get(key(i)) ?? 0) + 1);
    return m;
  };
  const byCat = count((i) => i.category_id);
  const byLoc = count((i) => i.location_id);
  const byBrandMap = count((i) => i.brand || null);
  const byStatusMap = count((i) => i.status_id);
  const statuses = await db.selectFrom('statuses').select(['id', 'name', 'color']).orderBy('sort_order').execute();
  const withPhoto = await db
    .selectFrom('attachments')
    .innerJoin('items', 'items.id', 'attachments.item_id')
    .select(sql<number>`COUNT(DISTINCT attachments.item_id)`.as('n'))
    .where('attachments.kind', '=', 'photo')
    .where('items.deleted_at', 'is', null)
    .executeTakeFirstOrThrow();
  const brands = await brandBars(byBrandMap);
  const status: Bar[] = statuses.map((s) => ({ label: s.name, n: byStatusMap.get(s.id) ?? 0, href: `/objets?status=${s.id}`, color: s.color })).filter((b) => b.n > 0);
  if (byStatusMap.get(null)) status.push({ label: 'Sans statut', n: byStatusMap.get(null)!, href: '/objets?status=none', color: 'gris' });

  return {
    totals: {
      items: items.length,
      units: items.reduce((s, i) => s + i.quantity, 0),
      brands: brands.length,
      withPhoto: Number(withPhoto.n),
      assigned: items.filter((i) => i.assigned_person_id).length,
    },
    categories: treeBars(cats, byCat, 'cat', true),
    noCategory: byCat.get(null) ?? 0,
    locations: treeBars(locs, byLoc, 'loc', true),
    noLocation: byLoc.get(null) ?? 0,
    brands,
    noBrand: byBrandMap.get(null) ?? 0,
    status,
    years: await byYear(),
    months: await addedByMonth(12),
  };
}

/** Histogramme en SVG (hauteurs en attributs : compatible avec la politique de sécurité sans style en ligne). */
export function columnChart(data: { label: string; n: number; href?: string }[], opts: { height?: number; labelEvery?: number } = {}): string {
  const h = opts.height ?? 120;
  const bw = 28, gap = 8, top = 16, bottom = 22, pad = 22; // marge pour les libellés des colonnes aux extrémités
  const w = data.length * (bw + gap) + pad * 2;
  const max = Math.max(1, ...data.map((d) => d.n));
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  const every = opts.labelEvery ?? 1;
  const bars = data
    .map((d, i) => {
      const bh = Math.round(((h - top - bottom) * d.n) / max);
      const x = pad + i * (bw + gap);
      const y = h - bottom - bh;
      const rect = `<rect class="cc-bar" x="${x}" y="${y}" width="${bw}" height="${Math.max(bh, d.n ? 2 : 0)}" rx="3"><title>${esc(d.label)} : ${d.n}</title></rect>`;
      const val = d.n ? `<text class="cc-val" x="${x + bw / 2}" y="${y - 4}" text-anchor="middle">${d.n}</text>` : '';
      const lab = i % every === 0 || i === data.length - 1 ? `<text class="cc-lab" x="${x + bw / 2}" y="${h - 6}" text-anchor="middle">${esc(d.label)}</text>` : '';
      const inner = rect + val + lab;
      return d.href ? `<a href="${esc(d.href)}">${inner}</a>` : inner;
    })
    .join('');
  return `<svg class="col-chart" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Histogramme">${bars}</svg>`;
}
