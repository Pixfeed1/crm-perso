// Agences web au BODACC : non-régression sur les annonces du 27/11/2026.
// Défaut 1 : un site trouvé par le nom n'est confirmé que si le SIREN de l'annonce est lu sur le site (accueil, mentions
// légales, CGV) ; sinon « a_verifier » (confiance 0-70) ou rejet (autre SIREN lu), et jamais de portefeuille.
// Défaut 2 : un client n'est retenu que cité dans une vraie page de références, ou s'il crédite l'agence en retour ;
// grands domaines, affiliation et propres sites de l'agence (même nom, même SIREN, même IP, même titulaire) exclus.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hasDb, withSchema } = require('./helpers/db');
const { DATABASE_SCHEMA } = require('../scripts/autoInitDatabase');
const B = require('../services/prestatairesBodacc');

// SIREN des annonces (DOUBLE YOU et OZMOZ : ceux du BODACC ; les autres : clé de Luhn valide).
const S = { doubleyou: '388928400', ozmoz: '984519991', chloe: '812345676', chloeSite: '902112341', qenvi: '523467892', dsj: '753124684' };
const FAUX_CLIENTS = ['support.mozilla.org', 'help.opera.com', 'amazon.fr', 'amzn.to', 'scrumalliance.org', 'orias.fr', 'distrokid.com', 'chloedoucet.bandcamp.com', 'bandcamp.com',
  'qenvirobotics.com', 'itma.tech', 'wizio.fr', 'doubleyounews.com'];

