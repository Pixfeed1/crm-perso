// Pages supprimées / redirigées : hors des compteurs, des opportunités et du maillage ; adresse finale (barre
// finale) dans les sorties ; liens vers des pages mortes signalés ; relance du crawl d'une seule page.
// Base jetable au schéma SEO réel (ensureSeoTables). Aucun appel extérieur.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');
const { hasDb, withSchema } = require('./helpers/db');
const { ensureSeoTables } = require('../scripts/autoInitDatabase');
const { recrawlerPage } = require('../services/seoRecrawl');

const opts = { skip: !hasDb() && 'TEST_DATABASE_URL absent' };
const outils = () => import(pathToFileURL(path.join(__dirname, '..', '..', 'mcp_seo', 'tools.js')).href);
const S = 'https://jurojin.net';

async function avecBase(fn) {
  await withSchema('seomortes', async ({ pool }) => {
    const c = await pool.connect(); try { await ensureSeoTables(c); } finally { c.release(); }
    await pool.query("INSERT INTO seo_sites (id, domain, wp_base_url) VALUES (2, 'jurojin.net', $1)", [S]);
    // État après crawl : clés sans barre finale, adresse servie (avec barre) dans url_finale.
    await pool.query(`INSERT INTO seo_pages (site_id, url, url_finale, title, type, category, health, inlinks_count, internal_pagerank,
                        gsc_impressions, gsc_position, etat, http_status, redirige_vers) VALUES
      (2, $1, $1 || '/', 'Accueil', 'page', 'accueil', 'reservoir', 10, 0.30, 900, 4, 'active', 200, NULL),
      (2, $2, $2 || '/', 'Ctqui', 'post', 'blog', 'affamee', 1, 0.01, 300, 14, 'active', 200, NULL),
      (2, $3, $3 || '/', 'Blender', 'post', 'blog', 'saine', 6, 0.10, 500, 8, 'active', 200, NULL),
      (2, $4, NULL, '3ds Max histoire', 'post', 'blog', NULL, 0, NULL, 400, 12, 'redirigee', 301, $5),
      (2, $6, NULL, 'Zone téléchargement', 'post', 'blog', NULL, 0, NULL, 350, 15, 'redirigee', 301, $1 || '/'),
      (2, $7, NULL, 'Ancien test', 'post', 'blog', NULL, 0, NULL, 200, 20, 'supprimee', 404, NULL)`,
    [S, `${S}/ctqui`, `${S}/blender`, `${S}/3ds-max-histoire-innovations-et-position-en-2024`, `${S}/logiciels/3ds-max/`,
      `${S}/zone-telechargement-un-clone-legal-apparait`, `${S}/ancien-test`]);
    await pool.query(`INSERT INTO seo_links (site_id, from_url, to_url, anchor) VALUES
      (2, $1, $2, 'ctqui'), (2, $3, $4, '3ds Max'), (2, $2, $4, ''), (2, $3, $5, 'test'), (2, $1, $3, 'blender')`,
    [S, `${S}/ctqui`, `${S}/blender`, `${S}/3ds-max-histoire-innovations-et-position-en-2024`, `${S}/ancien-test`]);
    await fn({ pool });
  });
}

test('get_site_overview : pages mortes hors des compteurs, liens vers elles signalés', opts, async () => {
  await avecBase(async ({ pool }) => {
    const { getSiteOverview } = await outils();
    const o = await getSiteOverview(pool, 2);
    assert.equal(o.total_pages, 3);
    assert.equal(o.affamees, 1);
    assert.equal(o.saines, 1);
    assert.equal(o.pages_redirigees, 2);
    assert.equal(o.pages_supprimees, 1);
    assert.equal(o.gsc_impressions_28j, 1700);                     // impressions des seules pages vivantes
    assert.equal(o.liens_vers_pages_mortes, 3);
    const d = o.liens_vers_pages_mortes_detail.find((l) => l.ancre === '3ds Max');
    assert.equal(d.depuis, `${S}/blender/`);
    assert.equal(d.redirige_vers, `${S}/logiciels/3ds-max/`);
    assert.equal(d.http_status, 301);
    assert.ok(o.liens_vers_pages_mortes_detail.some((l) => l.etat === 'supprimee' && l.vers === `${S}/ancien-test`));
    assert.match(o.note_pages_mortes, /hors du calcul/);
  });
});

