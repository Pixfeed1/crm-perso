// Vérification des prestataires quand le BODACC refuse (403 du lundi 30/11) : refus passagers réessayés, preuves déjà
// établies gardées (jamais remises à « sans problème »), BODACC plus interrogé après 3 échecs de suite, rattrapage.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hasDb, withSchema } = require('./helpers/db');
const P = require('../services/prestataireService');

test('BODACC : 429 et 5xx réessayés ; 403 → plus aucun appel pendant 6 h', async () => {
  const reponses = [{ status: 429 }, { status: 503 }, { status: 200, data: { results: [] } }];
  const appels = [];
  const r = await P.getBodacc('https://bodacc', { limit: 1 }, { attentes: [0, 0, 0], http: async (u, o) => { appels.push(o.params); return reponses.shift(); } });
  assert.deepEqual([r.status, appels.length], [200, 3]);
  const r3 = await P.getBodacc('https://bodacc', {}, { attentes: [0], http: async () => ({ status: 400 }) });
  assert.equal(r3.status, 400, 'une vraie erreur n\'est pas réessayée');
  let n403 = 0;
  const r2 = await P.getBodacc('https://bodacc', {}, { attentes: [0, 0], http: async () => { n403++; return { status: 403, data: { error: 'You have exceeded the requests limit' } }; } });
  assert.deepEqual([r2.status, n403], [403, 1], 'pas de nouvel essai sur un 403');
  assert.match(P.pauseBodacc().raison, /refus 403 : You have exceeded the requests limit/);
  await assert.rejects(P.getBodacc('https://bodacc', {}, { http: async () => { n403++; return { status: 200 }; } }), /en pause jusqu'à/);
  assert.equal(n403, 1, 'aucun appel pendant la pause');
  await assert.rejects(P.annoncesBodacc('123456789'), /en pause/);
  P._leverPauseBodacc();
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
    // Le suivi (seul à interroger le BODACC, par lots) fait entrer les SIREN ; le rattrapage les revérifie ensuite.
    assert.deepEqual(await P.rattraper(db, deps(async () => [annonce])), { verifies: 0, encore_en_erreur: 0 }, 'SIREN pas encore suivis : rien');
    const sv = await P.suivreBodacc(db, deps(async () => [annonce]), { pause: 0 });
    assert.equal(sv.suivis, 5);
    const rr = await P.rattraper(db, deps(async () => { throw new Error('le rattrapage n\'appelle pas le BODACC'); }));
    assert.deepEqual(rr, { verifies: 5, encore_en_erreur: 0 });
    const q = (await pool.query("SELECT statut, gravite, erreur FROM prestataires WHERE domaine = 'qenvi.com'")).rows[0];
    assert.deepEqual([q.statut, q.gravite, q.erreur], ['procedure', 3, null]);
    assert.deepEqual(await P.rattraper(db, deps(async () => [annonce])), { verifies: 0, encore_en_erreur: 0 }, 'plus rien à rattraper');

    // Annuaire des entreprises injoignable : la preuve SIRENE « cessée » est gardée.
    await pool.query("UPDATE prestataires SET statut = 'ferme', gravite = 2, preuves = $1 WHERE domaine = 'agence-a.fr'", [JSON.stringify([{ source: 'SIRENE', type: 'cessee', niveau: 2, nature: 'entreprise cessée dans le répertoire SIRENE' }])]);
    const rs = await P.verifier(db, { domaines: ['agence-a.fr'] }, { ...deps(async () => []), parSiren: async () => ({ found: false, error: 'timeout of 8000ms exceeded' }) });
    const pa = (await pool.query("SELECT preuves FROM prestataires WHERE domaine = 'agence-a.fr'")).rows[0].preuves;
    assert.ok(pa.some((e) => e.source === 'SIRENE' && e.type === 'cessee'), 'preuve SIRENE gardée');
    assert.equal(rs.resultats[0].statut, 'procedure', 'annonce lue dans le CRM (SIREN suivi depuis le rattrapage)');
  });
});