const PAGES = {
  // Agence espagnole homonyme : espagnol, CIF espagnol, aucun SIREN.
  'https://doubleyou.com/': '<html lang="es"><body><header><a href="/aviso-legal">Aviso legal</a></header><h1>Double You</h1><p>Agencia creativa independiente en Barcelona. Creamos marcas y campañas para nuestros clientes.</p><a href="https://doubleyounews.com/">Double You News</a><a href="/proyectos">Proyectos</a></body></html>',
  'https://doubleyou.com/aviso-legal': '<p>Double You S.L., CIF B-12345678, calle Mallorca 1, 08008 Barcelona, España.</p>',
  // Blog bricolage et jardinage, sans mentions légales.
  'https://ozmoz.fr/': '<html lang="fr"><body><h1>Ozmoz</h1><p>Le blog du bricolage et du jardinage : nos conseils pour la maison, le potager et les travaux de la saison. Vous trouverez des tutoriels pour tous les niveaux, avec des fiches pratiques sur la tonte, la taille des haies et la peinture.</p><a href="https://www.amazon.fr/dp/B000?tag=ozmoz-21">Notre perceuse préférée</a></body></html>',
  // Site d'une musicienne, avec son propre numéro (micro-entreprise) dans les mentions légales.
  'https://chloedoucet.com/': '<html lang="fr"><body><h1>Chloé Doucet</h1><p>Chanteuse et pianiste : concerts, albums et dates de tournée. Écoutez mon dernier disque sur Bandcamp.</p><a href="https://chloedoucet.bandcamp.com/">Bandcamp</a><a href="https://distrokid.com/hyperfollow/chloe">DistroKid</a><footer><a href="/mentions-legales">Mentions légales</a></footer></body></html>',
  'https://chloedoucet.com/mentions-legales': `<p>Éditrice : Chloé Doucet, artiste interprète, 44000 Nantes. SIRET ${S.chloeSite.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3')} 00018. Hébergeur : OVH SAS, RCS Lille Métropole 424 761 419.</p>`,
  // Qenvi : vraie société (SIREN dans ses mentions légales), aucun client réel ; liens vers ses propres sites et outils.
  'https://qenvi.com/': `<html lang="fr"><body><header><nav><a href="/">Accueil</a><a href="/nos-projets">Nos projets</a><a href="/espace-client">Espace client</a><a href="/mentions-legales">Mentions légales</a></nav></header>
    <main><p>Qenvi conçoit des logiciels pour l'industrie. Votre navigateur est obsolète : <a href="https://support.mozilla.org/fr/kb/mettre-jour-firefox">mettre à jour Firefox</a> ou <a href="https://help.opera.com/en/latest/">Opera</a>.</p>
    <p>Nos lectures : <a href="https://www.amazon.fr/dp/2100?tag=qenvi-21">le livre</a>, <a href="https://amzn.to/3xYz">ce kit</a>. Certifiés <a href="https://www.scrumalliance.org/">Scrum Alliance</a>, courtier <a href="https://www.orias.fr/">ORIAS</a>.</p>
    <p>Découvrez <a href="https://qenvirobotics.com/">Qenvi Robotics</a> et <a href="https://itma.tech/">ITMA</a>.</p></main>
    <footer>© 2026 Qenvi</footer></body></html>`,
  'https://qenvi.com/nos-projets': '<header><a href="https://www.linkedin.com/company/qenvi">LinkedIn</a></header><main><h1>Nos projets</h1><a href="https://qenvirobotics.com/">Qenvi Robotics</a><a href="https://itma.tech/">ITMA</a><a href="https://www.amazon.fr/s?k=robot&tag=qenvi-21">Boutique</a><a href="https://distrokid.com/">Distrokid</a></main>',
  'https://qenvi.com/mentions-legales': `<p>QENVI SAS au capital de 10 000 €, 12 rue de la République, 69002 Lyon. RCS Lyon ${S.qenvi.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3')}. Hébergement : OVH, 2 rue Kellermann, 59100 Roubaix, RCS Lille 424 761 419.</p>`,
  // DSJ Conseil : un vrai client en références, un autre qui crédite l'agence (nom en pied de page), son produit wizio.fr.
  'https://dsjconseil.fr/': '<html lang="fr"><body><nav><a href="/references">Nos références</a><a href="/blog">Blog</a></nav><main><p>Agence de communication à Rouen.</p><a href="https://boulangerie-dupont.fr/">La boulangerie Dupont</a> <a href="https://partenaire-x.fr/">Notre partenaire</a></main><footer><a href="https://wizio.fr/">Wizio, notre logiciel</a></footer></body></html>',
  'https://dsjconseil.fr/references': '<main><h1>Nos références</h1><a href="https://www.client-reel.fr/">Client réel</a><a href="https://atelier-credit.fr/">Atelier</a><a href="https://wizio.fr/">Wizio</a><a href="https://dsjconseil.bandcamp.com/">notre playlist</a></main>',
  'https://boulangerie-dupont.fr/': `<html><body><p>Pains et viennoiseries depuis 1962.</p>${'<p>Horaires et adresse.</p>'.repeat(30)}<footer>© 2026 Boulangerie Dupont · Site réalisé par DSJ Conseil · Mentions légales</footer></body></html>`,
  'https://partenaire-x.fr/': '<html><body><p>Partenaire</p><footer>© 2026</footer></body></html>',
};
const DETECT = {
  'doubleyou.com': { http_status: '200', title: 'Double You · Agencia creativa', siren_site: '' },
  'ozmoz.fr': { http_status: '200', title: 'Ozmoz : bricolage et jardinage', siren_site: '' },
  'chloedoucet.com': { http_status: '200', title: 'Chloé Doucet, chanteuse', siren_site: '' },
  'qenvi.com': { http_status: '200', title: 'QENVI, logiciels industriels', siren_site: '' },
  'dsjconseil.fr': { http_status: '200', title: 'DSJ Conseil, agence de communication', siren_site: S.dsj },
  'itma.tech': { http_status: '200', title: 'ITMA', siren_site: '' },
  'qenvirobotics.com': { http_status: '200', title: 'Qenvi Robotics', siren_site: S.qenvi },
  'wizio.fr': { http_status: '200', title: 'Wizio', siren_site: S.dsj },
  'client-reel.fr': { http_status: '200', title: 'Client réel', email: 'contact@client-reel.fr' },
  'atelier-credit.fr': { http_status: '200', title: 'Atelier', prestataire: 'dsjconseil.fr' },
  'boulangerie-dupont.fr': { http_status: '200', title: 'Boulangerie Dupont' },
  'partenaire-x.fr': { http_status: '200', title: 'Partenaire' },
};
const IP = { 'qenvi.com': '51.91.12.34', 'itma.tech': '51.91.12.34', 'dsjconseil.fr': '104.21.3.4', 'client-reel.fr': '104.21.3.4' };   // dsjconseil et client-reel : derrière Cloudflare
const deps = (extra = {}) => ({
  pause: 0,
  page: async (u) => PAGES[u] || '',
  detect: async (l) => l.map((d) => ({ domain: d, analyse_le: new Date().toISOString(), ...(DETECT[d] || { http_status: '0' }) })),
  ip: async (d) => IP[d] || null,
  titulaire: async () => null,
  parSiren: async () => ({ found: false }),
  rendu: async () => '',
  ...extra,
});
const ANNONCES = [
  ['A1', S.doubleyou, 'DOUBLE YOU', '73.11Z', 'Saint-Cloud', '92210', 'Nanterre'],
  ['A2', S.ozmoz, 'OZMOZ', '62.01Z', 'Lille', '59000', 'Lille Métropole'],
  ['A3', S.chloe, 'CHLOE DOUCET', '74.10Z', 'Caen', '14000', 'Caen'],
  ['A4', S.qenvi, 'QENVI', '62.01Z', 'Lyon', '69002', 'Lyon'],
  ['A5', S.dsj, 'DSJ CONSEIL', '70.21Z', 'Rouen', '76000', 'Rouen'],
];
const NAF = Object.fromEntries(ANNONCES.map(([, siren, nom, naf, ville, cp]) => [siren, { naf, raison_sociale: nom, ville, code_postal: cp, naf_label: B.NAF_WEB[naf] }]));
const jugement = JSON.stringify({ famille: "Jugement d'ouverture", nature: "Jugement d'ouverture de liquidation judiciaire", date: '2026-11-25' });
const annonce = ([id, siren, nom, , , , greffe]) => ({ id, dateparution: '2026-11-27', familleavis: 'collective', familleavis_lib: 'Procédures collectives', tribunal: `Tribunal de commerce de ${greffe}`, registre: [siren], commercant: nom, jugement, url_complete: `https://www.bodacc.fr/annonce/${id}` });

