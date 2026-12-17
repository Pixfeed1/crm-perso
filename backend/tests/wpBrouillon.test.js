// prepare_draft (backend) : dépôts (lien unique, zip piégé refusé) et préparation d'un brouillon contre une
// fausse instance WordPress. Base jetable au schéma SEO réel (ensureSeoTables). Aucun appel extérieur.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { hasDb, withSchema } = require('./helpers/db');
const { ensureSeoTables } = require('../scripts/autoInitDatabase');

const opts = { skip: !hasDb() && 'TEST_DATABASE_URL absent' };
const ESSAI = path.join(__dirname, '..', '..', 'mcp_seo', 'test', 'brouillon-essai');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wpb-'));
process.env.WP_DEPOTS_DIR = path.join(TMP, 'depots');
process.env.WP_API_USER_15 = 'lecture-seo';
process.env.WP_API_PASSWORD_15 = 'abcd efgh ijkl mnop qrst uvwx';
const AUTH = 'Basic ' + Buffer.from('lecture-seo:abcdefghijklmnopqrstuvwx').toString('base64');

const depots = require('../services/wpBrouillon/depot');
const { preparer } = require('../services/wpBrouillon/preparer');
const relecture = require('../services/wpBrouillon/relecture');
// relecteur factice par défaut : aucune correction (les tests de la relecture le remplacent)
let appelsRelecture = 0;
const relecteurVide = async () => { appelsRelecture++; return { corrections: [], signalements: [], affirmations: { relevees: 0 }, resume: 'rien à corriger' }; };
relecture.definirAppel(relecteurVide);

// ---- fausse instance WordPress ----
const W = { posts: new Map(), media: new Map(), sha: new Map(), tags: new Map([[7, 'Blender']]), ecritures: 0, prochain: 100, limite: 2 * 1024 * 1024 };
let srv, base;
const ENREGISTRES = new Set(['core/paragraph', 'core/heading', 'core/gallery', 'core/image', 'core/columns', 'core/column', 'core/buttons', 'core/button', 'core/video', 'core/audio', 'core/file', 'core/embed', 'core/shortcode', 'core/separator']);
function wpFaux(req, res, corps) {
  const u = new URL(req.url, 'http://x');
  const json = (code, b) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)); };
  // Pages publiques des plateformes (vérifiées sans identification).
  if (u.pathname === '/plateforme/ok') return json(200, {});
  if (u.pathname === '/plateforme/absente') return json(404, {});
  if (u.pathname === '/plateforme/robots') return json(403, {});
  if (req.headers.authorization !== AUTH) return json(401, { code: 'rest_not_logged_in', message: 'non' });
  const p = u.pathname.replace('/wp-json/', '');
  const ecrit = () => { W.ecritures++; };
  if (p === 'outils-site/v1/inventaire') return json(200, {
    releve_le: 'x', types: [{ type: 'post', rest_base: 'posts', nom: 'Articles', taxonomies: ['category', 'post_tag'], supports: ['title'], modeles: [], acf: [] }],
    taxonomies: [{ taxonomie: 'category', rest_base: 'categories' }, { taxonomie: 'post_tag', rest_base: 'tags' }],
    auteurs: [{ id: 1, identifiant: 'marc', nom: 'Marc' }, { id: 9, identifiant: 'lecture-seo', nom: 'Lecture SEO' }],
    types_fichiers: { 'jpg|jpeg|jpe': 'image/jpeg', 'mp4|m4v': 'video/mp4', 'mp3|m4a|m4b': 'audio/mpeg', pdf: 'application/pdf' },
    limite_envoi: W.limite, yoast_actif: true, rewrite_republish: false,
    plateformes: { taxonomie: 'serie_plateforme', types: [{ type: 'post', cle: '_post_liens_plateformes', fiches_avec_liens: 4 }], termes: [{ id: 3, nom: 'Netflix', slug: 'netflix' }, { id: 7, nom: 'Disney+', slug: 'disney' }, { id: 9, nom: 'Canal+', slug: 'canal' }] },
  });
  if (p === 'wp/v2/posts' && req.method === 'OPTIONS') return json(200, { schema: { properties: { title: {}, content: {}, slug: {}, status: {}, author: {}, excerpt: {}, comment_status: {}, categories: {}, tags: {}, featured_media: {}, meta: { properties: {} }, outils_yoast: {} } } });
  // Comme WordPress : « include » vide = filtre ignoré, tous les termes reviennent.
  if (p === 'wp/v2/categories') { const inc = String(u.searchParams.get('include') || ''); const ids = inc ? inc.split(',').map(Number) : [1, 5]; return json(200, ids.filter((i) => [1, 5].includes(i)).map((i) => ({ id: i, name: `Cat ${i}` }))); }
  if (p === 'wp/v2/tags' && req.method === 'GET') { const q = String(u.searchParams.get('search') || '').toLowerCase(); return json(200, [...W.tags].filter(([, n]) => n.toLowerCase().includes(q)).map(([id, name]) => ({ id, name }))); }
  if (p === 'wp/v2/tags' && req.method === 'POST') { ecrit(); const id = W.prochain++; W.tags.set(id, JSON.parse(corps).name); return json(201, { id }); }
  if (p === 'outils-site/v1/media-empreinte') { const id = W.sha.get(u.searchParams.get('sha')); return json(200, id ? { id, url: W.media.get(id).source_url } : { id: null }); }
  if (p === 'outils-site/v1/verifier') {
    const c = JSON.parse(corps).contenu;
    const noms = [...c.matchAll(/<!-- wp:([a-z0-9/-]+)/g)].map((x) => (x[1].includes('/') ? x[1] : `core/${x[1]}`));
    const utilises = {}; for (const n of noms) utilises[n] = (utilises[n] || 0) + 1;
    const images = [...c.matchAll(/<!-- wp:image[^>]*-->\s*<figure[^>]*>([\s\S]*?)<\/figure>/g)].map((x) => ({ alt: /alt="[^"]+"/.test(x[1]), legende: /<figcaption/.test(x[1]) }));
    const embeds = [...c.matchAll(/<!-- wp:embed \{"url":"([^"]+)"/g)].map((x) => ({ url: x[1], fournisseur: /youtube|vimeo/.test(x[1]) ? 'ok' : null }));
    return json(200, { blocs: { utilises, inconnus: Object.keys(utilises).filter((n) => !ENREGISTRES.has(n)) }, shortcodes: { utilises: [], inconnus: [...c.matchAll(/\[([a-z_]+)\]/g)].map((x) => x[1]) }, embeds, images });
  }
  if (p === 'wp/v2/media' && req.method === 'POST') {
    ecrit(); const id = W.prochain++; const nom = decodeURIComponent(/filename="([^"]+)"/.exec(req.headers['content-disposition'])[1]);
    const image = /^image\//.test(req.headers['content-type']);
    W.media.set(id, { id, source_url: `${base}/wp-content/uploads/${nom}`, octets: corps.length, media_details: image ? { sizes: { large: { source_url: `${base}/wp-content/uploads/large-${nom}` } } } : {} });
    return json(201, W.media.get(id));
  }
  let m = /^wp\/v2\/media\/(\d+)$/.exec(p);
  if (m) { const x = W.media.get(Number(m[1])); if (req.method === 'POST') { ecrit(); const b = JSON.parse(corps); Object.assign(x, b); if (b.meta && b.meta.outils_sha256) W.sha.set(b.meta.outils_sha256, x.id); } return json(200, x); }
  if (p === 'wp/v2/posts' && req.method === 'GET') {
    const slug = u.searchParams.get('slug');
    return json(200, [...W.posts.values()].filter((x) => x.slug === slug && (u.searchParams.get('status') !== 'publish' || x.status === 'publish')));
  }
  m = /^wp\/v2\/posts(?:\/(\d+))?$/.exec(p);
  if (m && req.method === 'POST') {
    ecrit(); const b = JSON.parse(corps); const id = m[1] ? Number(m[1]) : W.prochain++;
    const x = { ...(W.posts.get(id) || { id, status: 'draft' }), ...b, id };
    x.link = `${base}/${x.slug || '?p=' + id}/`; W.posts.set(id, x); return json(m[1] ? 200 : 201, x);
  }
  if (m && req.method === 'GET') {
    const x = W.posts.get(Number(m[1]));
    if (!x) return json(404, { code: 'rest_post_invalid_id', message: 'non' });
    // Rendu (context=edit, _fields=content) : [terme] rendu comme le thème JurojiNet avant correctif (blancs autour du mot).
    if (u.searchParams.get('_fields') === 'content' && typeof x.content === 'string') return json(200, { content: { raw: x.content, rendered: x.content.replace(/\[terme[^\]]*\]([\s\S]*?)\[\/terme\]/g, '<span class="term-tooltip">\n        $1        <span class="term-tooltip__popup">…</span>\n    </span>\n    ') } });
    return json(200, x);
  }
  if (p === 'outils-site/v1/copie-de-travail') { ecrit(); const b = JSON.parse(corps); const id = W.prochain++; W.posts.set(id, { id, status: 'draft', copie_de: b.original, slug_voulu: b.slug }); return json(200, { id, original: b.original, methode: 'copie_outils' }); }
  return json(404, { code: 'rest_no_route', message: `route inconnue ${req.method} ${p}` });
}

