// Catégorie « Téléphonie » : partagée par les données initiales (base neuve) et la migration 007 (base existante).
import type { AttrType } from './db.js';

export interface PhoneDef {
  name: string;
  type: AttrType;
  unit?: string;
  options?: string[];
  optional?: boolean; // non comptée dans la complétude des fiches
}
export interface PhoneCategory {
  name: string;
  /** Noms équivalents : une catégorie déjà créée à la main sous l'un de ces noms est complétée au lieu d'être doublée. */
  aliases: string[];
  defs: PhoneDef[];
}

export const PHONE_ROOT: PhoneCategory = {
  name: 'Téléphonie',
  aliases: ['Téléphones', 'Téléphone'],
  defs: [
    { name: 'Année', type: 'number' },
    { name: 'Couleur', type: 'text', optional: true },
    { name: 'Numéro de ligne', type: 'text', optional: true },
    { name: 'Chargeur ou alimentation', type: 'boolean', optional: true },
  ],
};

// Communes aux téléphones portables et aux tablettes.
const MOBILE_DEFS: PhoneDef[] = [
  { name: 'Stockage', type: 'number', unit: 'Go', optional: true },
  { name: 'RAM', type: 'number', unit: 'Go', optional: true },
  { name: 'OS', type: 'text', optional: true },
  { name: 'Taille écran', type: 'number', unit: 'pouces', optional: true },
  { name: 'Santé batterie', type: 'number', unit: '%', optional: true },
  { name: 'Réseau mobile', type: 'select', options: ['2G', '3G', '4G', '5G'], optional: true },
  { name: 'Format SIM', type: 'select', options: ['Mini-SIM', 'Micro-SIM', 'Nano-SIM', 'eSIM', 'Nano-SIM + eSIM'], optional: true },
  { name: 'Double SIM', type: 'boolean', optional: true },
  { name: 'Débloqué tout opérateur', type: 'boolean', optional: true },
  { name: 'Compte constructeur retiré', type: 'boolean', optional: true },
];

export const PHONE_CHILDREN: PhoneCategory[] = [
  {
    name: 'Téléphones fixes',
    aliases: ['Téléphone fixe', 'Fixes', 'Fixe'],
    defs: [
      { name: 'Type de poste', type: 'select', options: ['Filaire', 'Sans fil (DECT)', 'IP (VoIP)'] },
      { name: 'Raccordement', type: 'select', options: ['Prise T', 'RJ11', 'RJ45', 'RNIS', 'Wi-Fi'] },
      { name: 'Numérotation', type: 'select', options: ['Touches', 'Cadran'], optional: true },
      { name: 'Nombre de combinés', type: 'number', optional: true },
      { name: 'Répondeur', type: 'boolean', optional: true },
    ],
  },
  {
    name: 'Téléphones portables',
    aliases: ['Téléphone portable', 'Téléphones mobiles', 'Portables', 'Portable', 'Mobiles', 'Mobile', 'Smartphones'],
    defs: [
      { name: 'Type de téléphone', type: 'select', options: ['Smartphone', 'À touches', 'À clapet', 'Coulissant'] },
      // Texte et non nombre : 15 chiffres, zéros de tête à conserver.
      { name: 'IMEI', type: 'text' },
      { name: 'IMEI 2', type: 'text', optional: true },
      ...MOBILE_DEFS,
    ],
  },
  {
    name: 'Tablettes',
    aliases: ['Tablette'],
    defs: [
      // Facultatif : une tablette Wi-Fi n'a pas d'IMEI.
      { name: 'IMEI', type: 'text', optional: true },
      ...MOBILE_DEFS,
    ],
  },
];