async function createFromSchema(pool, name) {
  const cols = Object.entries(DATABASE_SCHEMA[name].columns).map(([c, d]) => `${c} ${d.replace(/REFERENCES [a-z_]+\(id\)( ON DELETE [A-Z ]+)?/g, '')}`).join(', ');
  await pool.query(`CREATE TABLE ${name} (${cols})`);
}
async function base(pool) {
  for (const t of ['crawl_jobs', 'crawl_results']) await createFromSchema(pool, t);
  await pool.query('CREATE TABLE crawl_seen_domains (domain TEXT PRIMARY KEY, source VARCHAR(20), first_seen TIMESTAMP DEFAULT NOW())');
  await pool.query(`CREATE TABLE leads (id SERIAL PRIMARY KEY, name TEXT, company TEXT, website TEXT, email TEXT, relation_status TEXT DEFAULT 'nouveau', status TEXT, crawl_result_id INTEGER, platform TEXT, angles TEXT, score INTEGER, notes TEXT, source TEXT, type TEXT, phone TEXT, facebook_url TEXT, instagram_url TEXT, site_type TEXT, siren TEXT, sector TEXT, naf TEXT, effectif TEXT, city TEXT, postal_code TEXT, department TEXT, prestataire TEXT, created_at TIMESTAMP DEFAULT NOW(), updated_at TIMESTAMP)`);
  await pool.query('CREATE TABLE email_optout (email TEXT PRIMARY KEY, source TEXT, created_at TIMESTAMP DEFAULT NOW())');
  await B.assurerTables(pool);
}
const clientsDe = async (pool, d) => (await pool.query("SELECT domain, prestataire_source, prestataire_preuve, prestataire_preuve_url FROM crawl_results WHERE LOWER(REGEXP_REPLACE(prestataire, '^www\\.', '')) = $1 ORDER BY domain", [d])).rows;
const tousLesClients = async (pool) => (await pool.query('SELECT domain FROM crawl_results WHERE prestataire IS NOT NULL')).rows.map((r) => r.domain);

