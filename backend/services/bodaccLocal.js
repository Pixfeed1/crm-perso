// Annonces BODACC gardées dans le CRM pour les SIREN suivis (les prestataires) : la vérification du lundi les lit ici
// au lieu d'interroger le BODACC prestataire par prestataire (300 appels de suite : refus 403 le 30/11/2026).
// - SIREN suivi : son historique (procédures collectives, radiations, ventes du fonds) est demandé UNE fois au
//   BODACC, en tâche de fond et par petits lots ;
// - ses nouvelles annonces arrivent ensuite par le relevé quotidien (toutes les annonces du jour sont lues : celles
//   des SIREN suivis sont gardées), chaque jour relevé étant noté ;
// - un SIREN est « à jour » si tous les jours depuis sa dernière interrogation ont été relevés ; sinon (CRM arrêté
//   plus d'une semaine, relevé en panne) il est réinterrogé une fois.
// Les annonces sont réduites à ce que la vérification lit (pas le texte complet des jugements). Aucune API d'IA.
const prets = new WeakSet();
async function assurerTables(q) {
  if (prets.has(q)) return;
  await q.query(`
    CREATE TABLE IF NOT EXISTS bodacc_sirens (siren TEXT PRIMARY KEY, interroge_le TIMESTAMPTZ NOT NULL, annonces INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS bodacc_annonces (id TEXT PRIMARY KEY, siren TEXT NOT NULL, dateparution DATE, annonce JSONB NOT NULL, garde_le TIMESTAMPTZ DEFAULT NOW());
    CREATE INDEX IF NOT EXISTS idx_bodacc_annonces_siren ON bodacc_annonces (siren);
    CREATE TABLE IF NOT EXISTS bodacc_releves (jour DATE PRIMARY KEY, annonces INTEGER, gardees INTEGER, releve_le TIMESTAMPTZ DEFAULT NOW());`);
  prets.add(q);
}

