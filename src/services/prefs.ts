// Préférences propres à chaque compte (colonnes de la liste…), retrouvées sur tous les appareils.
import { db } from '../db.js';

export async function getPref<T>(userId: number, k: string, fallback: T): Promise<T> {
  const row = await db.selectFrom('user_prefs').select('v').where('user_id', '=', userId).where('k', '=', k).executeTakeFirst();
  if (!row) return fallback;
  try {
    return JSON.parse(row.v) as T;
  } catch {
    return fallback;
  }
}

export async function setPref(userId: number, k: string, value: unknown) {
  const v = JSON.stringify(value);
  await db.insertInto('user_prefs').values({ user_id: userId, k, v }).onDuplicateKeyUpdate({ v }).execute();
}

export async function deletePref(userId: number, k: string) {
  await db.deleteFrom('user_prefs').where('user_id', '=', userId).where('k', '=', k).execute();
}
