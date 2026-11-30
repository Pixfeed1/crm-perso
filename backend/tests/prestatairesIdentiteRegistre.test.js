// Sites d'agences trouvés par le nom, règles du 30/11 : SIREN mieux lu (plan du site, adresses courantes, Chrome,
// données structurées), confirmation par le registre (adresse du siège ET dirigeant lus sur le site : portefeuille lu,
// jamais cité), rejet automatique des sites étrangers, décision manuelle (interface et connecteur), recontrôle.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hasDb, withSchema } = require('./helpers/db');
const { DATABASE_SCHEMA } = require('../scripts/autoInitDatabase');
const B = require('../services/prestatairesBodacc');

const S = '523467892';
const lecteur = (pages, extra = {}) => ({ page: async (u) => pages[u] || '', rendu: async () => '', ...extra });

test('SIREN lu via le plan du site, une adresse courante, Chrome, les données structurées', async () => {
  const plan = await B.verifierIdentite({ domaine: 'atelier-plan.fr', siren: S, nom: 'ATELIER PLAN' }, lecteur({
    'https://atelier-plan.fr/': '<html lang="fr"><p>Atelier Plan, agence web.</p></html>',
    'https://atelier-plan.fr/sitemap.xml': '<?xml version="1.0"?><sitemapindex><sitemap><loc>https://atelier-plan.fr/post-sitemap.xml</loc></sitemap><sitemap><loc>https://atelier-plan.fr/page-sitemap.xml</loc></sitemap></sitemapindex>',
    'https://atelier-plan.fr/page-sitemap.xml': '<urlset><url><loc>https://atelier-plan.fr/contact/</loc></url><url><loc>https://atelier-plan.fr/mentions-legales-et-cgu/</loc></url></urlset>',
    'https://atelier-plan.fr/mentions-legales-et-cgu/': '<p>Atelier Plan SARL, SIRET 523 467 892 00017.</p>',
  }));
  assert.deepEqual([plan.statut, plan.siren_page, plan.page_legale_trouvee_par], ['confirme', 'https://atelier-plan.fr/mentions-legales-et-cgu/', 'plan du site']);
  const courante = await B.verifierIdentite({ domaine: 'agence-legal.fr', siren: S, nom: 'AGENCE LEGAL' }, lecteur({
    'https://agence-legal.fr/': '<html lang="fr"><p>Bienvenue.</p></html>',
    'https://agence-legal.fr/legal': '<p>Éditeur : Agence Legal, RCS Lyon B 523467892.</p>',
  }));
  assert.deepEqual([courante.statut, courante.siren_page, courante.page_legale_trouvee_par], ['confirme', 'https://agence-legal.fr/legal', 'adresse courante']);
  const rendus = [];
  const js = await B.verifierIdentite({ domaine: 'agence-js.fr', siren: S, nom: 'AGENCE JS' }, lecteur({
    'https://agence-js.fr/': '<html lang="fr"><body><div id="root"></div><noscript>Activez JavaScript</noscript><a href="/mentions-legales">Mentions légales</a></body></html>',
    'https://agence-js.fr/mentions-legales': '<html><body><div id="root"></div></body></html>',
  }, { rendu: async (u) => { rendus.push(u); return '<main><h1>Mentions légales</h1><p>SIREN : 523 467 892</p></main>'; } }));
  assert.deepEqual([js.statut, js.rendu_chrome, rendus], ['confirme', true, ['https://agence-js.fr/mentions-legales']]);
  const ld = await B.verifierIdentite({ domaine: 'agence-ld.fr', siren: S, nom: 'AGENCE LD' }, lecteur({
    'https://agence-ld.fr/': `<html lang="fr"><head><script type="application/ld+json">{"@type":"Organization","name":"Agence LD","taxID":"${S}"}</script></head><body><p>Agence LD, studio.</p></body></html>`,
  }));
  assert.equal(ld.statut, 'confirme');
  // Page déjà lisible : Chrome n'est pas lancé.
  const sansChrome = [];
  await B.verifierIdentite({ domaine: 'blog.fr', siren: S, nom: 'BLOG' }, lecteur({ 'https://blog.fr/': `<html lang="fr"><p>${'Un long texte de blog en français, avec des articles et des conseils pour la maison. '.repeat(10)}</p></html>` }, { rendu: async (u) => { sansChrome.push(u); return ''; } }));
  assert.deepEqual(sansChrome, []);
});

