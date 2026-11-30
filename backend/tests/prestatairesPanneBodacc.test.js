// Vérification des prestataires quand le BODACC refuse (403 du lundi 30/11) : refus passagers réessayés, preuves déjà
// établies gardées (jamais remises à « sans problème »), BODACC plus interrogé après 3 échecs de suite, rattrapage.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hasDb, withSchema } = require('./helpers/db');
const P = require('../services/prestataireService');

test('BODACC : 403 puis 200 → réessayé ; 403 persistant → dernière réponse', async () => {
  const reponses = [{ status: 403 }, { status: 429 }, { status: 200, data: { results: [] } }];
  const appels = [];
  const r = await P.getBodacc('https://bodacc', { limit: 1 }, { attentes: [0, 0, 0], http: async (u, o) => { appels.push(o.params); return reponses.shift(); } });
  assert.deepEqual([r.status, appels.length], [200, 3]);
  const r2 = await P.getBodacc('https://bodacc', {}, { attentes: [0, 0], http: async () => ({ status: 403 }) });
  assert.equal(r2.status, 403);
  const r3 = await P.getBodacc('https://bodacc', {}, { attentes: [0], http: async () => ({ status: 400 }) });
  assert.equal(r3.status, 400, 'une vraie erreur n\'est pas réessayée');
});

test('panne du BODACC : preuves gardées, plus interrogé après 3 échecs, rattrapage sans mail', { skip: !hasDb() && 'TEST_DATABASE_URL absent' }, async () => {
  await withSchema('prest_panne', async ({ pool }) => {
    const db = { pool };
    await P.assurerTables(pool);
    const procedure = { source: 'BODACC', type: 'procedure', niveau: 3, nature: "Jugement d'ouverture de liquidation judiciaire", date: '2026-11-20', tribunal: 'Tribunal de commerce de Lyon' };
    const domaines = ['guiltek.fr', 'qenvi.com', 'agence-a.fr', 'agence-b.fr', 'agence-c.fr'];
    for (const [i, d] of domaines.entries()) {
      await pool.query("INSERT INTO prestataires (domaine, siren, siren_source, statut, gravite, preuves, verifie_le) VALUES ($1, $2, 'mentions légales du site', 'procedure', 3, $3, NOW() - INTERVAL '7 days')", [d, `80000000${i}`, JSON.stringify([procedure])]);
    }
    let appelsBodacc = 0;
    const deps = (bodacc) => ({ pause: 0, maintenant: () => new Date('2026-11-30T05:12:00Z'), detect: async (l) => l.map((d) => ({ domain: d, http_status: 200, title: d })), parSiren: async (s) => ({ found: true, siren: s, etat: 'A' }), bodacc: async (s) => { appelsBodacc++; return bodacc(s); } });
    const r = await P.verifier(db, { domaines }, deps(async () => { throw new Error('BODACC a répondu 403'); }));
    assert.deepEqual(r.resultats.map((x) => [x.domaine, x.statut]), domaines.map((d) => [d, 'procedure']), 'rien remis à « sans problème »');
    assert.equal(appelsBodacc, 3, 'plus interrogé après 3 échecs de suite');
    const g = (await pool.query("SELECT statut, gravite, preuves, erreur FROM prestataires WHERE domaine = 'guiltek.fr'")).rows[0];
    assert.deepEqual([g.statut, g.gravite, g.preuves[0].nature], ['procedure', 3, procedure.nature]);
    assert.match(g.erreur, /^BODACC : BODACC a répondu 403$/);
    assert.match((await pool.query("SELECT erreur FROM prestataires WHERE domaine = 'agence-c.fr'")).rows[0].erreur, /BODACC : indisponible \(3 échecs de suite\)/);

    // État laissé par la panne du 30/11 (avant correction) : preuves effacées, « actif », erreur BODACC notée.
    await pool.query("UPDATE prestataires SET statut = 'actif', gravite = 0, preuves = '[]' WHERE domaine = 'qenvi.com'");
    // Rattrapage, BODACC revenu : statuts rétablis d'après le BODACC, erreurs effacées.
    const annonce = { familleavis: 'collective', familleavis_lib: 'Procédures collectives', dateparution: '2026-11-27', jugement: JSON.stringify({ famille: "Jugement d'ouverture", nature: "Jugement d'ouverture de liquidation judiciaire" }), tribunal: 'Tribunal de commerce de Lyon' };
    const rr = await P.rattraper(db, deps(async () => [annonce]));
    assert.deepEqual(rr, { verifies: 5, encore_en_erreur: 0 });
    const q = (await pool.query("SELECT statut, gravite, erreur FROM prestataires WHERE domaine = 'qenvi.com'")).rows[0];
    assert.deepEqual([q.statut, q.gravite, q.erreur], ['procedure', 3, null]);
    assert.deepEqual(await P.rattraper(db, deps(async () => [annonce])), { verifies: 0, encore_en_erreur: 0 }, 'plus rien à rattraper');

    // Annuaire des entreprises injoignable : la preuve SIRENE « cessée » est gardée.
    await pool.query("UPDATE prestataires SET statut = 'ferme', gravite = 2, preuves = $1 WHERE domaine = 'agence-a.fr'", [JSON.stringify([{ source: 'SIRENE', type: 'cessee', niveau: 2, nature: 'entreprise cessée dans le répertoire SIRENE' }])]);
    const rs = await P.verifier(db, { domaines: ['agence-a.fr'] }, { ...deps(async () => []), parSiren: async () => ({ found: false, error: 'timeout of 8000ms exceeded' }) });
    assert.deepEqual([rs.resultats[0].statut, rs.resultats[0].gravite], ['ferme', 2]);
  });
});