test('SIREN lu sur un site : attendu, autre SIREN (hébergeur écarté), SIRET, TVA', () => {
  assert.deepEqual(B.sirensLus('RCS Lyon 523 467 892', S.qenvi), { trouve: true, autres: [] });
  assert.deepEqual(B.sirensLus('SIRET 52346789200017', S.qenvi), { trouve: true, autres: [] });
  assert.deepEqual(B.sirensLus('TVA intracommunautaire FR32523467892', S.qenvi), { trouve: true, autres: [] });
  assert.deepEqual(B.sirensLus('Éditrice : Chloé Doucet. SIRET 902 112 341 00018.', S.chloe), { trouve: false, autres: [S.chloeSite] });
  assert.deepEqual(B.sirensLus('Hébergeur : OVH SAS, RCS Lille 424 761 419', S.chloe), { trouve: false, autres: [] }, 'numéro de l\'hébergeur');
  assert.deepEqual(B.sirensLus('Tél. 03 20 12 34 56 · commande n° 123456789', S.ozmoz), { trouve: false, autres: [] }, 'sans contexte SIREN : ignoré');
});

test('identité du site : jamais confirmée par le nom seul ; confiance d\'après ville, TLD, langue', async () => {
  const x = deps();
  const dy = await B.verifierIdentite({ domaine: 'doubleyou.com', siren: S.doubleyou, nom: 'DOUBLE YOU', code_postal: '92210', ville: 'Saint-Cloud' }, x);
  assert.deepEqual([dy.statut, dy.par, dy.confiance, dy.indices], ['rejete', 'auto', 0, ['raison sociale exacte', 'page de mentions légales ou CGV']], 'site espagnol : rejet automatique');
  assert.match(B.texteIdentite(dy), /^rejet automatique : domaine non \.fr, site ni en français ni avec une adresse en France/);
  const oz = await B.verifierIdentite({ domaine: 'ozmoz.fr', siren: S.ozmoz, nom: 'OZMOZ', code_postal: '59000', ville: 'Lille' }, x);
  assert.deepEqual([oz.statut, oz.confiance, oz.indices], ['a_verifier', 45, ['domaine .fr', 'site en français', 'raison sociale exacte']]);
  assert.match(B.texteIdentite(oz), /^SIREN absent du site, confiance 45\/100 : domaine \.fr, site en français, raison sociale exacte$/);
  const cd = await B.verifierIdentite({ domaine: 'chloedoucet.com', siren: S.chloe, nom: 'CHLOE DOUCET', code_postal: '14000', ville: 'Caen' }, x);
  assert.deepEqual([cd.statut, cd.confiance, cd.autres_siren], ['rejete', 0, [S.chloeSite]]);
  const qv = await B.verifierIdentite({ domaine: 'qenvi.com', siren: S.qenvi, nom: 'QENVI', code_postal: '69002', ville: 'Lyon' }, x);
  assert.deepEqual([qv.statut, qv.confiance, qv.siren_page], ['confirme', 100, 'https://qenvi.com/mentions-legales']);
  // Ville, .fr, français, nom exact, mentions légales : 90 points, plafonnés à 70 ; toujours « a_verifier ».
  const plein = await B.verifierIdentite({ domaine: 'atelier.fr', siren: S.qenvi, nom: 'ATELIER', ville: 'Rouen' }, { page: async (u) => (u === 'https://atelier.fr/' ? `<html lang="fr"><p>Atelier, agence à Rouen.</p><a href="/mentions-legales">Mentions légales</a></html>` : u === 'https://atelier.fr/mentions-legales' ? '<p>Atelier, Rouen.</p>' : '') });
  assert.deepEqual([plein.statut, plein.confiance], ['a_verifier', 70]);
});

