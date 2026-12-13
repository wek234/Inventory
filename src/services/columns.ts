// Colonnes de la liste des objets, au choix de chaque compte. Le nom (et la photo) est toujours affiché.
export const BASE_COLUMNS: Record<string, { label: string; sort: string | null }> = {
  brand: { label: 'Marque', sort: 'brand' },
  model: { label: 'Modèle', sort: 'model' },
  serial: { label: 'N° de série', sort: 'serial' },
  category: { label: 'Catégorie', sort: 'category' },
  location: { label: 'Emplacement', sort: 'location' },
  status: { label: 'Statut', sort: 'status' },
  quantity: { label: 'Quantité', sort: 'quantity' },
  person: { label: 'Attribué à', sort: 'person' },
  updated: { label: 'Modifié le', sort: 'updated' },
  created: { label: 'Créé le', sort: 'created' },
};
export const DEFAULT_COLUMNS = ['brand', 'model', 'category', 'location', 'status'];
export const MAX_ATTR_COLUMNS = 8;

export interface Column {
  key: string;
  label: string;
  sort: string | null;
  attr: string | null; // nom de la caractéristique pour une colonne « c:… »
}

/** Colonnes enregistrées → colonnes affichables (inconnues ignorées ; caractéristiques après les colonnes de base). */
export function resolveColumns(saved: unknown, attrNames: string[]): Column[] {
  const keys = Array.isArray(saved) ? saved.filter((k): k is string => typeof k === 'string') : DEFAULT_COLUMNS;
  const known = new Map(attrNames.map((n) => [n.toLocaleLowerCase('fr'), n]));
  const base = Object.keys(BASE_COLUMNS).filter((k) => keys.includes(k)).map((k) => ({ key: k, label: BASE_COLUMNS[k].label, sort: BASE_COLUMNS[k].sort, attr: null }));
  const attrs = keys
    .filter((k) => k.startsWith('c:'))
    .map((k) => known.get(k.slice(2).toLocaleLowerCase('fr')))
    .filter((n): n is string => !!n)
    .slice(0, MAX_ATTR_COLUMNS)
    .map((n) => ({ key: `c:${n}`, label: n, sort: `c:${n}`, attr: n }));
  return [...base, ...attrs];
}