test('registre : adresse du siège et dirigeant (ou entrepreneur) lus sur le site', async () => {
  const pages = {
    'https://ameliebrossard.fr/': '<html lang="fr"><p>Amélie Brossard, graphiste et webdesigner. Atelier : 8 bis, rue Saint-Martin 14000 Caen. Contact.</p></html>',
    'https://kitra-consulting.fr/': '<html lang="fr"><p>Kitra Consulting, conseil numérique.</p><a href="/mentions-legales">Mentions légales</a></html>',
    'https://kitra-consulting.fr/mentions-legales': '<p>Kitra Consulting SAS, 5 avenue de la Liberté, 94500 Champigny-sur-Marne. Directeur de la publication : Paul Martin.</p>',
  };
  const ei = { code_postal: '14000', voie_numero: '8', voie_libelle: 'SAINT MARTIN', raison_sociale: 'AMELIE BROSSARD', nature_juridique: '1000' };
  const r = await B.verifierIdentite({ domaine: 'ameliebrossard.fr', siren: S, nom: 'AMELIE BROSSARD', code_postal: '14000', registre: ei }, lecteur(pages));
  assert.deepEqual([r.statut, r.par, r.confiance, r.registre], ['confirme_registre', 'registre', 90, { adresse: '8 saint martin, 14000', dirigeant: 'amelie brossard' }]);
  assert.match(B.texteIdentite(r), /^adresse du siège et dirigeant lus sur le site/);
  const sas = { code_postal: '94500', voie_numero: '5', voie_libelle: 'DE LA LIBERTE', dirigeant_nom: 'MARTIN', dirigeant_prenom: 'Paul', raison_sociale: 'KITRA CONSULTING', nature_juridique: '5710' };
  assert.equal((await B.verifierIdentite({ domaine: 'kitra-consulting.fr', siren: S, nom: 'KITRA CONSULTING', registre: sas }, lecteur(pages))).statut, 'confirme_registre');
  // Même ville, autre rue : jamais confirmé (le dirigeant seul ne suffit pas).
  const autreRue = await B.verifierIdentite({ domaine: 'ameliebrossard.fr', siren: S, nom: 'AMELIE BROSSARD', registre: { ...ei, voie_numero: '3', voie_libelle: 'DES LILAS' } }, lecteur(pages));
  assert.deepEqual([autreRue.statut, autreRue.registre], ['a_verifier', { adresse: null, dirigeant: 'amelie brossard' }]);
  // Adresse sans le dirigeant : non plus.
  assert.equal((await B.verifierIdentite({ domaine: 'kitra-consulting.fr', siren: S, nom: 'KITRA CONSULTING', registre: { ...sas, dirigeant_prenom: 'Julie', dirigeant_nom: 'DURAND' } }, lecteur(pages))).statut, 'a_verifier');
  // Site anglais sans rien du registre : rejet automatique ; illisible : jamais rejeté.
  const en = await B.verifierIdentite({ domaine: 'kitra.com', siren: S, nom: 'KITRA', registre: sas }, lecteur({ 'https://kitra.com/': '<html lang="en"><p>Kitra is a fashion brand from London. Shop our new collection and find your style with our team.</p></html>' }));
  assert.deepEqual([en.statut, en.par], ['rejete', 'auto']);
  const enFr = await B.verifierIdentite({ domaine: 'kitra.fr', siren: S, nom: 'KITRA', registre: sas }, lecteur({ 'https://kitra.fr/': '<html lang="en"><p>Kitra is a fashion brand from London. Shop our new collection and find your style with our team.</p></html>' }));
  assert.equal(enFr.statut, 'a_verifier', 'un .fr n\'est jamais rejeté automatiquement');
  assert.equal((await B.verifierIdentite({ domaine: 'muet.com', siren: S, nom: 'MUET' }, lecteur({}))).statut, 'a_verifier');
  // Coquille JavaScript que Chrome n'a pas pu afficher : langue illisible, jamais rejeté.
  const coquille = await B.verifierIdentite({ domaine: 'appli.com', siren: S, nom: 'APPLI' }, lecteur({ 'https://appli.com/': `<html><body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript>${'<script>var a=1;</script>'.repeat(5)}</body></html>` }));
  assert.equal(coquille.statut, 'a_verifier');
});

