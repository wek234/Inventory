// Migrations du schéma. Chaque migration est appliquée une seule fois (table kysely_migration).
import { Kysely, sql } from 'kysely';
import { Migrator, Migration, MigrationProvider } from 'kysely/migration';
import type { PhoneCategory } from './phones.js';

const m001: Migration = {
  async up(db: Kysely<any>) {
    const stmts = [
      sql`CREATE TABLE users (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(64) NOT NULL UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        totp_secret_enc VARCHAR(255) NULL,
        totp_enabled TINYINT(1) NOT NULL DEFAULT 0,
        totp_last_step BIGINT NULL,
        oidc_sub VARCHAR(255) NULL UNIQUE,
        failed_attempts INT NOT NULL DEFAULT 0,
        locked_until DATETIME NULL,
        password_changed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE sessions (
        id CHAR(64) NOT NULL PRIMARY KEY,
        user_id INT UNSIGNED NOT NULL,
        state ENUM('pending_totp','pending_enroll','active') NOT NULL,
        csrf VARCHAR(64) NOT NULL,
        enroll_secret_enc VARCHAR(255) NULL,
        created_at DATETIME NOT NULL,
        expires_at DATETIME NOT NULL,
        last_seen_at DATETIME NOT NULL,
        ip VARCHAR(64) NULL,
        user_agent VARCHAR(255) NULL,
        KEY idx_sessions_expires (expires_at),
        CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE locations (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        parent_id INT UNSIGNED NULL,
        name VARCHAR(120) NOT NULL,
        description TEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        KEY idx_locations_parent (parent_id),
        CONSTRAINT fk_locations_parent FOREIGN KEY (parent_id) REFERENCES locations(id) ON DELETE RESTRICT
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE categories (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        parent_id INT UNSIGNED NULL,
        name VARCHAR(120) NOT NULL,
        description TEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        KEY idx_categories_parent (parent_id),
        CONSTRAINT fk_categories_parent FOREIGN KEY (parent_id) REFERENCES categories(id) ON DELETE RESTRICT
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE attribute_defs (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        category_id INT UNSIGNED NOT NULL,
        name VARCHAR(120) NOT NULL,
        type ENUM('text','number','date','boolean','select') NOT NULL,
        unit VARCHAR(32) NULL,
        options TEXT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        UNIQUE KEY uq_def (category_id, name),
        CONSTRAINT fk_defs_category FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE statuses (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(60) NOT NULL UNIQUE,
        color VARCHAR(16) NOT NULL DEFAULT 'gris',
        sort_order INT NOT NULL DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE items (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(200) NOT NULL,
        brand VARCHAR(120) NULL,
        model VARCHAR(200) NULL,
        serial VARCHAR(120) NULL,
        quantity INT UNSIGNED NOT NULL DEFAULT 1,
        status_id INT UNSIGNED NULL,
        category_id INT UNSIGNED NULL,
        location_id INT UNSIGNED NULL,
        notes TEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        KEY idx_items_name (name),
        KEY idx_items_brand (brand),
        KEY idx_items_serial (serial),
        KEY idx_items_updated (updated_at),
        CONSTRAINT fk_items_status FOREIGN KEY (status_id) REFERENCES statuses(id) ON DELETE SET NULL,
        CONSTRAINT fk_items_category FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE RESTRICT,
        CONSTRAINT fk_items_location FOREIGN KEY (location_id) REFERENCES locations(id) ON DELETE RESTRICT
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE item_values (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        item_id INT UNSIGNED NOT NULL,
        def_id INT UNSIGNED NULL,
        name VARCHAR(120) NOT NULL,
        type ENUM('text','number','date','boolean','select') NOT NULL,
        unit VARCHAR(32) NULL,
        value_text TEXT NULL,
        value_number DECIMAL(24,6) NULL,
        value_date DATE NULL,
        value_bool TINYINT(1) NULL,
        sort_order INT NOT NULL DEFAULT 0,
        UNIQUE KEY uq_item_value (item_id, name),
        KEY idx_values_name (name),
        KEY idx_values_def (def_id),
        CONSTRAINT fk_values_item FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE,
        CONSTRAINT fk_values_def FOREIGN KEY (def_id) REFERENCES attribute_defs(id) ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE item_links (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        parent_item_id INT UNSIGNED NOT NULL,
        child_item_id INT UNSIGNED NOT NULL,
        label VARCHAR(120) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_link (parent_item_id, child_item_id),
        CONSTRAINT fk_links_parent FOREIGN KEY (parent_item_id) REFERENCES items(id) ON DELETE CASCADE,
        CONSTRAINT fk_links_child FOREIGN KEY (child_item_id) REFERENCES items(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE maintenance (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        item_id INT UNSIGNED NOT NULL,
        date DATE NOT NULL,
        title VARCHAR(200) NOT NULL,
        description TEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_maintenance_item (item_id, date),
        CONSTRAINT fk_maintenance_item FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE attachments (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        item_id INT UNSIGNED NOT NULL,
        kind ENUM('photo','facture','document') NOT NULL,
        original_name VARCHAR(255) NOT NULL,
        stored_name VARCHAR(80) NOT NULL UNIQUE,
        mime VARCHAR(100) NOT NULL,
        size INT UNSIGNED NOT NULL,
        sha256 CHAR(64) NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_attachments_item (item_id),
        CONSTRAINT fk_attachments_item FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE audit_log (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id INT UNSIGNED NULL,
        entity VARCHAR(32) NOT NULL,
        entity_id INT UNSIGNED NULL,
        action VARCHAR(32) NOT NULL,
        summary VARCHAR(255) NOT NULL,
        changes LONGTEXT NULL,
        ip VARCHAR(64) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_audit_entity (entity, entity_id),
        KEY idx_audit_created (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE import_batches (
        id CHAR(32) NOT NULL PRIMARY KEY,
        user_id INT UNSIGNED NOT NULL,
        payload LONGTEXT NOT NULL,
        created_at DATETIME NOT NULL,
        CONSTRAINT fk_import_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ];
    for (const s of stmts) await s.execute(db);
  },
  async down() {
    throw new Error('Pas de retour arrière automatique');
  },
};

// 1.3.0 : statuts « à traiter », caractéristiques facultatives, informations « sans objet », suivi des étiquettes.
const m002: Migration = {
  async up(db: Kysely<any>) {
    const stmts = [
      sql`ALTER TABLE statuses ADD COLUMN to_handle TINYINT(1) NOT NULL DEFAULT 0`,
      sql`UPDATE statuses SET to_handle = 1 WHERE name IN ('À réparer', 'En réparation')`,
      sql`ALTER TABLE attribute_defs ADD COLUMN optional TINYINT(1) NOT NULL DEFAULT 0`,
      sql`ALTER TABLE items ADD COLUMN label_printed_at DATETIME NULL`,
      sql`CREATE TABLE item_na (
        item_id INT UNSIGNED NOT NULL,
        field VARCHAR(130) NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (item_id, field),
        CONSTRAINT fk_na_item FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ];
    for (const s of stmts) await s.execute(db);
  },
  async down() {
    throw new Error('Pas de retour arrière automatique');
  },
};

// 1.4.0 : rôles, passkeys, personnes et attributions, corbeille, photo principale, type « lien », jetons d'API, métadonnées.
const m003: Migration = {
  async up(db: Kysely<any>) {
    const stmts = [
      sql`ALTER TABLE users ADD COLUMN role ENUM('admin','lecture') NOT NULL DEFAULT 'admin'`,
      sql`CREATE TABLE webauthn_credentials (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id INT UNSIGNED NOT NULL,
        credential_id VARCHAR(512) NOT NULL UNIQUE,
        public_key TEXT NOT NULL,
        counter BIGINT UNSIGNED NOT NULL DEFAULT 0,
        transports VARCHAR(255) NULL,
        name VARCHAR(100) NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_used_at DATETIME NULL,
        CONSTRAINT fk_webauthn_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE people (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(120) NOT NULL UNIQUE,
        notes TEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`ALTER TABLE items
        ADD COLUMN assigned_person_id INT UNSIGNED NULL,
        ADD COLUMN assigned_at DATE NULL,
        ADD COLUMN deleted_at DATETIME NULL,
        ADD KEY idx_items_deleted (deleted_at),
        ADD CONSTRAINT fk_items_person FOREIGN KEY (assigned_person_id) REFERENCES people(id) ON DELETE SET NULL`,
      sql`ALTER TABLE attachments ADD COLUMN is_primary TINYINT(1) NOT NULL DEFAULT 0, ADD COLUMN thumb_name VARCHAR(80) NULL`,
      sql`ALTER TABLE attribute_defs MODIFY type ENUM('text','number','date','boolean','select','url') NOT NULL`,
      sql`ALTER TABLE item_values MODIFY type ENUM('text','number','date','boolean','select','url') NOT NULL`,
      sql`CREATE TABLE api_tokens (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id INT UNSIGNED NOT NULL,
        name VARCHAR(100) NOT NULL,
        prefix VARCHAR(16) NOT NULL,
        token_hash CHAR(64) NOT NULL UNIQUE,
        scope ENUM('lecture','ecriture') NOT NULL DEFAULT 'lecture',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_used_at DATETIME NULL,
        expires_at DATETIME NULL,
        CONSTRAINT fk_tokens_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      sql`CREATE TABLE app_meta (
        k VARCHAR(64) NOT NULL PRIMARY KEY,
        v TEXT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ];
    for (const s of stmts) await s.execute(db);
  },
  async down() {
    throw new Error('Pas de retour arrière automatique');
  },
};

// 1.6 : table des marques (orthographe de référence, informations du fabricant).
// Le nom est comparé à l'octet près (utf8mb4_bin) : « Dell » et « DELL » restent deux lignes tant qu'elles ne sont pas uniformisées.
const m004: Migration = {
  async up(db) {
    await sql`CREATE TABLE brands (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
      website VARCHAR(500) NULL,
      country VARCHAR(120) NULL,
      description VARCHAR(500) NULL,
      logo_name VARCHAR(80) NULL,
      support_url VARCHAR(500) NULL,
      wikidata_id VARCHAR(20) NULL,
      info_status ENUM('pending','ok','notfound','error','manual','off') NOT NULL DEFAULT 'pending',
      info_checked_at DATETIME NULL,
      info_error VARCHAR(300) NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_brands_name (name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`.execute(db);
    // Espaces superflus retirés (en JavaScript, sans expression régulière SQL), puis une ligne par orthographe existante.
    const rows = await sql<{ id: number; brand: string }>`SELECT id, brand FROM items WHERE brand IS NOT NULL`.execute(db);
    const names = new Set<string>();
    for (const r of rows.rows) {
      const clean = String(r.brand).replace(/\s+/g, ' ').trim().slice(0, 120);
      if (clean !== r.brand) await sql`UPDATE items SET brand = ${clean || null} WHERE id = ${r.id}`.execute(db);
      if (clean) names.add(clean);
    }
    const { defaultSupportUrl } = await import('./services/brands.js');
    const { config } = await import('./config.js');
    for (const n of names) {
      await sql`INSERT IGNORE INTO brands (name, support_url, info_status) VALUES (${n}, ${defaultSupportUrl(n)}, ${config.brandInfo ? 'pending' : 'off'})`.execute(db);
    }
  },
  async down() {
    throw new Error('Pas de retour arrière automatique');
  },
};

// 1.6.1 : contexte de recherche des marques ; nouvelle vérification de toutes les marques trouvées automatiquement,
// cette fois en tenant compte des catégories de leurs objets (une marque mal identifiée est corrigée ou vidée).
const m005: Migration = {
  async up(db) {
    await sql`ALTER TABLE brands ADD COLUMN info_context VARCHAR(200) NULL AFTER info_error`.execute(db);
    await sql`UPDATE brands SET info_status = 'pending' WHERE info_status IN ('ok', 'notfound')`.execute(db);
  },
  async down() {
    throw new Error('Pas de retour arrière automatique');
  },
};

// 1.7 : fabricant d'une « marque » qui est en fait un produit (iMac → Apple), préférences par compte, recherches enregistrées.
const m006: Migration = {
  async up(db) {
    await sql`ALTER TABLE brands ADD COLUMN maker_hint VARCHAR(120) NULL AFTER info_context`.execute(db);
    // Les marques introuvables sont revérifiées une fois, pour détecter les produits.
    await sql`UPDATE brands SET info_status = 'pending' WHERE info_status = 'notfound'`.execute(db);
    await sql`CREATE TABLE user_prefs (
      user_id INT UNSIGNED NOT NULL,
      k VARCHAR(64) NOT NULL,
      v TEXT NOT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, k),
      CONSTRAINT fk_prefs_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`.execute(db);
    await sql`CREATE TABLE saved_filters (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      user_id INT UNSIGNED NOT NULL,
      name VARCHAR(80) NOT NULL,
      query VARCHAR(2000) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_saved_user (user_id),
      CONSTRAINT fk_saved_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`.execute(db);
  },
  async down() {
    throw new Error('Pas de retour arrière automatique');
  },
};

// 1.8 : téléphones fixes, portables et tablettes (catégorie « Téléphonie » et ses caractéristiques).
// N'ajoute que ce qui manque : aucune catégorie, caractéristique ou valeur existante n'est modifiée.
const m007: Migration = {
  async up(db) {
    const { PHONE_ROOT, PHONE_CHILDREN } = await import('./phones.js');
    type Cat = { id: number; parent_id: number | null; name: string };
    const cats = (await sql<Cat>`SELECT id, parent_id, name FROM categories ORDER BY id`.execute(db)).rows;
    // Base neuve : les données initiales (seed), lancées juste après, créent toutes les catégories.
    if (!cats.length) return;

    const key = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase();
    const subtree = (id: number): number[] => [id, ...cats.filter((c) => c.parent_id === id).flatMap((c) => subtree(c.id))];
    const ensure = async (c: PhoneCategory, parentId: number | null): Promise<number> => {
      const siblings = cats.filter((x) => x.parent_id === parentId);
      for (const n of [c.name, ...c.aliases]) {
        const found = siblings.find((x) => key(x.name) === key(n));
        if (found) return found.id;
      }
      const r = await sql`INSERT INTO categories (name, parent_id) VALUES (${c.name}, ${parentId})`.execute(db);
      const id = Number(r.insertId);
      cats.push({ id, parent_id: parentId, name: c.name });
      return id;
    };
    // Un nom de caractéristique est unique dans une branche : ancêtres et sous-catégories compris.
    const addDefs = async (c: PhoneCategory, catId: number, ancestors: number[]) => {
      const branch = [...ancestors, ...subtree(catId)];
      const rows = (await sql<{ category_id: number; name: string; sort_order: number }>`SELECT category_id, name, sort_order FROM attribute_defs WHERE category_id IN (${sql.join(branch)})`.execute(db)).rows;
      const taken = new Set(rows.map((r) => key(r.name)));
      let sort = rows.filter((r) => r.category_id === catId).reduce((m, r) => Math.max(m, r.sort_order), -1) + 1;
      for (const d of c.defs) {
        if (taken.has(key(d.name))) continue;
        await sql`INSERT INTO attribute_defs (category_id, name, type, unit, options, sort_order, optional)
          VALUES (${catId}, ${d.name}, ${d.type}, ${d.unit ?? null}, ${d.options ? JSON.stringify(d.options) : null}, ${sort++}, ${d.optional ? 1 : 0})`.execute(db);
      }
    };

    const root = await ensure(PHONE_ROOT, null);
    await addDefs(PHONE_ROOT, root, []);
    for (const c of PHONE_CHILDREN) await addDefs(c, await ensure(c, root), [root]);
  },
  async down() {
    throw new Error('Pas de retour arrière automatique');
  },
};

class Provider implements MigrationProvider {
  async getMigrations() {
    return { '001_init': m001, '002_dashboard': m002, '003_v14': m003, '004_marques': m004, '005_marques_contexte': m005, '006_v17': m006, '007_telephonie': m007 };
  }
}

export async function migrate(db: Kysely<any>) {
  const migrator = new Migrator({ db, provider: new Provider() });
  const { error, results } = await migrator.migrateToLatest();
  for (const r of results ?? []) {
    console.log(`migration ${r.migrationName} : ${r.status === 'Success' ? 'appliquée' : r.status}`);
  }
  if (error) throw error;
}
