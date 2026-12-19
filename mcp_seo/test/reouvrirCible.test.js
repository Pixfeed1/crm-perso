// update_link_target : réouverture d'une cible écartée à tort (ecarte -> nouveau), refus de toute autre transition.
// Base jetable au schéma réel (DATABASE_SCHEMA + ensureSeoTables : colonnes, trigger, droits du connecteur), outil
// appelé avec le rôle du connecteur (mcp_seo_ro), comme en production. Aucun appel extérieur.
// Lancer avec MCP_PGTEST=postgres://postgres@127.0.0.1:55432 (sinon ignoré).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import pg from 'pg';

const URL_PG = process.env.MCP_PGTEST;
const opts = { skip: !URL_PG && 'MCP_PGTEST absent' };
const require = createRequire(import.meta.url);
const BASE = 'mcp_reouvrir_test';
let admin, pool, mcp, niche;

before(async () => {
  if (!URL_PG) return;
  admin = new pg.Client({ connectionString: `${URL_PG}/postgres` });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${BASE}`);
  await admin.query(`CREATE DATABASE ${BASE}`);
  await admin.query("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_seo_ro') THEN CREATE ROLE mcp_seo_ro NOLOGIN; END IF; END $$;");
  pool = new pg.Pool({ connectionString: `${URL_PG}/${BASE}` });
  const { DATABASE_SCHEMA, ensureSeoTables } = require('../../backend/scripts/autoInitDatabase.js');
  for (const name of ['seo_niches', 'seo_link_targets', 'seo_link_target_spots']) {
    const cols = Object.entries(DATABASE_SCHEMA[name].columns).map(([c, d]) => `${c} ${d}`).join(', ');
    await pool.query(`CREATE TABLE IF NOT EXISTS ${name} (${cols})`);
  }
  const c = await pool.connect();
  try { await ensureSeoTables(c); } finally { c.release(); }
  // Connexion du connecteur : rôle mcp_seo_ro (droits d'écriture limités par colonne + trigger).
  mcp = new pg.Pool({ connectionString: `${URL_PG}/${BASE}`, options: '-c role=mcp_seo_ro' });
  assert.equal((await mcp.query('SELECT current_user AS u')).rows[0].u, 'mcp_seo_ro');
});

after(async () => {
  if (!URL_PG) return;
  await mcp.end(); await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${BASE}`).catch(() => {}); await admin.end();
});

async function campagne() {
  await pool.query('TRUNCATE seo_niches RESTART IDENTITY CASCADE');
  niche = (await pool.query("INSERT INTO seo_niches (name, site_cible, site_id) VALUES ('Critiques ciné', 'jurojin.net', 2) RETURNING id")).rows[0].id;
  await pool.query(`INSERT INTO seo_link_targets (niche_id, domain, statut, raison_ecarte, lang, dofollow, rel_verifie_le, notes) VALUES
    ($1, 'critique-film.fr', 'ecarte', 'hors FR (en)', 'en', TRUE, NOW(), NULL),
    ($1, 'blog-cine.fr', 'contacte', NULL, 'fr', TRUE, NOW(), 'mail envoyé le 12'),
    ($1, 'agence-x.fr', 'ecarte', 'agence (concurrent)', 'fr', NULL, NULL, NULL),
    ($1, 'lien-ok.fr', 'lien_obtenu', NULL, 'fr', TRUE, NOW(), NULL)`, [niche]);
}
const cible = async (d) => (await pool.query('SELECT * FROM seo_link_targets WHERE domain = $1', [d])).rows[0];
const compteurs = async (tools) => {
  const [c] = await tools.listLinkCampaigns(pool, 2);
  return { nb_cibles: c.nb_cibles, contactees: c.contactees, dofollow_possibles: c.dofollow_possibles, liens_obtenus: c.liens_obtenus };
};