test('clients : page de références ou crédit en retour ; grands domaines et sites de l\'agence exclus', async () => {
  const x = deps();
  const q = await B.clientsCites('qenvi.com', { page: x.page });
  assert.deepEqual(q.pages, ['https://qenvi.com/', 'https://qenvi.com/nos-projets'], 'ni l\'espace client ni les mentions');
  assert.ok(!q.clients.some((c) => ['support.mozilla.org', 'help.opera.com', 'amazon.fr', 'amzn.to', 'scrumalliance.org', 'orias.fr', 'distrokid.com', 'linkedin.com'].includes(c.domaine)), 'grands domaines, affiliation, en-tête');
  const tq = await B.trierClients({ domaine: 'qenvi.com', siren: S.qenvi, nom: 'QENVI' }, q.clients, x);
  assert.deepEqual(tq.retenus, []);
  assert.deepEqual(tq.ecartes.map((e) => [e.domaine, e.raison]).sort(), [['itma.tech', 'site de l\'agence : même adresse IP (51.91.12.34)'], ['qenvirobotics.com', 'même nom que l\'agence (qenvi)']]);
  const dy = await B.trierClients({ domaine: 'doubleyou.com', nom: 'DOUBLE YOU' }, [{ domaine: 'doubleyounews.com', source: 'https://doubleyou.com/', via: 'page_references' }], x);
  assert.deepEqual([dy.retenus.length, dy.ecartes[0].raison], [0, 'même nom que l\'agence (doubleyou)']);
  const d = await B.clientsCites('dsjconseil.fr', { page: x.page });
  const td = await B.trierClients({ domaine: 'dsjconseil.fr', siren: S.dsj, nom: 'DSJ CONSEIL' }, d.clients, x);
  assert.deepEqual(td.retenus.map((c) => [c.domaine, c.trouve_par, c.preuve]).sort(), [
    ['atelier-credit.fr', 'credit_en_retour', 'lien de crédit vers dsjconseil.fr en pied de page'],
    ['boulangerie-dupont.fr', 'credit_en_retour', 'Site réalisé par DSJ Conseil · Mentions légales'],
    ['client-reel.fr', 'page_references', null],
  ]);
  assert.deepEqual(td.ecartes.map((e) => [e.domaine, e.raison]).sort(), [['partenaire-x.fr', 'cité hors page de références, sans crédit en retour'], ['wizio.fr', `site de l'agence : même SIREN (${S.dsj})`]]);
  // Même titulaire du nom de domaine (quand il est public) : site de l'agence.
  const tt = await B.trierClients({ domaine: 'dsjconseil.fr', siren: S.dsj, nom: 'DSJ CONSEIL' }, [{ domaine: 'client-reel.fr', source: 'https://dsjconseil.fr/references', via: 'page_references' }], deps({ titulaire: async () => 'dsj conseil' }));
  assert.deepEqual([tt.retenus.length, tt.ecartes[0].raison], [0, 'site de l\'agence : même titulaire du nom de domaine']);
});