test('annonces gardées dans le CRM : vérification sans appel au BODACC, relevé quotidien, suivi par lots', { skip: !hasDb() && 'TEST_DATABASE_URL absent' }, async () => {
  await withSchema('prest_local', async ({ pool }) => {
    const db = { pool };
    await P.assurerTables(pool);
    const L = require('../services/bodaccLocal');
    const sirens = ['800000101', '800000102', '800000103', '800000104'];
    for (const [i, s] of sirens.entries()) await pool.query("INSERT INTO prestataires (domaine, siren, siren_source, statut, gravite) VALUES ($1, $2, 'mentions légales du site', 'actif', 0)", [`agence-${i}.fr`, s]);
    const ann = (id, siren, date, famille = 'collective') => ({ id, registre: [siren.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3'), siren], dateparution: date, familleavis: famille, familleavis_lib: famille === 'collective' ? 'Procédures collectives' : 'Radiations', tribunal: 'Tribunal de commerce de Lyon', jugement: JSON.stringify({ famille: "Jugement d'ouverture", nature: "Jugement d'ouverture de redressement judiciaire", date: date, complementJugement: 'long texte non gardé' }) });
    const appels = [];
    const fetch = async (s) => { appels.push(s); return s === '800000101' ? [ann('H1', s, '2025-06-02'), { id: 'D1', registre: [s], dateparution: '2025-07-01', familleavis: 'dpc' }] : []; };
    // Suivi par lots : 3 SIREN interrogés, une seule fois chacun.
    let r = await L.suivre(db, { fetch, limite: 3, pause: 0, maintenant: () => new Date('2026-11-30T10:00:00Z') });
    assert.deepEqual([r.a_suivre, r.suivis, appels.length], [3, 3, 3]);
    r = await L.suivre(db, { fetch, limite: 10, pause: 0, maintenant: () => new Date('2026-11-30T10:00:00Z') });
    assert.deepEqual([r.a_suivre, appels.length], [1, 4], 'seul le 4e reste');
    assert.deepEqual((await pool.query("SELECT annonce FROM bodacc_annonces WHERE siren = '800000101'")).rows.map((x) => [x.annonce.id, JSON.parse(x.annonce.jugement).complementJugement]), [['H1', undefined]], 'dépôt des comptes non gardé ; jugement réduit');
    // Relevés des 30/11 et 01/12 : annonces des SIREN suivis gardées, les autres ignorées.
    await L.releve(db, '2026-11-30', [ann('R1', '800000102', '2026-11-30', 'radiation'), ann('X1', '999999999', '2026-11-30')]);
    await L.releve(db, '2026-12-01', []);
    assert.deepEqual((await pool.query('SELECT siren FROM bodacc_annonces ORDER BY siren')).rows.map((x) => x.siren), ['800000101', '800000102']);
    // Vérification du 02/12 : tous les jours depuis l'interrogation sont relevés → aucun appel au BODACC.
    const verif = (fetchV) => P.verifier(db, { domaines: ['agence-0.fr', 'agence-1.fr'] }, { pause: 0, maintenant: () => new Date('2026-12-02T06:07:00Z'), detect: async (l) => l.map((d) => ({ domain: d, http_status: 200, title: d })), parSiren: async (s) => ({ found: true, siren: s, etat: 'A' }), bodacc: fetchV });
    let appelsV = 0;
    const v = await verif(async () => { appelsV++; throw new Error('ne doit pas être appelé'); });
    assert.equal(appelsV, 0, 'annonces lues dans le CRM');
    assert.deepEqual(v.resultats.map((x) => [x.domaine, x.statut]).sort(), [['agence-0.fr', 'procedure'], ['agence-1.fr', 'ferme']]);
    // Un jour non relevé (CRM arrêté) : le SIREN est réinterrogé une fois.
    const v2 = await P.verifier(db, { domaines: ['agence-0.fr'] }, { pause: 0, maintenant: () => new Date('2026-12-05T06:07:00Z'), detect: async (l) => l.map((d) => ({ domain: d, http_status: 200 })), parSiren: async (s) => ({ found: true, siren: s, etat: 'A' }), bodacc: async (s) => { appelsV++; return [ann('H1', s, '2025-06-02')]; } });
    assert.deepEqual([appelsV, v2.resultats[0].statut], [1, 'procedure']);
    assert.deepEqual(await L.etat(db), { sirens_suivis: 4, annonces_gardees: 2, jours_releves: 2, dernier_jour_releve: (await pool.query("SELECT '2026-12-01'::date AS d")).rows[0].d });
  });
});