test('réouverture depuis « ecarte » : statut nouveau, raison d\'écart vidée, réouverture datée, compteurs inchangés', opts, async () => {
  await campagne();
  const tools = await import('../tools.js');
  const avant = await compteurs(tools);
  assert.deepEqual(avant, { nb_cibles: 4, contactees: 2, dofollow_possibles: 3, liens_obtenus: 1 });

  const r = await tools.updateLinkTarget(mcp, niche, 'https://www.critique-film.fr/', { statut: 'nouveau', raison: 'détection de langue erronée : site entièrement en français' });
  assert.equal(r.reouverte, true);
  assert.equal(r.statut, 'nouveau');
  assert.equal(r.raison_ecarte, null);
  assert.equal(r.raison_ecarte_precedente, 'hors FR (en)');
  assert.equal(r.reactive_raison, 'détection de langue erronée : site entièrement en français');
  assert.ok(r.reactive_le instanceof Date);

  const t = await cible('critique-film.fr');
  assert.equal(t.statut, 'nouveau');
  assert.equal(t.raison_ecarte, null);
  assert.ok(t.reactive_le);
  assert.equal(t.dofollow, true);                                   // lecture du rel conservée
  assert.deepEqual(await compteurs(tools), avant);                  // ni contactée, ni cible en plus, dofollow inchangé
  assert.equal((await tools.getLinkTargets(pool, niche, 'nouveau')).map((x) => x.domain).join(), 'critique-film.fr');

  // Rouvrir une seconde fois : la cible n'est plus écartée, refus.
  await assert.rejects(tools.updateLinkTarget(mcp, niche, 'critique-film.fr', { statut: 'nouveau', raison: 'x' }), /statut « nouveau », pas « ecarte »/);
  // Raison obligatoire.
  await assert.rejects(tools.updateLinkTarget(mcp, niche, 'agence-x.fr', { statut: 'nouveau' }), /raison requise/);
  assert.equal((await cible('agence-x.fr')).statut, 'ecarte');
  // Champs ordinaires : sortie inchangée (pas de champs de statut).
  const n = await tools.updateLinkTarget(mcp, niche, 'critique-film.fr', { notes: 'à contacter via le formulaire' });
  assert.deepEqual(Object.keys(n).sort(), ['concurrent', 'concurrent_motif', 'domain', 'notes', 'porte_note', 'porte_type', 'porte_url']);
});

test('refus d\'une transition depuis « contacte » (et de toute autre que ecarte -> nouveau), rien modifié', opts, async () => {
  await campagne();
  const tools = await import('../tools.js');
  const avant = await cible('blog-cine.fr');

  await assert.rejects(
    tools.updateLinkTarget(mcp, niche, 'blog-cine.fr', { statut: 'nouveau', raison: 'relancer', notes: 'écrasée ?' }),
    (e) => /Transition refusée/.test(e.message) && /« contacte », pas « ecarte »/.test(e.message) && /rien n'a été modifié/.test(e.message));
  await assert.rejects(tools.updateLinkTarget(mcp, niche, 'blog-cine.fr', { statut: 'ecarte', raison: 'x' }), /« contacte » -> « ecarte »/);
  await assert.rejects(tools.updateLinkTarget(mcp, niche, 'lien-ok.fr', { statut: 'nouveau', raison: 'x' }), /« lien_obtenu », pas « ecarte »/);
  await assert.rejects(tools.updateLinkTarget(mcp, niche, 'agence-x.fr', { statut: 'a_contacter', raison: 'x' }), /Seule la réouverture/);

  const apres = await cible('blog-cine.fr');
  assert.deepEqual(apres, avant);                                   // statut ET notes intacts
  assert.equal((await cible('lien-ok.fr')).statut, 'lien_obtenu');
  assert.equal((await cible('agence-x.fr')).statut, 'ecarte');

  // Garde-fou en base : même en SQL direct, le connecteur ne peut faire que la réouverture.
  await assert.rejects(mcp.query("UPDATE seo_link_targets SET statut = 'nouveau' WHERE domain = 'blog-cine.fr'"), (e) => e.code === '42501');
  await assert.rejects(mcp.query("UPDATE seo_link_targets SET raison_ecarte = NULL WHERE domain = 'agence-x.fr'"), (e) => e.code === '42501');
  await assert.rejects(mcp.query("UPDATE seo_link_targets SET contact_email = 'a@b.fr' WHERE domain = 'blog-cine.fr'"), (e) => e.code === '42501');
  assert.equal((await cible('blog-cine.fr')).statut, 'contacte');
});

test('interface (PATCH cible) : la réouverture est datée et sa raison gardée ; autres transitions inchangées', opts, async () => {
  await campagne();
  const ctrl = require('../../backend/controllers/seoBacklinksController.js');
  const appel = async (id, body) => {
    let code = 200, out;
    const res = { status(c) { code = c; return this; }, json(o) { out = o; return this; } };
    await ctrl.updateTarget({ app: { locals: { db: { pool } } }, params: { id: String(id) }, body }, res);
    return { code, out };
  };
  const a = await cible('agence-x.fr');
  const r = await appel(a.id, { statut: 'nouveau', raison_reactivation: 'pas une agence : blog perso' });
  assert.equal(r.code, 200);
  assert.equal(r.out.statut, 'nouveau');
  assert.equal(r.out.raison_ecarte, null);
  assert.equal(r.out.reactive_raison, 'pas une agence : blog perso');
  assert.ok(r.out.reactive_le);
  // Une transition ordinaire de l'interface ne date aucune réouverture.
  const b = await cible('blog-cine.fr');
  const r2 = await appel(b.id, { statut: 'refus' });
  assert.equal(r2.out.statut, 'refus');
  assert.equal(r2.out.reactive_le, null);
  assert.equal(r2.out.reactive_raison, null);
});