test('relevé du 27/11 : homonymes non confirmés, qenvi.com confirmé sans client, aucun faux client', { skip: !hasDb() && 'TEST_DATABASE_URL absent' }, async () => {
  await withSchema('prest_2711', async ({ pool }) => {
    const db = { pool };
    await base(pool);
    const P = require('../services/prestataireService');
    const C = require('../services/campagneConnecteur');
    const pagesLues = [];
    const mails = [];
    const x = deps({
      maintenant: () => new Date('2026-11-28T05:37:00Z'),
      get: async (url, params) => ({ results: params.offset === 0 && /2026-11-27/.test(params.where) ? ANNONCES.map(annonce) : [] }),
      parSiren: async (s) => (NAF[s] ? { found: true, siren: s, ...NAF[s] } : { found: false }),
      page: async (u) => { pagesLues.push(u); return PAGES[u] || ''; },
      mail: async (sujet, texte) => { mails.push({ sujet, texte }); },
    });
    const r = await B.relever(db, x, { jours: 1 });
    assert.deepEqual(r.jours, [{ jour: '2026-11-27', annonces: 5, web: 5 }]);
    const ag = Object.fromEntries((await pool.query('SELECT * FROM prestataires_bodacc')).rows.map((a) => [a.nom, a]));
    assert.deepEqual(Object.entries(ag).map(([n, a]) => [n, a.domaine, a.statut, a.identite_statut, a.identite_confiance, a.nb_clients]).sort(), [
      ['CHLOE DOUCET', 'chloedoucet.com', 'homonyme', 'rejete', 0, 0],
      ['DOUBLE YOU', 'doubleyou.com', 'homonyme', 'rejete', 0, 0],
      ['DSJ CONSEIL', 'dsjconseil.fr', 'clients_trouves', 'confirme', 100, 3],
      ['OZMOZ', 'ozmoz.fr', 'a_verifier', 'a_verifier', 45, 0],
      ['QENVI', 'qenvi.com', 'site_trouve', 'confirme', 100, 0],
    ]);
    // Aucune page de références lue pour un site non confirmé.
    assert.ok(!pagesLues.includes('https://doubleyou.com/proyectos'));
    for (const d of ['doubleyou.com', 'ozmoz.fr', 'chloedoucet.com']) {
      const p = await P.detail(db, d);
      assert.notEqual(p.identite.statut, 'confirme', d);
      assert.deepEqual([p.gravite, p.clients.length, p.portefeuille_le], [0, 0, null], d);
      assert.equal(await P.signalPourSite(db, d), null, `${d} jamais cité`);
    }
    // Aucun des faux clients du 27/11.
    const tous = await tousLesClients(pool);
    for (const f of FAUX_CLIENTS) assert.ok(!tous.includes(f), `${f} n'est pas un client`);
    assert.deepEqual(tous.sort(), ['atelier-credit.fr', 'boulangerie-dupont.fr', 'client-reel.fr']);
    assert.deepEqual((await clientsDe(pool, 'dsjconseil.fr')).map((c) => [c.domain, c.prestataire_source, c.prestataire_preuve]), [
      ['atelier-credit.fr', 'crédit en retour', 'lien de crédit vers dsjconseil.fr en pied de page'],
      ['boulangerie-dupont.fr', 'crédit en retour', 'Site réalisé par DSJ Conseil · Mentions légales'],
      ['client-reel.fr', 'références du prestataire', null],
    ]);

    // Sortie des deux outils du connecteur : identité et confiance, comment chaque client a été trouvé.
    const a = (await C.agencesBodacc(db, {})).agences;
    const parNom = Object.fromEntries(a.map((y) => [y.nom, y]));
    assert.deepEqual(parNom.OZMOZ.identite, { statut: 'a_verifier', confiance: 45, par: undefined, motif: undefined, registre: undefined, siren_lu: undefined, page: undefined, autres_siren: undefined, indices: ['domaine .fr', 'site en français', 'raison sociale exacte'] });
    assert.equal(parNom['CHLOE DOUCET'].identite.statut, 'rejete');
    assert.deepEqual(parNom['CHLOE DOUCET'].identite.autres_siren, [S.chloeSite]);
    assert.deepEqual([parNom.QENVI.identite.statut, parNom.QENVI.identite.siren_lu, parNom.QENVI.identite.page, parNom.QENVI.sites_clients], ['confirme', S.qenvi, 'https://qenvi.com/mentions-legales', 0]);
    assert.match(parNom['DOUBLE YOU'].suite, /rejeté/);
    assert.match(parNom.OZMOZ.suite, /trancher_site_agence/);
    const liste = (await C.prestataires(db, {})).prestataires;
    assert.deepEqual(liste.map((p) => p.domaine).sort(), ['dsjconseil.fr', 'qenvi.com'], 'sites non confirmés hors liste par défaut');
    assert.deepEqual(liste.find((p) => p.domaine === 'qenvi.com').identite.statut, 'confirme');
    assert.equal(liste.find((p) => p.domaine === 'qenvi.com').sites_clients, 0);
    const oz = (await C.prestataires(db, { statut: 'a_verifier' })).prestataires;
    assert.deepEqual(oz.map((p) => [p.domaine, p.identite.statut, p.identite.confiance, p.citable_dans_un_email, p.sites_clients]).sort(), [['ozmoz.fr', 'a_verifier', 45, false, 0]]);
    assert.equal(oz.find((p) => p.domaine === 'ozmoz.fr').motif, 'site trouvé par le nom, SIREN absent du site (confiance 45/100)');
    const dsj = await C.prestataires(db, { domaine: 'dsjconseil.fr' });
    assert.deepEqual([dsj.identite.statut, dsj.citable_dans_un_email, dsj.sites_clients], ['confirme', true, 3]);
    assert.deepEqual(dsj.clients.map((c) => [c.domaine, c.trouve_par, c.preuve]).sort(), [
      ['atelier-credit.fr', 'credit_en_retour', 'lien de crédit vers dsjconseil.fr en pied de page'],
      ['boulangerie-dupont.fr', 'credit_en_retour', 'Site réalisé par DSJ Conseil · Mentions légales'],
      ['client-reel.fr', 'page_references', 'https://dsjconseil.fr/references'],
    ]);

    // Mail : les sites non confirmés sont signalés comme tels, sans clients ; l'homonyme n'y est pas.
    assert.equal(mails.length, 1);
    assert.match(mails[0].texte, /OZMOZ[\s\S]*Site non confirmé : ozmoz\.fr \(SIREN absent du site, confiance 45\/100\) · clients non recherchés/);
    assert.match(mails[0].texte, /QENVI[\s\S]*Site : qenvi\.com · 0 site\(s\) client\(s\)/);
    assert.doesNotMatch(mails[0].texte, /CHLOE DOUCET/);

    // Vérification du lundi : un site à vérifier le reste (pas de BODACC rattaché au domaine) ; portefeuilles jamais lus.
    const v = await P.verifier(db, { domaines: ['ozmoz.fr'] }, { pause: 0, detect: async (l) => l.map((d) => ({ domain: d, http_status: 200, title: 'Ozmoz' })), parSiren: async () => ({ found: true }), bodacc: async () => [{ familleavis: 'collective' }] });
    assert.equal(v.resultats[0].gravite, 0);
    assert.equal((await P.detail(db, 'ozmoz.fr')).identite.statut, 'a_verifier');
    assert.deepEqual((await B.portefeuillesEnAttente(db, x)).map((y) => y.domaine), [], 'aucun portefeuille pour un site non confirmé');
    // Le SIREN apparaît plus tard sur son site : confirmé, portefeuille à lire.
    await P.verifier(db, { domaines: ['ozmoz.fr'] }, { pause: 0, detect: async (l) => l.map((d) => ({ domain: d, http_status: 200, title: 'Ozmoz', siren_site: S.ozmoz })), parSiren: async (s) => ({ found: true, siren: s }), bodacc: async () => [] });
    const ozc = await P.detail(db, 'ozmoz.fr');
    assert.deepEqual([ozc.identite.statut, ozc.siren_source, ozc.portefeuille_le], ['confirme', 'mentions légales du site', null]);
  });
});