before(async () => {
  srv = http.createServer((req, res) => { const parts = []; req.on('data', (c) => parts.push(c)); req.on('end', () => { const b = Buffer.concat(parts); wpFaux(req, res, /json/.test(req.headers['content-type'] || '') ? b.toString() : b); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => { srv.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

/** Zip du dossier d'essai, éventuellement modifié (fichiers remplacés ou ajoutés). */
function zipEssai(modifs = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, 'lot-'));
  fs.cpSync(ESSAI, dir, { recursive: true });
  for (const [f, contenu] of Object.entries(modifs)) fs.writeFileSync(path.join(dir, f), typeof contenu === 'string' ? contenu : JSON.stringify(contenu));
  const zip = path.join(TMP, `${path.basename(dir)}.zip`);
  execFileSync('zip', ['-qr', '-X', zip, '.'], { cwd: dir });
  return zip;
}
const multerFichier = (zip) => [{ fieldname: 'lot', originalname: 'lot.zip', path: zip, size: fs.statSync(zip).size }];
const manifeste = () => JSON.parse(fs.readFileSync(path.join(ESSAI, 'manifeste-wp.json'), 'utf8'));
async function nouveauDepot(db, modifs) {
  const d = await depots.creer(db, 15);
  await depots.recevoir(db, d.jeton, multerFichier(zipEssai(modifs)));
  return d;
}

async function avecBase(fn) {
  await withSchema('wpbrouillon', async ({ pool }) => {
    const c = await pool.connect(); try { await ensureSeoTables(c); } finally { c.release(); }
    await pool.query("INSERT INTO seo_sites (id, domain, wp_base_url, wp_auteur) VALUES (15, '127.0.0.1', $1, 'marc')", [base]);
    await fn({ pool });
  });
}

test('dépôt : zip reçu, lien à usage unique, lien expiré, zip piégé et lien symbolique refusés', opts, async () => {
  await avecBase(async (db) => {
    const d = await depots.creer(db, 15);
    assert.match(d.jeton, /^[A-Za-z0-9_-]{40,}$/);
    const r = await depots.recevoir(db, d.jeton, multerFichier(zipEssai()));
    assert.equal(r.manifeste, true); assert.equal(r.fichiers, 8);
    await assert.rejects(depots.recevoir(db, d.jeton, multerFichier(zipEssai())), (e) => e.status === 410, 'un seul envoi par lien');
    const { rows } = await db.pool.query('SELECT jeton_hash FROM seo_wp_depots WHERE id = $1', [d.depot]);
    assert.notEqual(rows[0].jeton_hash, d.jeton, 'le jeton n\'est jamais stocké en clair');
    // expiré
    const d2 = await depots.creer(db, 15);
    await db.pool.query("UPDATE seo_wp_depots SET expire_le = NOW() - interval '1 minute' WHERE id = $1", [d2.depot]);
    await assert.rejects(depots.recevoir(db, d2.jeton, multerFichier(zipEssai())), (e) => e.status === 410);
    // zip piégé (../) et lien symbolique : refusés, dossier vidé
    for (const [nom, script] of [['remonte', "z.writestr('../../evil.txt','x')"], ['lien', "i=zipfile.ZipInfo('lien');i.external_attr=(0o120777<<16);z.writestr(i,'/etc/passwd')"]]) {
      const zp = path.join(TMP, `${nom}.zip`);
      execFileSync('python3', ['-I', '-c', `import zipfile\nz=zipfile.ZipFile('${zp}','w')\nz.writestr('manifeste-wp.json','{}')\n${script.replace(/;/g, '\n')}\nz.close()`]);
      const d3 = await depots.creer(db, 15);
      await assert.rejects(depots.recevoir(db, d3.jeton, multerFichier(zp)), /refusé/);
      assert.ok(!fs.existsSync(depots.dossierDe(d3.depot)), 'dossier du dépôt raté supprimé');
    }
    assert.ok(!fs.existsSync(path.join(TMP, 'evil.txt')) && !fs.existsSync(path.join(process.env.WP_DEPOTS_DIR, 'evil.txt')));
  });
});

test('simulation : plan complet, aucune écriture dans WordPress', opts, async () => {
  await avecBase(async (db) => {
    const d = await nouveauDepot(db);
    const avant = W.ecritures;
    const r = await preparer(db, { depot: d.depot, simulation: true });
    assert.deepEqual(r.erreurs, []);
    assert.equal(r.statut, 'simulation : rien écrit');
    assert.equal(W.ecritures, avant, 'aucune écriture');
    assert.equal(r.actions.filter((a) => a.quoi === 'téléverser').length, 6);
    assert.ok(r.actions.some((a) => a.quoi === 'créer un brouillon'));
    assert.ok(r.blocs['core/gallery'] && r.blocs['core/embed'] === 2);
    assert.ok(r.integrations.every((i) => i.fournisseur !== 'aucun'));
  });
});

test('charte : identite_version obligatoire (manifeste ou paramètre), refus avec la charte, simulation comprise', opts, async () => {
  await avecBase(async (db) => {
    const C = require('../services/charteService');
    const donnees = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'charte', 'charte-test.json'), 'utf8'));
    assert.deepEqual(await C.semerSiAbsente(db.pool, { ...donnees, sites: { 15: donnees.sites['15'] } }), [15]);
    await C.modifier(db, { site: 15, operations: [{ objet: 'registre', action: 'modifier', valeur: 'tutoiement' }], auteur: 'x', simulation: false });
    await C.modifier(db, { site: 15, operations: [{ objet: 'registre', action: 'modifier', valeur: 'vouvoiement' }], auteur: 'x', simulation: false });
    const essai = async (extra, param) => preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': { ...manifeste(), ...extra } })).depot, simulation: true, relecture: false, ...(param !== undefined ? { identite_version: param } : {}) });
    let r = await essai({});
    assert.equal(r.statut, 'bloqué');
    assert.deepEqual(r.erreurs.map((e) => [e.source, e.code]), [['charte', 'identite_version']]);
    assert.match(r.erreurs[0].message, /identite_version absente.*"identite_version": 3/);
    assert.deepEqual([r.charte.identite_version, r.charte.registre, r.charte.nom], [3, 'vouvoiement', 'PixFeed']);
    assert.match(r.charte.identite, /^PixFeed est une agence web/);
    assert.ok(r.charte.charte.length && r.charte.exemples.length === 2 && r.charte.controles.liste_noire.length);
    assert.ok(!r.actions.length, 'rien préparé, aucune lecture de WordPress');
    r = await essai({ identite_version: 1 });
    assert.match(r.erreurs[0].message, /identite_version 1 : la charte du site est en v3/);
    r = await essai({ identite_version: 3 }, 2);
    assert.match(r.erreurs[0].message, /différente dans le manifeste \(3\) et en paramètre \(2\)/);
    r = await essai({ identite_version: 3 });
    assert.ok(!r.erreurs.some((e) => e.source === 'charte'), JSON.stringify(r.erreurs));
    assert.deepEqual(r.identite, { site: 'PixFeed', version: 3 });
    assert.ok(r.actions.some((a) => a.quoi === 'charte de rédaction de 127.0.0.1 v3'));
    r = await essai({}, 3);
    assert.ok(!r.erreurs.some((e) => e.source === 'charte'), 'en paramètre');
  });
});

test('contrôles de style : affichés en simulation, bloquants en écriture, repassés après la relecture, périmètre des mises à jour, rendu', opts, async () => {
  await avecBase(async (db) => {
    const C = require('../services/charteService');
    const donnees = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'charte', 'charte-test.json'), 'utf8'));
    await C.semerSiAbsente(db.pool, { ...donnees, sites: { 15: donnees.sites['15'] } });
    const p = (t) => `<!-- wp:paragraph -->\n<p>${t}</p>\n<!-- /wp:paragraph -->`;
    const dev = "Une boutique PrestaShop qui rame a rarement un seul coupable, et le premier réflexe consiste souvent à changer d'hébergeur sans rien mesurer. Avant de toucher au serveur, on relève les temps de réponse de la page d'accueil, d'une fiche produit et du panier, à froid puis à chaud. Ces trois mesures disent déjà si le problème vient du code, de la base ou de la machine. Ici, le panier mettait quatre secondes.";
    const propre = [p(dev), p(dev.replace('quatre', 'trois')), p(dev.replace('quatre', 'deux'))].join('\n');
    const avecTics = [p(`${dev} Bonne nouvelle, la cerise sur le gâteau reste le cache.`), p(dev), p(dev.replace('quatre', 'deux'))].join('\n');
    const deposer = async (contenu, extra = {}) => (await nouveauDepot(db, { 'manifeste-wp.json': { ...manifeste(), fichiers: [], image_a_la_une: undefined, yoast: { phrase_cle: 'boutique prestashop' }, ...extra }, 'contenu.html': contenu })).depot;
    const prep = (depot, simulation) => preparer(db, { depot, simulation, relecture: false, identite_version: 1 });

    // Simulation : affichés (bloquera à l'écriture) ; écriture : bloquée, rien écrit.
    let depot = await deposer(avecTics, { slug: 'style-tics' });
    let r = await prep(depot, true);
    assert.deepEqual(r.erreurs, [], JSON.stringify(r.erreurs));
    assert.deepEqual([r.style.statut, r.style.perimetre], ['ÉCHEC', 'article entier']);
    assert.match(r.style.bloquant[0], /expressions toutes faites : \['Bonne nouvelle', 'cerise sur le gâteau'\]/);
    assert.ok(r.avertissements.some((a) => a.source === 'style' && /^bloquera à l'écriture : expressions toutes faites/.test(a.message)));
    const avant = W.ecritures;
    r = await prep(depot, false);
    assert.equal(r.statut, 'bloqué');
    assert.deepEqual(r.erreurs.map((e) => [e.source, e.code]), [['style', 'style_liste_noire']]);
    assert.equal(W.ecritures, avant, 'rien écrit');

    // Texte propre : écrit ; un tic introduit par une correction de la relecture est repéré et bloque.
    relecture.definirAppel(async () => ({ corrections: [{ type: 'langue', champ: 'contenu', avant: 'Ici, le panier mettait trois secondes.', apres: 'Bonne nouvelle : pas de panique, le panier mettait trois secondes.' }], signalements: [], affirmations: { relevees: 0 }, resume: 'une correction' }));
    try {
      depot = await deposer(propre, { slug: 'style-relecture' });
      r = await preparer(db, { depot, simulation: false, identite_version: 1 });
      assert.deepEqual(r.erreurs.map((e) => e.source), ['style']);
      assert.match(r.style.introduits_par_la_relecture[0], /Bonne nouvelle', 'pas de panique/);
      assert.ok(r.avertissements.some((a) => /^introduit par une correction de la relecture/.test(a.message)));
    } finally { relecture.definirAppel(relecteurVide); }

    // Rendu : [terme] rendu avec des blancs (thème) : écrit, mais signalé ; bloquant sur pixfeed.net.
    depot = await deposer([p(dev.replace('les temps de réponse', 'le [terme slug="ttfb"]TTFB[/terme], puis les temps de réponse')), p(dev), p(dev.replace('quatre', 'deux'))].join('\n'), { slug: 'style-rendu' });
    r = await prep(depot, false);
    assert.ok(r.id, 'brouillon écrit');
    assert.match(r.statut, /^écrit, mais rendu en échec/);
    assert.equal(r.style.rendu.statut, 'ÉCHEC');
    assert.match(r.style.rendu.paragraphes[0], /le TTFB .* ,/, 'blanc avant la virgule après le code court');

    // Mise à jour par remplacements : seules les parties écrites bloquent, l'ancien texte est listé.
    const ANCIEN = [p(`${dev} Mauvaise surprise, le nerf de la guerre reste le cache.`), p(dev.replace('quatre', 'deux')), p('Tarif : 50 € par mois, sans engagement, pour la surveillance et les mises à jour de la boutique.')].join('\n');
    W.posts.set(70, { id: 70, status: 'publish', slug: 'boutique-lente', link: `${base}/boutique-lente/`, modified_gmt: '2026-11-01T10:00:00', title: { raw: 'Boutique lente' }, content: { raw: ANCIEN } });
    const sha = require('../services/wpBrouillon/remplacements').sha256(ANCIEN);
    const maj = async (remplacements, simulation) => {
      const m = { ...manifeste(), fichiers: [], image_a_la_une: undefined, yoast: { phrase_cle: 'boutique prestashop' }, mode: 'mise_a_jour', url_origine: `${base}/boutique-lente/`, slug: 'boutique-lente', base_sha256: sha, remplacements };
      delete m.contenu;
      return prep((await nouveauDepot(db, { 'manifeste-wp.json': m })).depot, simulation);
    };
    r = await maj([{ avant: '50 €', apres: '55 €' }], false);
    assert.deepEqual(r.erreurs, [], JSON.stringify(r.erreurs));
    assert.equal(r.style.statut, 'OK');
    assert.match(r.style.perimetre, /parties écrites par le dépôt \(1, dont 1 paragraphe/);
    assert.ok(r.style.ancien_texte_non_bloquant.some((t) => /expressions toutes faites : \['Mauvaise surprise', 'nerf de la guerre'\]/.test(t)));
    r = await maj([{ avant: '50 € par mois', apres: '55 € par mois (pas de panique, la cerise sur le gâteau)' }], false);
    assert.deepEqual(r.erreurs.map((e) => e.code), ['style_liste_noire']);
    W.posts.delete(70);
  });
});

test('relecture avec la charte (style, voix) et ligne d\'en-tête de chaque rapport', opts, async () => {
  await avecBase(async (db) => {
    const C = require('../services/charteService');
    const donnees = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'charte', 'charte-test.json'), 'utf8'));
    await C.semerSiAbsente(db.pool, { ...donnees, sites: { 15: donnees.sites['15'] } });
    const p = (t) => `<!-- wp:paragraph -->\n<p>${t}</p>\n<!-- /wp:paragraph -->`;
    const dev = "Une boutique PrestaShop qui rame a rarement un seul coupable, et le premier réflexe consiste souvent à changer d'hébergeur sans rien mesurer. Avant de toucher au serveur, on relève les temps de réponse de la page d'accueil, d'une fiche produit et du panier, à froid puis à chaud. Ces trois mesures disent déjà si le problème vient du code, de la base ou de la machine. Ici, le panier mettait quatre secondes.";
    const contenu = [p(dev), p(dev.replace('quatre', 'trois')), p(dev.replace('quatre', 'deux'))].join('\n');
    const recus = [];
    relecture.definirAppel(async ({ charte }) => {
      recus.push(charte);
      return {
        corrections: [], signalements: [], affirmations: { relevees: 2, confirmees: 2 }, resume: 'rien à corriger',
        style: { statut: 'OK', tics: [{ extrait: 'le premier réflexe consiste souvent', regle: '5.2', proposition: 'avant → après' }], intertitres: [], chiffres_sans_analyse: [] },
        voix: { statut: 'à reprendre', explication: 'Aucun cas vécu.', parties: [{ partie: 'introduction', regard: { present: true }, vecu: { present: false, citation: 'Ici, le panier mettait quatre secondes.' }, sel: { present: false, sans_objet: true } }] },
      };
    });
    try {
      const depot = (await nouveauDepot(db, { 'manifeste-wp.json': { ...manifeste(), fichiers: [], image_a_la_une: undefined, slug: 'en-tete', yoast: { phrase_cle: 'boutique prestashop' } }, 'contenu.html': contenu })).depot;
      let r = await preparer(db, { depot, simulation: true, identite_version: 1 });
      assert.deepEqual(r.erreurs, [], JSON.stringify(r.erreurs));
      assert.equal(Object.keys(r)[0], 'entete', 'la ligne vient en tête du rapport');
      assert.equal(r.entete, 'Identité pixfeed v1 · Contrôles style : OK · Voix : À REPRENDRE · Faits : COMPLET');
      // La relecture a reçu la charte en base (identité, registre, règles, exemples) et rend style et voix.
      assert.deepEqual([recus[0].version, recus[0].contenu.site.registre, recus[0].contenu.commun.exemples.length], [1, 'vouvoiement', 2]);
      assert.match(relecture.SYSTEME('pixfeed.net', recus[0]), /6\. VOIX[\s\S]*registre du site \(vouvoiement\)[\s\S]*\(11\.4\.2\) PixFeed est toujours une agence[\s\S]*exemple e2 \(site 15\)/);
      assert.deepEqual([r.relecture.charte_version, r.relecture.style.tics[0].citation_trouvee, r.relecture.voix.parties[0].vecu.citation_trouvee], [1, true, true]);
      assert.ok(r.avertissements.some((a) => a.source === 'relecture' && /^voix à reprendre : Aucun cas vécu/.test(a.message)));
      // Même charte : une seule relecture (simulation puis écriture) ; nouvelle version de la charte : relue à nouveau.
      r = await preparer(db, { depot, simulation: false, identite_version: 1 });
      assert.equal(recus.length, 1);
      assert.match(r.entete, /^Identité pixfeed v1 · Contrôles style : OK · Voix : À REPRENDRE · Faits : COMPLET$/);
      assert.ok(r.id);
      const journal = (await db.pool.query('SELECT rapport FROM seo_wp_journal WHERE post_id = $1 ORDER BY cree_le DESC LIMIT 1', [r.id])).rows[0].rapport;
      assert.match((typeof journal === 'string' ? JSON.parse(journal) : journal).entete, /^Identité pixfeed v1 · /, 'en-tête gardé dans le journal');
      await C.modifier(db, { site: 15, operations: [{ objet: 'registre', action: 'modifier', valeur: 'tutoiement' }], auteur: 'x', simulation: false });
      r = await preparer(db, { depot, simulation: true, identite_version: 2 });
      assert.equal(recus.length, 2, 'nouvelle charte : nouvelle relecture');
      assert.equal(recus[1].version, 2);
      // Refus de version, relecture désactivée : la ligne le dit.
      r = await preparer(db, { depot, simulation: true, identite_version: 1 });
      assert.equal(r.entete, 'Identité pixfeed v2 · Contrôles style : NON FAITS (dépôt refusé : identite_version) · Voix : NON RELUE · Faits : INCOMPLET (relecture non faite)');
      r = await preparer(db, { depot, simulation: true, identite_version: 2, relecture: false });
      assert.equal(r.entete, 'Identité pixfeed v2 · Contrôles style : OK · Voix : NON RELUE · Faits : INCOMPLET (relecture non faite)');
    } finally { relecture.definirAppel(relecteurVide); }
  });
});