test('search_pages : adresse finale, pages mortes après les vivantes avec leur état', opts, async () => {
  await avecBase(async ({ pool }) => {
    const { searchPages } = await outils();
    const r = await searchPages(pool, 2, '');
    assert.equal(r.length, 6);
    assert.deepEqual(r.slice(0, 3).map((p) => p.etat), [undefined, undefined, undefined]);
    assert.ok(r.slice(0, 3).every((p) => p.url.endsWith('/')));
    const z = r.find((p) => p.url === `${S}/zone-telechargement-un-clone-legal-apparait`);
    assert.equal(z.etat, 'redirigee');
    assert.equal(z.redirige_vers, `${S}/`);
    assert.equal(z.health, null);
    assert.equal((await searchPages(pool, 2, 'ctqui'))[0].url, `${S}/ctqui/`);
  });
});

test('get_opportunities : ni candidates ni donneuses mortes, adresses avec barre finale', opts, async () => {
  await avecBase(async ({ pool }) => {
    const { getOpportunities } = await outils();
    const r = await getOpportunities(pool, 2, 0);
    const texte = JSON.stringify(r);
    assert.ok(!texte.includes('3ds-max-histoire'), 'page redirigée proposée');
    assert.ok(!texte.includes('zone-telechargement'), 'page redirigée proposée');
    assert.ok(!texte.includes('ancien-test'), 'page supprimée proposée');
    assert.ok(texte.includes(`${S}/ctqui/`), 'page affamée vivante absente ou sans barre finale');
    assert.ok(!/"https:\/\/jurojin\.net\/ctqui"/.test(texte), 'adresse sans barre finale en sortie');
  });
});

test('recrawler_page : tâche crawl_page en file, 404 page inconnue, 409 tâche déjà en cours, résultat relu', opts, async () => {
  await avecBase(async ({ pool }) => {
    const db = { pool };
    await assert.rejects(recrawlerPage(db, { site_id: 2, url: `${S}/nouvelle/`, attendre: 0 }), (e) => e.status === 404);
    await assert.rejects(recrawlerPage(db, { url: `${S}/ctqui/` }), (e) => e.status === 400);

    // Adresse donnée avec barre finale : la tâche vise la clé de la page.
    const r = await recrawlerPage(db, { site_id: 2, url: `${S}/3ds-max-histoire-innovations-et-position-en-2024/`, attendre: 0 });
    assert.equal(r.statut, 'en file');
    const job = (await pool.query('SELECT job_type, status, target_url FROM seo_jobs WHERE id = $1', [r.job_id])).rows[0];
    assert.deepEqual(job, { job_type: 'crawl_page', status: 'pending', target_url: `${S}/3ds-max-histoire-innovations-et-position-en-2024` });

    await assert.rejects(recrawlerPage(db, { site_id: 2, url: `${S}/ctqui`, attendre: 0 }), (e) => e.status === 409 && /déjà en cours/.test(e.message));

    // Le worker termine pendant l'attente : le résultat est renvoyé.
    setTimeout(() => pool.query(`UPDATE seo_jobs SET status = 'done', result = $2 WHERE id = $1`, [r.job_id,
      JSON.stringify({ url: `${S}/3ds-max-histoire-innovations-et-position-en-2024`, etat: 'redirigee', http_status: 301, redirige_vers: `${S}/logiciels/3ds-max/`, sante: null, liens_entrants: 0 })]), 50);
    const fin = await recrawlerPage(db, { job_id: r.job_id, attendre: 5 }, { intervalle: 20 });
    assert.equal(fin.statut, 'fait');
    assert.equal(fin.etat, 'redirigee');
    assert.equal(fin.redirige_vers, `${S}/logiciels/3ds-max/`);
    await assert.rejects(recrawlerPage(db, { job_id: 999999 }), (e) => e.status === 404);

    // Une fois la tâche finie, une nouvelle demande est acceptée.
    const r2 = await recrawlerPage(db, { site_id: 2, url: `${S}/ctqui/`, attendre: 0 });
    assert.equal(r2.statut, 'en file');
  });
});