test('données existantes : sites trouvés par le nom recontrôlés, anciens portefeuilles relus', { skip: !hasDb() && 'TEST_DATABASE_URL absent' }, async () => {
  await withSchema('prest_2711_reprise', async ({ pool }) => {
    const db = { pool };
    await base(pool);
    const P = require('../services/prestataireService');
    const C = require('../services/campagneConnecteur');
    // État laissé par l'ancienne version : homonymes retenus avec deux indices, tous les liens sortants pris pour des clients.
    const job = (await pool.query("INSERT INTO crawl_jobs (techno, nb_sites, statut) VALUES ('prestataires', 0, 'done') RETURNING id")).rows[0].id;
    const procedure = { source: 'BODACC', type: 'procedure', niveau: 3, nature: "Jugement d'ouverture de liquidation judiciaire", date: '2026-11-25' };
    for (const [id, siren, nom, , ville, cp] of ANNONCES) {
      const domaine = { A1: 'doubleyou.com', A2: 'ozmoz.fr', A3: 'chloedoucet.com', A4: 'qenvi.com', A5: 'dsjconseil.fr' }[id];
      const certain = id === 'A4' || id === 'A5';
      await pool.query('INSERT INTO prestataires (domaine, nom, siren, siren_source, statut, gravite, preuves, identite_indices, portefeuille_le, verifie_le) VALUES ($1, $2, $3, $4, \'procedure\', 3, $5, $6, NOW(), NOW())',
        [domaine, nom, siren, certain ? 'mentions légales du site' : 'BODACC, site trouvé par le nom', JSON.stringify([procedure]), certain ? null : 'site trouvé par le nom, 2 indice(s) sur 4']);
      await pool.query("INSERT INTO prestataires_bodacc (siren, nom, ville, code_postal, domaine, domaine_source, statut, nb_clients) VALUES ($1, $2, $3, $4, $5, $6, 'clients_trouves', 3)", [siren, nom, ville, cp, domaine, certain ? 'SIREN lu sur le site' : 'nom dans le titre du site']);
    }
    const anciens = { 'doubleyou.com': ['doubleyounews.com', 'agence-cliente.es'], 'ozmoz.fr': ['amazon.fr'], 'chloedoucet.com': ['distrokid.com', 'chloedoucet.bandcamp.com'],
      'qenvi.com': ['support.mozilla.org', 'help.opera.com', 'amazon.fr', 'amzn.to', 'scrumalliance.org', 'orias.fr', 'qenvirobotics.com', 'itma.tech'], 'dsjconseil.fr': ['wizio.fr', 'client-reel.fr', 'partenaire-x.fr'] };
    for (const [agence, liste] of Object.entries(anciens)) {
      for (const d of liste) await pool.query("INSERT INTO crawl_results (job_id, domain, http_status, prestataire, prestataire_source, prestataire_preuve_url) VALUES ($1, $2, 200, $3, 'références du prestataire', $4)", [job, d, agence, `https://${agence}/`]);
    }
    const lead = (await pool.query("SELECT id FROM crawl_results WHERE domain = 'qenvirobotics.com'")).rows[0].id;
    await pool.query("INSERT INTO leads (name, company, crawl_result_id, prestataire) VALUES ('Qenvi Robotics', 'qenvirobotics.com', $1, 'qenvi.com')", [lead]);

    const r = await B.controlerIdentites(db, deps());
    assert.deepEqual([r.confirmes, r.a_verifier.sort(), r.homonymes.sort()], [[], ['ozmoz.fr'], ['chloedoucet.com', 'doubleyou.com']]);
    assert.deepEqual(r.portefeuilles_revus.map((p) => [p.domaine, p.retenus.length]).sort(), [['dsjconseil.fr', 3], ['qenvi.com', 0]]);
    for (const d of ['doubleyou.com', 'ozmoz.fr', 'chloedoucet.com']) {
      const p = await P.detail(db, d);
      assert.deepEqual([p.identite.statut === 'confirme', p.gravite, p.clients.length], [false, 0, 0], d);
    }
    assert.equal((await pool.query(`SELECT statut FROM prestataires_bodacc WHERE siren = '${S.ozmoz}'`)).rows[0].statut, 'a_verifier');
    assert.equal((await P.detail(db, 'qenvi.com')).clients.length, 0);
    assert.equal((await pool.query("SELECT prestataire FROM leads WHERE company = 'qenvirobotics.com'")).rows[0].prestataire, null, 'fiche détachée aussi');
    const tous = await tousLesClients(pool);
    for (const f of FAUX_CLIENTS) assert.ok(!tous.includes(f), `${f} n'est plus un client`);
    assert.deepEqual(tous.sort(), ['atelier-credit.fr', 'boulangerie-dupont.fr', 'client-reel.fr']);
    assert.equal((await C.prestataires(db, { domaine: 'dsjconseil.fr' })).clients.find((c) => c.domaine === 'client-reel.fr').trouve_par, 'page_references');
    // Deuxième passage : plus rien à faire.
    const r2 = await B.controlerIdentites(db, deps());
    assert.deepEqual([r2.controles.length, r2.faux_clients_detaches, r2.portefeuilles_revus.length], [0, 0, 0]);
  });
});