async function createFromSchema(pool, name) {
  const cols = Object.entries(DATABASE_SCHEMA[name].columns).map(([c, d]) => `${c} ${d.replace(/REFERENCES [a-z_]+\(id\)( ON DELETE [A-Z ]+)?/g, '')}`).join(', ');
  await pool.query(`CREATE TABLE ${name} (${cols})`);
}

test('relevé : agence confirmée par le registre (portefeuille, jamais citée) ; décisions manuelles ; recontrôle', { skip: !hasDb() && 'TEST_DATABASE_URL absent' }, async () => {
  await withSchema('prest_registre', async ({ pool }) => {
    const db = { pool };
    for (const t of ['crawl_jobs', 'crawl_results']) await createFromSchema(pool, t);
    await pool.query('CREATE TABLE crawl_seen_domains (domain TEXT PRIMARY KEY, source VARCHAR(20), first_seen TIMESTAMP DEFAULT NOW())');
    await pool.query(`CREATE TABLE leads (id SERIAL PRIMARY KEY, name TEXT, company TEXT, website TEXT, email TEXT, relation_status TEXT DEFAULT 'nouveau', status TEXT, crawl_result_id INTEGER, platform TEXT, angles TEXT, score INTEGER, notes TEXT, source TEXT, type TEXT, phone TEXT, facebook_url TEXT, instagram_url TEXT, site_type TEXT, siren TEXT, sector TEXT, naf TEXT, effectif TEXT, city TEXT, postal_code TEXT, department TEXT, prestataire TEXT, created_at TIMESTAMP DEFAULT NOW(), updated_at TIMESTAMP)`);
    await pool.query('CREATE TABLE email_optout (email TEXT PRIMARY KEY, source TEXT, created_at TIMESTAMP DEFAULT NOW())');
    await B.assurerTables(pool);
    const P = require('../services/prestataireService');
    const C = require('../services/campagneConnecteur');
    const SIRENS = { kitra: '902112341', lumen: '812345676', homo: '444555668' };
    const REG = {
      [SIRENS.kitra]: { naf: '62.02A', raison_sociale: 'KITRA CONSULTING', ville: 'Champigny-sur-Marne', code_postal: '94500', voie_numero: '5', voie_libelle: 'DE LA LIBERTE', dirigeant_nom: 'MARTIN', dirigeant_prenom: 'Paul', nature_juridique: '5710' },
      [SIRENS.lumen]: { naf: '73.11Z', raison_sociale: 'LUMEN WEB', ville: 'Rouen', code_postal: '76000', voie_numero: '2', voie_libelle: 'DU PORT', dirigeant_nom: 'DURAND', dirigeant_prenom: 'Julie', nature_juridique: '5499' },
      [SIRENS.homo]: { naf: '74.10Z', raison_sociale: 'HOMONYME DESIGN', ville: 'Lille', code_postal: '59000', nature_juridique: '5499' },
    };
    const PAGES = {
      'https://kitra-consulting.fr/': '<html lang="fr"><nav><a href="/mentions-legales">Mentions légales</a><a href="/references">Nos références</a></nav><p>Kitra Consulting, conseil numérique.</p></html>',
      'https://kitra-consulting.fr/mentions-legales': '<p>Kitra Consulting SAS, 5 avenue de la Liberté, 94500 Champigny-sur-Marne. Directeur de la publication : Paul Martin.</p>',
      'https://kitra-consulting.fr/references': '<main><a href="https://boulangerie-rouen.fr/">Client</a></main>',
      'https://lumenweb.fr/': '<html lang="fr"><nav><a href="/realisations">Réalisations</a></nav><p>Lumen Web, agence de communication à Rouen.</p></html>',
      'https://lumenweb.fr/realisations': '<main><a href="https://fleuriste-rouen.fr/">Client</a></main>',
      'https://homonymedesign.fr/': '<html lang="fr"><p>Homonyme Design, décoration intérieure à Bordeaux.</p></html>',
    };
    const DETECT = {
      'kitra-consulting.fr': { http_status: '200', title: 'Kitra Consulting' }, 'lumenweb.fr': { http_status: '200', title: 'Lumen Web' }, 'homonymedesign.fr': { http_status: '200', title: 'Homonyme Design' },
      'boulangerie-rouen.fr': { http_status: '200', title: 'Boulangerie' }, 'fleuriste-rouen.fr': { http_status: '200', title: 'Fleuriste' },
    };
    const mails = [];
    const deps = {
      pause: 0, maintenant: () => new Date('2026-12-01T05:37:00Z'),
      get: async (url, params) => ({ results: params.offset === 0 && /2026-11-30/.test(params.where) ? Object.entries(SIRENS).map(([k, s]) => ({ id: `B-${k}`, dateparution: '2026-11-30', familleavis: 'collective', familleavis_lib: 'Procédures collectives', registre: [s], commercant: REG[s].raison_sociale, tribunal: 'Tribunal de commerce de Rouen', jugement: JSON.stringify({ nature: "Jugement d'ouverture de liquidation judiciaire" }) })) : [] }),
      parSiren: async (s) => (REG[s] ? { found: true, siren: s, ...REG[s] } : { found: false }),
      detect: async (l) => l.map((d) => ({ domain: d, analyse_le: new Date().toISOString(), ...(DETECT[d] || { http_status: '0' }) })),
      page: async (u) => PAGES[u] || '', rendu: async () => '', ip: async () => null, titulaire: async () => null,
      mail: async (sujet, texte) => { mails.push(texte); },
    };
    await B.relever(db, deps, { jours: 1 });
    const ag = Object.fromEntries((await pool.query('SELECT * FROM prestataires_bodacc')).rows.map((a) => [a.siren, a]));
    assert.deepEqual([ag[SIRENS.kitra].statut, ag[SIRENS.kitra].identite_statut, ag[SIRENS.kitra].nb_clients], ['clients_trouves', 'confirme_registre', 1]);
    assert.deepEqual([ag[SIRENS.lumen].statut, ag[SIRENS.homo].statut], ['a_verifier', 'a_verifier']);
    // Confirmé par le registre : portefeuille lu, statut d'après le BODACC, jamais cité dans un email.
    const k = await C.prestataires(db, { domaine: 'kitra-consulting.fr' });
    assert.deepEqual([k.statut, k.identite.statut, k.identite.registre, k.citable_dans_un_email, k.clients.map((c) => c.domaine)], ['procedure', 'confirme_registre', { adresse: '5 de la liberte, 94500', dirigeant: 'paul martin' }, false, ['boulangerie-rouen.fr']]);
    assert.equal(await P.signalPourSite(db, 'kitra-consulting.fr'), null);
    const ak = (await C.agencesBodacc(db, {})).agences.find((a) => a.siren === SIRENS.kitra);
    assert.deepEqual([ak.identite.statut, ak.identite.par, ak.sites_clients], ['confirme_registre', 'registre', 1]);
    assert.match(mails[0], /KITRA CONSULTING[\s\S]*Site : kitra-consulting\.fr \(adresse du siège et dirigeant lus sur le site, SIREN absent : jamais cité\) · 1 site\(s\) client\(s\)/);

    // Décision manuelle par le connecteur : simulation par défaut, motif exigé pour écrire.
    const sim = await C.trancherSiteAgence(db, { siren: SIRENS.lumen, decision: 'confirme' });
    assert.deepEqual([sim.simulation, sim.identite_avant.statut, sim.identite_apres.statut], [true, 'a_verifier', 'confirme_manuel']);
    assert.equal((await pool.query('SELECT identite_statut FROM prestataires_bodacc WHERE siren = $1', [SIRENS.lumen])).rows[0].identite_statut, 'a_verifier', 'rien écrit');
    await assert.rejects(C.trancherSiteAgence(db, { siren: SIRENS.lumen, decision: 'confirme', simulation: false }), /motif requis/);
    // trancher appelle decouvrirPortefeuille avec les dépendances par défaut : on passe par le service pour les fixer.
    const ok = await B.trancher(db, { siren: SIRENS.lumen, decision: 'confirme', motif: 'adresse du port et équipe visibles sur la page contact', auteur: 'Claude (connecteur)' }, deps);
    assert.deepEqual([ok.identite, ok.portefeuille.sites_clients, ok.portefeuille.retenus.map((c) => c.domaine)], ['confirme_manuel', 1, ['fleuriste-rouen.fr']]);
    const l = await C.prestataires(db, { domaine: 'lumenweb.fr' });
    assert.deepEqual([l.identite.statut, l.identite.par, l.identite.auteur, l.citable_dans_un_email, l.siren_source], ['confirme_manuel', 'manuel', 'Claude (connecteur)', false, 'décision manuelle']);
    assert.equal((await pool.query('SELECT statut FROM prestataires_bodacc WHERE siren = $1', [SIRENS.lumen])).rows[0].statut, 'clients_trouves');
    // Rejet manuel ; refus quand le SIREN est déjà lu sur le site.
    const rej = await C.trancherSiteAgence(db, { siren: SIRENS.homo, decision: 'rejete', motif: 'décoration intérieure à Bordeaux, pas une agence de Lille', simulation: false });
    assert.equal(rej.identite, 'rejete');
    const h = await P.detail(db, 'homonymedesign.fr');
    assert.deepEqual([h.statut, h.identite.statut, h.motif], ['homonyme', 'rejete', 'décoration intérieure à Bordeaux, pas une agence de Lille']);
    await pool.query("INSERT INTO prestataires (domaine, siren, siren_source, statut, gravite) VALUES ('certaine.fr', '753124684', 'mentions légales du site', 'procedure', 3)");
    await pool.query("INSERT INTO prestataires_bodacc (siren, nom, domaine, statut) VALUES ('753124684', 'CERTAINE', 'certaine.fr', 'site_trouve')");
    await assert.rejects(C.trancherSiteAgence(db, { siren: '753124684', decision: 'rejete', motif: 'x', simulation: false }), /identité déjà certaine/);

    // Recontrôle : un ancien site « à vérifier » (règles du 27/11) passe aux nouvelles règles ; jamais une décision manuelle.
    await pool.query("INSERT INTO prestataires (domaine, nom, siren, siren_source, statut, gravite, identite_statut, identite_confiance, identite) VALUES ('ancien.fr', 'ANCIEN', '111222333', 'BODACC, site trouvé par le nom', 'a_verifier', 0, 'a_verifier', 45, '{}')");
    await pool.query("UPDATE prestataires SET identite_version = 0 WHERE domaine IN ('lumenweb.fr', 'homonymedesign.fr')");
    PAGES['https://ancien.fr/'] = PAGES['https://kitra-consulting.fr/mentions-legales'];
    const r = await B.controlerIdentites(db, { ...deps, parSiren: async () => ({ found: true, ...REG[SIRENS.kitra] }) });
    assert.deepEqual(r.controles.map((c) => [c.domaine, c.statut]), [['ancien.fr', 'confirme_registre']], 'décisions manuelles jamais recontrôlées');
    // Un .fr rejeté automatiquement avant cette règle est recontrôlé une fois.
    await pool.query("INSERT INTO prestataires (domaine, nom, siren, siren_source, statut, gravite, identite_statut, identite_version, identite) VALUES ('rejete-avant.fr', 'REJETE', '222333444', 'BODACC, site trouvé par le nom', 'homonyme', 0, 'rejete', 2, '{\"par\": \"auto\"}')");
    PAGES['https://rejete-avant.fr/'] = '<html lang="en"><p>We build things. Contact us for a quote about our services and products for your business today.</p></html>';
    const r2 = await B.controlerIdentites(db, deps);
    assert.deepEqual(r2.controles.map((c) => [c.domaine, c.statut]), [['rejete-avant.fr', 'a_verifier']]);
    assert.equal((await B.controlerIdentites(db, deps)).controles.length, 0);
  });
});