const FAMILLES = /^(collective|radiation|vente)$/i;
const jourIso = (d) => new Date(d).toISOString().slice(0, 10);
const sirensDe = (a) => [...new Set([].concat(a.registre || []).map((x) => String(x).replace(/\D/g, '')).filter((x) => /^\d{9}$/.test(x)))];
const json = (v) => { if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
// Annonce réduite : ce que lit preuveBodacc (famille, libellé, date, tribunal, lien, nature du jugement).
function reduire(a) {
  const j = json(a.jugement);
  return {
    id: a.id || null, dateparution: a.dateparution || null, familleavis: a.familleavis || null, familleavis_lib: a.familleavis_lib || null, typeavis_lib: a.typeavis_lib || null,
    tribunal: a.tribunal || null, url_complete: a.url_complete || null, commercant: a.commercant || null, registre: [].concat(a.registre || []),
    jugement: j ? JSON.stringify({ famille: j.famille || null, nature: j.nature || null, date: j.date || null }) : null,
  };
}
const idDe = (a, siren) => String(a.id || `${siren}-${a.dateparution || ''}-${a.familleavis || ''}-${require('crypto').createHash('sha1').update(JSON.stringify(a)).digest('hex').slice(0, 12)}`);

/** Garde des annonces (familles utiles seulement) ; sirens : n'en garder que pour ces SIREN. Renvoie le nombre gardé. */
async function garder(db, annonces, { sirens = null, siren = null } = {}) {
  const lignes = [];
  for (const a of annonces || []) {
    if (!FAMILLES.test(String(a.familleavis || '')) && !/proc[ée]dures? collectives?|radiation|ventes? et cessions?/i.test(String(a.familleavis_lib || ''))) continue;
    const liste = siren ? [siren] : sirensDe(a).filter((s) => !sirens || sirens.has(s));
    for (const s of liste) lignes.push([`${idDe(a, s)}:${s}`, s, a.dateparution || null, JSON.stringify(reduire(a))]);
  }
  for (let i = 0; i < lignes.length; i += 500) {
    const lot = lignes.slice(i, i + 500);
    await db.pool.query(
      `INSERT INTO bodacc_annonces (id, siren, dateparution, annonce) SELECT * FROM UNNEST($1::text[], $2::text[], $3::date[], $4::jsonb[]) ON CONFLICT (id) DO NOTHING`,
      [lot.map((l) => l[0]), lot.map((l) => l[1]), lot.map((l) => l[2]), lot.map((l) => l[3])]);
  }
  return lignes.length;
}

/** Relevé quotidien : annonces du jour gardées pour les SIREN suivis ; jour noté comme relevé. */
async function releve(db, jour, annonces) {
  await assurerTables(db.pool);
  const tous = [...new Set((annonces || []).flatMap(sirensDe))];
  const suivis = tous.length ? new Set((await db.pool.query('SELECT siren FROM bodacc_sirens WHERE siren = ANY($1::text[])', [tous])).rows.map((r) => r.siren)) : new Set();
  const gardees = suivis.size ? await garder(db, annonces, { sirens: suivis }) : 0;
  await db.pool.query('INSERT INTO bodacc_releves (jour, annonces, gardees) VALUES ($1, $2, $3) ON CONFLICT (jour) DO UPDATE SET annonces = EXCLUDED.annonces, gardees = EXCLUDED.gardees, releve_le = NOW()',
    [jour, (annonces || []).length, gardees]);
  return gardees;
}

// Jours non relevés entre la dernière interrogation d'un SIREN et la veille.
const SQL_TROU = `EXISTS (SELECT 1 FROM generate_series(b.interroge_le::date, $1::date, '1 day') d WHERE NOT EXISTS (SELECT 1 FROM bodacc_releves r WHERE r.jour = d::date))`;
async function aJour(db, siren, maintenant = new Date()) {
  await assurerTables(db.pool);
  const veille = jourIso(new Date(maintenant).getTime() - 86400000);
  const r = (await db.pool.query(`SELECT ${SQL_TROU} AS trou FROM bodacc_sirens b WHERE b.siren = $2`, [veille, siren])).rows[0];
  return !!r && !r.trou;
}

/** Historique d'un SIREN demandé au BODACC (fetch : annoncesBodacc), gardé ; le SIREN devient suivi. */
async function interroger(db, siren, fetch, maintenant = new Date()) {
  await assurerTables(db.pool);
  const annonces = await fetch(siren);
  const n = await garder(db, annonces, { siren });
  await db.pool.query('INSERT INTO bodacc_sirens (siren, interroge_le, annonces) VALUES ($1, $2, $3) ON CONFLICT (siren) DO UPDATE SET interroge_le = EXCLUDED.interroge_le, annonces = EXCLUDED.annonces', [siren, new Date(maintenant), n]);
  return annonces;
}

/**
 * Annonces d'un SIREN : celles gardées s'il est à jour (aucun appel), sinon demandées au BODACC (une fois).
 * apiPermise=false : pas d'appel (erreur « api » levée) ; l'erreur d'un appel porte e.api = true.
 */
async function annoncesDe(db, siren, { fetch, maintenant = new Date(), apiPermise = true } = {}) {
  if (await aJour(db, siren, maintenant)) {
    const { rows } = await db.pool.query('SELECT annonce FROM bodacc_annonces WHERE siren = $1 ORDER BY dateparution DESC NULLS LAST', [siren]);
    return { source: 'local', annonces: rows.map((r) => r.annonce) };
  }
  if (!apiPermise) throw Object.assign(new Error('indisponible (3 échecs de suite), non interrogé'), { api: true });
  try { return { source: 'bodacc', annonces: await interroger(db, siren, fetch, maintenant) }; }
  catch (e) { throw Object.assign(e, { api: true }); }
}

/**
 * Suivi en tâche de fond : SIREN des prestataires pas encore suivis (ou plus à jour) interrogés par petits lots,
 * avec une pause entre chaque ; arrêt au 3e échec de suite (repris au passage suivant).
 */
async function suivre(db, { fetch, limite = 15, pause = 4000, maintenant = () => new Date() } = {}) {
  await assurerTables(db.pool);
  const veille = jourIso(maintenant().getTime() - 86400000);
  const bodacc = (await db.pool.query("SELECT to_regclass('prestataires_bodacc') IS NOT NULL AS ok")).rows[0].ok;
  const { rows } = await db.pool.query(
    `SELECT s.siren FROM (SELECT siren FROM prestataires WHERE siren ~ '^[0-9]{9}$' AND ignore_le IS NULL
                          ${bodacc ? "UNION SELECT siren FROM prestataires_bodacc WHERE domaine IS NOT NULL AND siren ~ '^[0-9]{9}$'" : ''}) s
       LEFT JOIN bodacc_sirens b ON b.siren = s.siren
      WHERE b.siren IS NULL OR ${SQL_TROU}
      ORDER BY (b.siren IS NULL) DESC, s.siren LIMIT $2`, [veille, limite]);
  const out = { a_suivre: rows.length, suivis: 0, echecs: 0, erreur: null };
  let deSuite = 0;
  for (const [i, r] of rows.entries()) {
    try { await interroger(db, r.siren, fetch, maintenant()); out.suivis++; deSuite = 0; }
    catch (e) { out.echecs++; deSuite++; out.erreur = e.message; if (deSuite >= 3) break; }
    if (pause && i < rows.length - 1) await new Promise((ok) => setTimeout(ok, pause));
  }
  return out;
}

async function etat(db) {
  await assurerTables(db.pool);
  const s = (await db.pool.query('SELECT COUNT(*)::int AS n FROM bodacc_sirens')).rows[0].n;
  const a = (await db.pool.query('SELECT COUNT(*)::int AS n FROM bodacc_annonces')).rows[0].n;
  const j = (await db.pool.query('SELECT MAX(jour) AS dernier, COUNT(*)::int AS n FROM bodacc_releves')).rows[0];
  return { sirens_suivis: s, annonces_gardees: a, jours_releves: j.n, dernier_jour_releve: j.dernier };
}

module.exports = { assurerTables, garder, releve, aJour, interroger, annoncesDe, suivre, etat, reduire };