test('plateformes : cases et adresses ensemble, contrôles, avant / après, écriture', opts, async () => {
  await avecBase(async (db) => {
    const m = manifeste();
    m.plateformes = { 'disney+': `${base}/plateforme/ok`, Netflix: `${base}/plateforme/robots`, 'Canal+': '' };
    let r = await preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': m })).depot, simulation: true });
    assert.deepEqual(r.erreurs, []);
    const a = r.actions.find((x) => x.quoi === 'plateformes « Où regarder »');
    assert.deepEqual(a.avant, ['aucune']);
    assert.deepEqual(a.apres, [`Disney+ (${base}/plateforme/ok)`, `Netflix (${base}/plateforme/robots)`, 'Canal+ (sans adresse)']);
    const av = r.avertissements.map((x) => x.message).join('\n');
    assert.match(av, /Netflix : l'adresse n'a pas pu être vérifiée \(réponse 403\)/);
    assert.match(av, /Canal\+ : cochée sans adresse/);
    // Bloquants : plateforme inconnue, page introuvable, adresse invalide, double réglage par taxonomies.
    const m2 = manifeste();
    m2.plateformes = { 'Prime Video': 'https://x.fr', 'Disney+': `${base}/plateforme/absente`, Netflix: 'ftp://x' };
    m2.taxonomies = { serie_plateforme: [3] };
    r = await preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': m2 })).depot, simulation: true });
    assert.match(r.erreurs.map((e) => e.message).join('\n'), /se règle par la clé plateformes seulement/);
    delete m2.taxonomies;
    r = await preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': m2 })).depot, simulation: true });
    const err = r.erreurs.map((e) => e.message).join('\n');
    for (const x of [/plateforme inconnue « Prime Video »/, /Disney\+ : l'adresse répond 404/, /Netflix : adresse invalide/]) assert.match(err, x);
    // Écriture : le champ outils_plateformes part avec le brouillon.
    const m3 = manifeste(); m3.plateformes = { 'Disney+': `${base}/plateforme/ok` }; m3.slug = 'essai-plateformes'; m3.titre = 'Essai plateformes';
    r = await preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': m3 })).depot, simulation: false });
    assert.deepEqual(r.erreurs, []);
    assert.deepEqual(W.posts.get(r.id).outils_plateformes, { 'Disney+': `${base}/plateforme/ok` });
  });
});

test('taxonomie vide : les cases sont décochées, aucun terme posé (bug « 34 plateformes »)', opts, async () => {
  await avecBase(async (db) => {
    const m = manifeste();
    m.taxonomies = { category: [] };
    const d = await nouveauDepot(db, { 'manifeste-wp.json': m });
    const r = await preparer(db, { depot: d.depot, simulation: true });
    assert.deepEqual(r.erreurs, []);
    const a = r.actions.find((x) => x.quoi === 'taxonomie' && x.taxonomie === 'category');
    assert.deepEqual(a.termes, []); assert.equal(a.vider, true);
  });
});

test('erreurs bloquantes : bloc, alt, Yoast, taxonomie, marqueur, poids, statut, auteur', opts, async () => {
  await avecBase(async (db) => {
    const m = manifeste();
    m.fichiers[1].alt = '';
    m.yoast.titre = 'x'.repeat(61); m.yoast.meta = 'y'.repeat(136);
    m.taxonomies = { category: [5, 999] };
    m.champs.status = 'publish';
    m.fichiers.push({ fichier: 'media/lourd.mp4', titre: 'trop lourd' });
    const contenu = fs.readFileSync(path.join(ESSAI, 'contenu.html'), 'utf8') + '\n<!-- wp:inexistant/bloc /-->\n<p>{{media:images/absente.jpg:url}}</p>';
    const d = await depots.creer(db, 15);
    const dir = fs.mkdtempSync(path.join(TMP, 'err-')); fs.cpSync(ESSAI, dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifeste-wp.json'), JSON.stringify(m)); fs.writeFileSync(path.join(dir, 'contenu.html'), contenu);
    fs.writeFileSync(path.join(dir, 'media', 'lourd.mp4'), Buffer.alloc(W.limite + 1));
    const zip = path.join(TMP, 'err.zip'); execFileSync('zip', ['-qr', zip, '.'], { cwd: dir });
    await depots.recevoir(db, d.jeton, multerFichier(zip));
    const r = await preparer(db, { depot: d.depot, simulation: false });
    const msgs = r.erreurs.map((e) => `${e.source} : ${e.message}`).join('\n');
    for (const attendu of [/inexistant\/bloc/, /vue-2\.jpg : texte alternatif/, /titre SEO de 61/, /méta de 136/, /inexistant\(s\) 999/, /images\/absente\.jpg.*non déclaré/, /lourd\.mp4 : .*limite d'envoi du serveur \(2\.0 Mo\)/, /« status » est hors de portée/]) assert.match(msgs, attendu);
    assert.equal(r.statut, 'bloqué');
    await db.pool.query('UPDATE seo_sites SET wp_auteur = NULL WHERE id = 15');
    const r2 = await preparer(db, { depot: d.depot });
    assert.ok(r2.erreurs.some((e) => e.source === 'auteur'));
  });
});

test('nouveau : le slug d\'un brouillon créé par le CRM le met à jour (autre titre, ancien dépôt) ; autre contenu : refus', opts, async () => {
  await avecBase(async (db) => {
    const sansFichiers = (extra) => ({ ...manifeste(), fichiers: [], image_a_la_une: undefined, yoast: { phrase_cle: 'mac studio' }, ...extra });
    const contenu = '<!-- wp:paragraph -->\n<p>Premier jet.</p>\n<!-- /wp:paragraph -->';
    let r = await preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': sansFichiers({ slug: 'mac-studio-animation-3d', titre: 'Premier titre' }), 'contenu.html': contenu })).depot, simulation: false });
    assert.deepEqual(r.erreurs, [], JSON.stringify(r.erreurs));
    const id = r.id;
    // Le brouillon a été créé sous une autre clé (ancien dépôt, autre repère) : le nouveau dépôt ne le retrouve que par son slug.
    await db.pool.query("UPDATE seo_wp_journal SET cle = 'ancienne-cle' WHERE post_id = $1", [id]);
    const manif2 = sansFichiers({ slug: 'mac-studio-animation-3d', titre: 'Titre réécrit' });
    r = await preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': manif2, 'contenu.html': contenu.replace('Premier jet', 'Réécriture') })).depot, simulation: true });
    assert.deepEqual(r.erreurs, [], JSON.stringify(r.erreurs));
    assert.ok(r.actions.some((a) => a.quoi === `mettre à jour le brouillon #${id}`), JSON.stringify(r.actions));
    assert.ok(r.avertissements.some((a) => a.source === 'slug' && /brouillon #\d+, créé par le CRM et pas encore publié : il est mis à jour/.test(a.message)));
    r = await preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': manif2, 'contenu.html': contenu.replace('Premier jet', 'Réécriture') })).depot, simulation: false });
    assert.equal(r.id, id, 'même brouillon');
    assert.match(W.posts.get(id).content, /Réécriture/);
    // Brouillon créé à la main (inconnu du journal), puis contenu publié : toujours refusés.
    W.posts.set(900, { id: 900, status: 'draft', slug: 'brouillon-a-la-main', title: { raw: 'x' } });
    r = await preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': sansFichiers({ slug: 'brouillon-a-la-main' }), 'contenu.html': contenu })).depot, simulation: true });
    assert.match(r.erreurs.map((e) => e.message).join(), /déjà pris par le contenu #900 \(statut draft, brouillon inconnu du journal du CRM\) : pour réécrire ce brouillon, ajouter "brouillon_id": 900 au manifeste/);
    // brouillon_id : ce brouillon précis est réécrit, son contenu actuel gardé dans le journal.
    r = await preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': sansFichiers({ slug: 'brouillon-a-la-main', brouillon_id: 900 }), 'contenu.html': contenu })).depot, simulation: true });
    assert.deepEqual(r.erreurs, [], JSON.stringify(r.erreurs));
    assert.ok(r.actions.some((a) => a.quoi === 'mettre à jour le brouillon #900'));
    assert.ok(r.avertissements.some((a) => a.source === 'brouillon_id' && /créé hors du CRM/.test(a.message)));
    r = await preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': sansFichiers({ slug: 'brouillon-a-la-main', brouillon_id: 900 }), 'contenu.html': contenu.replace('Premier jet', 'Repris') })).depot, simulation: false });
    assert.equal(r.id, 900); assert.match(W.posts.get(900).content, /Repris/);
    const avant = (await db.pool.query('SELECT avant FROM seo_wp_journal WHERE post_id = 900 AND simulation = false ORDER BY cree_le DESC LIMIT 1')).rows[0].avant;
    assert.equal(avant.id, 900, 'état d\'avant gardé dans le journal');
    W.posts.set(id, { ...W.posts.get(id), status: 'publish' });
    r = await preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': sansFichiers({ slug: 'mac-studio-animation-3d', titre: 'Encore un titre' }), 'contenu.html': contenu })).depot, simulation: true });
    assert.match(r.erreurs.map((e) => e.message).join(), new RegExp(`déjà pris par le contenu #${id} \\(statut publish\\) : pour modifier ce contenu publié, mode mise_a_jour`), 'publié : jamais réécrit en mode nouveau');
    r = await preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': sansFichiers({ slug: 'mac-studio-animation-3d', brouillon_id: id }), 'contenu.html': contenu })).depot, simulation: true });
    assert.match(r.erreurs.map((e) => e.message).join(), /est « publish », pas un brouillon : jamais réécrit en mode nouveau/);
    W.posts.delete(900);
  });
});

test('écriture, puis second appel identique : même brouillon, aucun fichier en double, journal', opts, async () => {
  await avecBase(async (db) => {
    const d = await nouveauDepot(db);
    const r = await preparer(db, { depot: d.depot, simulation: false });
    assert.deepEqual(r.erreurs, [], JSON.stringify(r.erreurs));
    const post = W.posts.get(r.id);
    assert.equal(post.status, 'draft'); assert.equal(post.author, 1, "signé par l'auteur du site, pas par lecture-seo");
    assert.ok(!post.content.includes('{{media:'), 'tous les marqueurs remplacés');
    assert.match(post.content, /wp-content\/uploads\/large-vue-1\.jpg/);
    assert.equal(post.featured_media, r.fichiers.find((f) => f.fichier === 'images/vue-1.jpg').id);
    assert.equal(post.outils_yoast.og_image_id, post.featured_media);
    assert.equal(r.fichiers.length, 6);
    assert.ok(r.lien_apercu.includes(`p=${r.id}`) && r.lien_edition.includes(`post=${r.id}`));
    const nbMedias = W.media.size;
    const r2 = await preparer(db, { depot: d.depot, simulation: false });
    assert.equal(r2.id, r.id, 'même brouillon');
    assert.equal(W.media.size, nbMedias, 'aucun fichier en double');
    assert.ok(r2.fichiers.every((f) => f.reutilise));
    const { rows } = await db.pool.query('SELECT post_id FROM seo_wp_journal WHERE site_id = 15 AND simulation = false');
    assert.equal(rows.length, 2);
  });
});

test('mise à jour en simulation : copie de travail prévue, rien écrit', opts, async () => {
  await avecBase(async (db) => {
    W.posts.set(50, { id: 50, status: 'publish', slug: 'motion-capture-blender', link: `${base}/motion-capture-blender/`, title: { raw: 'Mocap' }, content: { raw: '<p>ancien</p>' } });
    const m = manifeste(); m.mode = 'mise_a_jour'; m.url_origine = `${base}/motion-capture-blender/`; m.slug = 'motion-capture-blender';
    const d = await nouveauDepot(db, { 'manifeste-wp.json': m });
    const avant = W.ecritures;
    const r = await preparer(db, { depot: d.depot, simulation: true });
    assert.deepEqual(r.erreurs, [], JSON.stringify(r.erreurs));
    assert.ok(r.actions.some((a) => /copie de travail de #50/.test(a.quoi)));
    assert.equal(W.ecritures, avant);
    assert.equal(W.posts.get(50).content.raw, '<p>ancien</p>');
  });
});

test('mise à jour par remplacements : contenu actuel, empreinte, occurrences, blocs et codes courts, copie de travail sans Rewrite & Republish', opts, async () => {
  await avecBase(async (db) => {
    const R = require('../services/wpBrouillon/remplacements');
    const BASE = '<!-- wp:paragraph -->\n<p>Une ancienne phrase sur la maintenance.</p>\n<!-- /wp:paragraph -->\n\n<!-- wp:shortcode -->\n[pf_encart type="info"]Tarif : 50 €/mois[/pf_encart]\n<!-- /wp:shortcode -->\n\n<!-- wp:paragraph -->\n<p>Deux fois : maintenance.</p>\n<!-- /wp:paragraph -->';
    W.posts.set(60, { id: 60, status: 'publish', slug: 'page-remplacements', link: `${base}/page-remplacements/`, modified_gmt: '2026-11-01T10:00:00', title: { raw: 'Maintenance' }, content: { raw: BASE } });
    const sha = R.sha256(BASE);
    const manif = (extra) => { const m = manifeste(); delete m.contenu; delete m.image_a_la_une; m.fichiers = []; m.yoast = { phrase_cle: 'maintenance' }; m.mode = 'mise_a_jour'; m.url_origine = `${base}/page-remplacements/`; m.slug = 'page-remplacements'; m.base_sha256 = sha; return Object.assign(m, extra); };
    const essai = async (extra, simulation = true) => preparer(db, { depot: (await nouveauDepot(db, { 'manifeste-wp.json': manif(extra) })).depot, simulation });
    const avant = W.ecritures;
    let r = await essai({ remplacements: [{ avant: 'Une ancienne phrase', apres: 'Une phrase à jour' }, { avant: '50 €/mois', apres: '55 €/mois' }] });
    assert.deepEqual(r.erreurs, [], JSON.stringify(r.erreurs));
    const rem = r.actions.filter((a) => /^remplacement n°/.test(a.quoi));
    assert.equal(rem.length, 2);
    assert.match(rem[0].avant, /Une ancienne phrase sur la maintenance/); assert.match(rem[0].apres, /Une phrase à jour sur la maintenance/);
    assert.ok(r.actions.some((a) => a.quoi === 'contenu de départ' && a.sha256 === sha));
    assert.ok(r.actions.some((a) => /copie de travail de #60/.test(a.quoi) && /Remplacer l'original/.test(a.methode)), 'sans Rewrite & Republish : copie + bouton');
    assert.equal(W.ecritures, avant, 'simulation : rien écrit');
    // Refus : empreinte changée, nombre d'occurrences faux, code court ou bloc cassé, mauvais mode, contenu + remplacements.
    const msg = async (extra) => (await essai(extra)).erreurs.map((e) => e.message).join('\n');
    assert.match(await msg({ base_sha256: 'a'.repeat(64), remplacements: [{ avant: 'x', apres: 'y' }] }), /la page a changé depuis la lecture/);
    assert.match(await msg({ remplacements: [{ avant: 'maintenance', apres: 'suivi' }] }), /figure 2 fois dans le contenu, 1 annoncée/);
    assert.equal((await essai({ remplacements: [{ avant: 'maintenance', apres: 'suivi', occurrences: 2 }] })).erreurs.length, 0);
    assert.match(await msg({ remplacements: [{ avant: '[/pf_encart]', apres: '' }] }), /code court \[pf_encart\] : 1 ouverture\(s\) pour 0 fermeture/);
    assert.match(await msg({ remplacements: [{ avant: '<!-- /wp:shortcode -->', apres: '' }] }), /blocs déséquilibrés/);
    assert.match(await msg({ remplacements: [{ avant: 'introuvable', apres: 'x' }] }), /figure 0 fois/);
    assert.match(await msg({ mode: 'nouveau', remplacements: [{ avant: 'x', apres: 'y' }] }), /seulement en mode mise_a_jour/);
    assert.match(await msg({ contenu: 'contenu.html', remplacements: [{ avant: 'x', apres: 'y' }] }), /contenu ou remplacements, pas les deux/);
    // Écriture : copie de travail avec le contenu remplacé, original intact.
    r = await essai({ remplacements: [{ avant: 'Une ancienne phrase', apres: 'Une phrase à jour' }] }, false);
    assert.deepEqual(r.erreurs, [], JSON.stringify(r.erreurs));
    assert.equal(r.methode, 'copie_outils');
    assert.equal(W.posts.get(r.id).content, BASE.replace('Une ancienne phrase', 'Une phrase à jour'));
    assert.equal(W.posts.get(60).content.raw, BASE, "l'original n'est pas touché avant « Remplacer l'original »");
  });
});

test('relecture : règles d\'application (unique, hors balises, deux sources pour un fait ou un retrait, champ présent)', () => {
  const champs = { titre: 'Le guide 2025', titre_seo: undefined, meta: 'Une méta.', contenu: '<!-- wp:paragraph --><p>Blender 3.6 gère le mocap. Le guide 2025 est complet.</p><!-- /wp:paragraph --><p class="guide">x</p>' };
  const { champs: c, appliquees, non_appliquees: non } = relecture.appliquer(champs, [
    { type: 'fait', champ: 'contenu', avant: 'Blender 3.6', apres: 'Blender 4.2', sources: ['https://www.blender.org/download/releases/4-2/', 'https://www.blendernation.com/2024/07/16/blender-4-2-lts/'] },
    { type: 'fait', champ: 'contenu', avant: 'gère le mocap', apres: 'gère tout', source: '' },
    { type: 'langue', champ: 'titre', avant: '2025', apres: '2026' },
    { type: 'langue', champ: 'contenu', avant: 'guide', apres: 'Guide' },
    { type: 'langue', champ: 'contenu', avant: 'wp:paragraph', apres: 'wp:heading' },
    { type: 'langue', champ: 'titre_seo', avant: 'x', apres: 'y' },
    { type: 'retrait', champ: 'contenu', avant: 'complet.</p>', apres: 'complet.' },
    { type: 'langue', champ: 'meta', avant: 'Une méta.', apres: 'Une méta corrigée.' },
  ]);
  assert.deepEqual(appliquees.map((x) => x.avant), ['Blender 3.6', '2025', 'Une méta.']);
  const { contestes } = relecture.appliquer(champs, [
    { type: 'fait', champ: 'contenu', avant: 'gère le mocap', apres: 'gère tout', source: '' },
    { type: 'retrait', champ: 'contenu', avant: 'complet.</p>', apres: 'complet.' },
  ]);
  assert.deepEqual(contestes.map((x) => [x.type, x.extrait]), [['fait_conteste', 'gère le mocap'], ['fait_conteste', 'complet.</p>']], 'sans deux sources : signalés, jamais appliqués');
  assert.equal(c.contenu.includes('Blender 4.2 gère le mocap'), true);
  assert.equal(c.titre, 'Le guide 2026'); assert.equal(c.meta, 'Une méta corrigée.');
  const pourquoi = Object.fromEntries(non.map((x) => [x.avant, x.pourquoi]));
  assert.match(pourquoi.guide, /2 fois/);
  assert.match(pourquoi['wp:paragraph'], /balise|présent/);
  assert.match(pourquoi.x, /champ absent/);
});

test('relecture dans prepare_draft : corrections appliquées au brouillon, une seule relecture, échec bloquant, désactivable', opts, async () => {
  await avecBase(async (db) => {
    let appels = 0;
    relecture.definirAppel(async ({ champs }) => {
      appels++;
      assert.ok(champs.contenu.includes('prepare_draft') && champs.titre_seo === 'Essai de brouillon préparé par Claude');
      return {
        corrections: [
          { type: 'langue', champ: 'contenu', avant: 'il sera supprimé après vérification', apres: 'il sera supprimé après la vérification' },
          { type: 'retrait', champ: 'contenu', avant: 'Il montre chaque type de bloc demandé ; ', apres: '', raison: 'invérifiable' },
          { type: 'coherence', champ: 'titre_seo', avant: 'Essai de brouillon', apres: 'Essai du brouillon' },
          { type: 'fait', champ: 'meta', avant: 'galerie', apres: 'galerie photo', source: 'https://exemple.org/source' },
        ],
        signalements: [{ type: 'style', extrait: 'Galerie', remarque: 'titre court' }],
        affirmations: { relevees: 3, confirmees: 1, corrigees: 1, retirees: 1 }, resume: 'deux corrections', modele: 'faux',
      };
    });
    try {
      const d = await nouveauDepot(db, { 'manifeste-wp.json': { ...manifeste(), slug: 'essai-relecture' } });
      const sim = await preparer(db, { depot: d.depot, simulation: true });
      assert.deepEqual(sim.erreurs, [], JSON.stringify(sim.erreurs));
      // Le retrait « invérifiable » et le fait à une seule source deviennent des faits contestés, sans correction.
      assert.equal(sim.relecture.corrections_appliquees.length, 2);
      assert.deepEqual(sim.relecture.signalements.map((x) => x.type), ['style', 'fait_conteste', 'fait_conteste']);
      assert.equal(sim.relecture.faits_contestes, 2);
      assert.ok(sim.avertissements.some((a) => /2 fait\(s\) contesté\(s\)/.test(a.message)));
      assert.ok(sim.avertissements.some((a) => a.source === 'relecture'));
      const ec = await preparer(db, { depot: d.depot, simulation: false });
      assert.equal(appels, 1, 'la simulation et l\'écriture partagent la même relecture');
      assert.equal(ec.relecture.reprise_du_resultat_precedent, true);
      const post = W.posts.get(ec.id);
      assert.ok(post.content.includes('il sera supprimé après la vérification'));
      assert.ok(post.content.includes('Il montre chaque type de bloc demandé'), 'retrait sans deux sources : texte gardé');
      assert.equal(post.outils_yoast.titre, 'Essai du brouillon préparé par Claude');
      assert.doesNotMatch(post.outils_yoast.meta, /galerie photo/, 'fait à une seule source : non corrigé');
      // échec du relecteur : bloqué, rien écrit ; relecture=false : préparé avec un avertissement
      relecture.definirAppel(async () => { throw new Error('API indisponible'); });
      const d2 = await nouveauDepot(db, { 'manifeste-wp.json': { ...manifeste(), slug: 'essai-relecture-2' }, 'contenu.html': fs.readFileSync(path.join(ESSAI, 'contenu.html'), 'utf8') + '\n<!-- wp:paragraph --><p>Autre.</p><!-- /wp:paragraph -->' });
      const avant = W.ecritures;
      const ko = await preparer(db, { depot: d2.depot, simulation: false });
      assert.equal(ko.statut, 'bloqué'); assert.match(ko.erreurs[0].message, /relecture impossible : API indisponible/);
      assert.equal(W.ecritures, avant);
      const sans = await preparer(db, { depot: d2.depot, simulation: true, relecture: false });
      assert.deepEqual(sans.erreurs, []); assert.ok(sans.avertissements.some((a) => /relecture désactivée/.test(a.message)));
    } finally { relecture.definirAppel(relecteurVide); }
  });
});
