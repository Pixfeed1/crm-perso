// prepare_draft : prépare un brouillon WordPress complet à partir d'un dépôt (manifeste-wp.json + contenu
// en blocs + fichiers). Ne publie jamais. simulation=true : tous les contrôles, aucune écriture.
// Relecture complète d'abord (relecture.js) : faits vérifiés sur le web, langue, cohérence ; corrections sûres
// appliquées au texte, le reste signalé (rapport « relecture »). relecture=false pour s'en passer explicitement.
// Seul ce module (backend) écrit dans WordPress, avec l'utilisateur dédié du site (rôle Éditeur).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const depots = require('./depot');
const { client } = require('./wp');
const { relire } = require('./relecture');
const charte = require('../charteService');
const style = require('./controleStyle');
const R = require('./remplacements');

const LIMITE_TITRE_SEO = 60;
const LIMITE_META = 135;
const CHAMPS_GERES = ['title', 'content', 'slug', 'author', 'featured_media', 'meta', 'acf', 'outils_yoast', 'outils_plateformes'];
const HORS_PORTEE = ['status', 'date', 'date_gmt', 'modified', 'modified_gmt', 'id', 'link', 'guid', 'type', 'generated_slug', 'permalink_template', 'password'];
const YOAST = ['titre', 'meta', 'phrase_cle', 'canonique', 'noindex', 'og_titre', 'og_description', 'og_image', 'x_titre', 'x_description', 'x_image', 'schema_page', 'schema_article', 'fil_ariane', 'pilier'];
const RE_MARQUEUR = /\{\{media:([^{}:]+):(id|url)(?::([a-z0-9_-]+))?\}\}/gi;
const longueur = (s) => Array.from(String(s || '')).length;
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
// nom de fichier transmis à WordPress : ASCII sans accents ni espaces (le titre du média garde les accents)
const nomAscii = (f) => path.basename(f).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-+\./g, '.').replace(/^-+|-+$/g, '') || 'fichier';
const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
const UA_LIENS = 'Mozilla/5.0 (compatible; SEO-LinkCheck/1.0; lecture seule, une requete par adresse)';
const DELAI_LIEN_MS = 10000;

/** Adresse d'une plateforme : répond-elle ? { code } (redirections suivies) ou { erreur }. */
async function verifierAdresse(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), DELAI_LIEN_MS);
  try {
    const r = await fetch(url, { redirect: 'follow', signal: ctrl.signal, headers: { 'User-Agent': UA_LIENS, Accept: 'text/html,*/*;q=0.5' } });
    r.body && r.body.cancel().catch(() => {});
    return { code: r.status };
  } catch (e) {
    return { erreur: e.name === 'AbortError' ? `pas de réponse en ${DELAI_LIEN_MS / 1000} s` : (e.cause && e.cause.code) || e.message };
  } finally { clearTimeout(t); }
}

/** Type MIME d'après l'extension, selon la liste des types acceptés par le site (clés « jpg|jpeg|jpe »). */
function mimeDe(nom, types) {
  const ext = path.extname(nom).slice(1).toLowerCase();
  for (const [exts, mime] of Object.entries(types || {})) if (exts.split('|').includes(ext)) return mime;
  return null;
}

async function preparer(db, { depot, simulation = true, creer_etiquettes = false, relecture = true, identite_version: versionParam = null } = {}) {
  const r = { fetched_at: new Date().toISOString(), depot, simulation, actions: [], avertissements: [], erreurs: [] };
  const bloque = (source, message, code = 'bloquant') => r.erreurs.push({ source, code, message });
  const avert = (source, message) => r.avertissements.push({ source, message });
  const action = (x) => r.actions.push(x);
  // Ligne d'en-tête de chaque rapport : Identité <site> v<n> · Contrôles style · Voix · Faits.
  const entete = () => {
    const id = r.identite ? `Identité ${String(r.identite.site).toLowerCase()} v${r.identite.version}` : 'Identité : aucune charte pour ce site';
    const refus = r.erreurs.some((e) => e.code === 'identite_version');
    const n = r.style ? r.style.bloquants + (r.style.rendu && r.style.rendu.statut === 'ÉCHEC' && r.style.rendu.effet === 'bloquant' ? 1 : 0) : 0;
    const style = r.style ? (n ? `ÉCHEC (${n})` : 'OK') : refus ? 'NON FAITS (dépôt refusé : identite_version)' : 'NON FAITS';
    const rl = r.relecture;
    const voix = rl && rl.voix ? rl.voix.statut : 'NON RELUE';
    const faits = rl ? (rl.complete ? 'COMPLET' : 'INCOMPLET') : 'INCOMPLET (relecture non faite)';
    return `${id} · Contrôles style : ${style} · Voix : ${voix} · Faits : ${faits}`;
  };
  const fin = () => ({ entete: entete(), ...r, statut: r.erreurs.length ? 'bloqué' : simulation ? 'simulation : rien écrit' : 'écrit' });

  // ---- dépôt et manifeste ----
  let d, m;
  try { d = await depots.ouvrir(db, depot); } catch (e) { bloque('dépôt', e.message, e.status || 'depot'); return fin(); }
  r.site_id = d.site_id;
  try { m = JSON.parse(fs.readFileSync(d.manifeste, 'utf8')); } catch (e) { bloque('manifeste', `manifeste-wp.json illisible : ${e.message}`); return fin(); }
  const manifesteDepose = JSON.parse(JSON.stringify(m));                         // tel que déposé : empreinte de la relecture
  const fichierDepot = (rel) => depots.resoudre(d.dossier, path.posix.join(d.base, norm(rel)));
  if (m.site_id && Number(m.site_id) !== d.site_id) bloque('manifeste', `site_id ${m.site_id} ≠ site du dépôt (${d.site_id})`);
  const mode = m.mode || 'nouveau';
  if (!['nouveau', 'mise_a_jour'].includes(mode)) bloque('manifeste', `mode « ${m.mode} » : nouveau ou mise_a_jour attendu`);
  if (mode === 'mise_a_jour' && !m.url_origine) bloque('manifeste', 'url_origine obligatoire en mise à jour');
  if (!m.titre) bloque('manifeste', 'titre manquant');
  const parRemplacements = m.remplacements !== undefined;
  if (parRemplacements && mode !== 'mise_a_jour') bloque('manifeste', 'remplacements : seulement en mode mise_a_jour (sur une page publiée)');
  if (parRemplacements && m.contenu) bloque('manifeste', 'contenu ou remplacements, pas les deux');
  if (parRemplacements) for (const e of R.validerManifeste(m)) bloque('remplacements', e);
  if (!m.contenu && !parRemplacements) bloque('manifeste', 'contenu manquant (fichier HTML en blocs, ou remplacements en mise à jour)');
  if (m.statut || m.status || m.date) bloque('manifeste', 'statut et date de publication hors de portée : toujours un brouillon');
  r.mode = mode; r.titre = m.titre;

  // ---- charte de rédaction : le dépôt doit avoir été écrit avec la version en cours (identite_version) ----
  let fiche = null;
  try { fiche = await charte.courante(db, d.site_id); } catch (e) { if (e.code !== '42P01') throw e; }
  if (fiche) {
    const vManif = m.identite_version === undefined || m.identite_version === null || m.identite_version === '' ? null : Number(m.identite_version);
    const vParam = versionParam === undefined || versionParam === null || versionParam === '' ? null : Number(versionParam);
    const donnee = vParam !== null ? vParam : vManif;
    const motif = vParam !== null && vManif !== null && vParam !== vManif ? `identite_version différente dans le manifeste (${vManif}) et en paramètre (${vParam})`
      : donnee === null ? 'identite_version absente (manifeste-wp.json ou paramètre de prepare_draft)'
        : donnee !== fiche.version ? `identite_version ${donnee} : la charte du site est en v${fiche.version}` : null;
    r.identite = { site: fiche.contenu.site.nom || fiche.domain, version: fiche.version };
    if (motif) {
      bloque('charte', `${motif}. Dépôt refusé : relire la charte de rédaction et l'identité du site ci-dessous (champ « charte »), réécrire au besoin, puis déposer avec "identite_version": ${fiche.version}.`, 'identite_version');
      r.charte = charte.pourRedaction(fiche);
      return fin();
    }
    action({ quoi: `charte de rédaction de ${fiche.domain} v${fiche.version}`, identite_version: fiche.version });
  } else {
    avert('charte', `aucune charte de rédaction pour le site ${d.site_id} : identite_version non contrôlée`);
  }

  // ---- site, accès, inventaire ----
  const { rows: s } = await db.pool.query('SELECT domain, wp_base_url, wp_auteur FROM seo_sites WHERE id = $1', [d.site_id]);
  if (!s[0]) { bloque('site', `site ${d.site_id} inconnu du CRM`); return fin(); }
  const base = String(s[0].wp_base_url || `https://${s[0].domain}`).replace(/\/+$/, '');
  let wp, inv;
  try { wp = client(d.site_id, base); } catch (e) { bloque('accès WordPress', e.message, 'config'); return fin(); }
  try { inv = await wp('outils-site/v1/inventaire'); } catch (e) {
    bloque('route de rédaction', e.code === 404 ? 'route outils-site/v1/inventaire absente : poser le mu-plugin (node scripts/installer-mu.js <site_id> <dossier> redaction-site.php, dans mcp_seo/)' : e.message, e.code);
    return fin();
  }

  // ---- type de contenu et schéma REST ----
  const t = (inv.types || []).find((x) => x.type === m.type || x.rest_base === m.type);
  if (!t) { bloque('type', `type « ${m.type} » inconnu (types : ${(inv.types || []).map((x) => x.type).join(', ')})`); return fin(); }
  r.type = t.type;
  const rb = t.rest_base;
  let schema = {};
  try {
    const rs = await wp(`wp/v2/${rb}`, { methode: 'OPTIONS', brut: true });
    schema = ((await rs.json()).schema || {}).properties || {};
  } catch (e) { bloque('schéma REST', e.message); return fin(); }

  // ---- remplacements (mise à jour) : on part du content.raw actuel de la page publiée ----
  let contenuRemplace = null;
  let ancienRemplace = null;                                                      // content.raw de départ (périmètre des contrôles de style)
  if (parRemplacements && !r.erreurs.length && m.url_origine) {
    try {
      const slugOrig = decodeURI(new URL(m.url_origine).pathname).replace(/\/+$/, '').split('/').pop();
      const liste = await wp(`wp/v2/${rb}`, { params: { slug: slugOrig, status: 'publish', context: 'edit', _fields: 'id,link,modified_gmt,content' } });
      const orig = liste.find((x) => x.link.replace(/\/+$/, '') === String(m.url_origine).replace(/\/+$/, ''));
      const base = orig && orig.content && typeof orig.content.raw === 'string' ? orig.content.raw : null;
      if (base === null) bloque('remplacements', `contenu brut de ${m.url_origine} illisible (page publiée de type ${t.type} introuvable)`);
      else {
        const empreinte = R.sha256(base);
        if (empreinte !== String(m.base_sha256).toLowerCase()) {
          bloque('remplacements', `la page a changé depuis la lecture : empreinte actuelle ${empreinte} (modifiée le ${orig.modified_gmt} GMT), base_sha256 annoncée ${m.base_sha256}. Relire avec get_contenu_brut et refaire les remplacements.`);
        } else {
          const res = R.appliquer(base, m.remplacements);
          res.erreurs.forEach((e) => bloque('remplacements', e));
          if (!res.erreurs.length) {
            R.controler(base, res.texte).forEach((e) => bloque('remplacements', e));
            contenuRemplace = res.texte;
            ancienRemplace = base;
            action({ quoi: 'contenu de départ', source: `content.raw actuel de #${orig.id}`, sha256: empreinte, longueur: Array.from(base).length });
            for (const x of res.rapport) action({ quoi: `remplacement n° ${x.n}`, occurrences: x.occurrences, avant: x.avant, apres: x.apres });
            action({ quoi: 'contenu obtenu', longueur: Array.from(res.texte).length, sha256: R.sha256(res.texte) });
          }
        }
      }
    } catch (e) { bloque('remplacements', `lecture du contenu actuel impossible : ${e.message}`); }
  }
  const lireContenu = () => (contenuRemplace !== null ? contenuRemplace : fs.readFileSync(fichierDepot(m.contenu), 'utf8'));

  // ---- auteur : le compte qui signe les articles, jamais l'utilisateur d'accès ----
  const login = s[0].wp_auteur;
  const auteur = login && (inv.auteurs || []).find((a) => a.identifiant === login);
  if (!login) bloque('auteur', "auteur des articles non réglé pour ce site dans le CRM (SEO > sites > Auteur)");
  else if (!auteur) bloque('auteur', `auteur « ${login} » introuvable parmi les comptes qui peuvent rédiger`);
  else if (login === process.env[`WP_API_USER_${d.site_id}`]) bloque('auteur', "l'auteur ne peut pas être le compte d'accès API");

  // ---- champs, taxonomies, métadonnées, ACF ----
  const charge = {};
  for (const [k, v] of Object.entries(m.champs || {})) {
    if (HORS_PORTEE.includes(k)) bloque('champs', `« ${k} » est hors de portée (brouillon, date décidée par vous)`);
    else if (CHAMPS_GERES.includes(k)) bloque('champs', `« ${k} » se règle par sa clé dédiée du manifeste, pas dans champs`);
    else if (!schema[k]) bloque('champs', `« ${k} » n'est pas accepté par l'API pour le type ${t.type}`);
    else charge[k] = v;
  }
  const taxos = Object.fromEntries((inv.taxonomies || []).map((x) => [x.taxonomie, x]));
  for (const [nom, ids] of Object.entries(m.taxonomies || {})) {
    const tx = taxos[nom] || (inv.taxonomies || []).find((x) => x.rest_base === nom);
    if (!tx || !t.taxonomies.includes(tx.taxonomie)) { bloque('taxonomies', `taxonomie « ${nom} » absente du type ${t.type} (${t.taxonomies.join(', ') || 'aucune'})`); continue; }
    const voulus = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number))];
    if (voulus.some((x) => !Number.isInteger(x) || x <= 0)) { bloque('taxonomies', `${nom} : identifiants numériques existants attendus`); continue; }
    // Liste vide = tout décocher. Ne pas interroger WordPress : « include= » vide y vaut « tous les termes ».
    if (!voulus.length) { charge[tx.rest_base] = []; action({ quoi: 'taxonomie', taxonomie: tx.taxonomie, termes: [], vider: true }); continue; }
    try {
      const trouves = await wp(`wp/v2/${tx.rest_base}`, { params: { include: voulus, per_page: 100, _fields: 'id,name' } });
      const absents = voulus.filter((x) => !trouves.some((y) => y.id === x));
      if (absents.length) bloque('taxonomies', `${nom} : identifiant(s) inexistant(s) ${absents.join(', ')}`);
      charge[tx.rest_base] = voulus;
      action({ quoi: 'taxonomie', taxonomie: tx.taxonomie, termes: trouves.map((y) => y.name) });
    } catch (e) { bloque('taxonomies', `${nom} : ${e.message}`); }
  }
  // ---- plateformes « Où regarder » (films, séries, animes) : cases et adresses ensemble ----
  // { "Disney+": "https://…", "Canal+": "" } remplace toute la liste ; {} décoche tout.
  let plateformesApres = null;
  if (m.plateformes !== undefined) {
    const pf = inv.plateformes;
    const cfg = pf && (pf.types || []).find((x) => x.type === t.type);
    const txPf = pf && (inv.taxonomies || []).find((x) => x.taxonomie === pf.taxonomie);
    if (!pf) bloque('plateformes', "le mu-plugin de rédaction du site est trop ancien : le mettre à jour (node scripts/installer-mu.js <site_id> <dossier> redaction-site.php, dans mcp_seo/)");
    else if (!cfg) bloque('plateformes', `le type ${t.type} n'a pas de plateformes (types : ${(pf.types || []).map((x) => x.type).join(', ') || 'aucun'})`);
    else if (!m.plateformes || typeof m.plateformes !== 'object' || Array.isArray(m.plateformes)) bloque('plateformes', 'plateformes : objet { "Nom de la plateforme": "adresse" } attendu ({} pour tout décocher)');
    else if (Object.keys(m.taxonomies || {}).some((k) => k === pf.taxonomie || (txPf && k === txPf.rest_base))) bloque('plateformes', `« ${pf.taxonomie} » se règle par la clé plateformes seulement (cases et adresses ensemble), pas dans taxonomies`);
    else {
      plateformesApres = [];
      const norme = {};
      const aVerifier = [];
      for (const [nom, adresse] of Object.entries(m.plateformes)) {
        const terme = (pf.termes || []).find((x) => x.nom.toLowerCase() === String(nom).toLowerCase() || x.slug === String(nom).toLowerCase());
        if (!terme) { bloque('plateformes', `plateforme inconnue « ${nom} » : aucune case de ce nom (cases : ${(pf.termes || []).map((x) => x.nom).join(', ')})`); continue; }
        const url = String(adresse || '').trim();
        if (url) {
          let ok = false;
          try { ok = ['http:', 'https:'].includes(new URL(url).protocol); } catch { ok = false; }
          if (!ok) { bloque('plateformes', `${terme.nom} : adresse invalide « ${url} »`); continue; }
          aVerifier.push({ terme, url });
        } else avert('plateformes', `${terme.nom} : cochée sans adresse, son logo ne s'affichera pas dans « Où regarder »`);
        norme[terme.nom] = url;
        plateformesApres.push({ nom: terme.nom, url });
      }
      // Chaque adresse doit répondre. 404 / 410 / adresse injoignable : bloquant. Une plateforme qui refuse
      // les robots (403, 429…) : à vérifier à la main, sans bloquer.
      await Promise.all(aVerifier.map(async ({ terme, url }) => {
        const v = await verifierAdresse(url);
        if (v.code && v.code < 400) return;
        if (v.code === 404 || v.code === 410) bloque('plateformes', `${terme.nom} : l'adresse répond ${v.code} (page introuvable) : ${url}`);
        else if (v.erreur && /ENOTFOUND|EAI_AGAIN|ECONNREFUSED/.test(v.erreur)) bloque('plateformes', `${terme.nom} : adresse injoignable (${v.erreur}) : ${url}`);
        else avert('plateformes', `${terme.nom} : l'adresse n'a pas pu être vérifiée (${v.code ? `réponse ${v.code}` : v.erreur}), à ouvrir à la main : ${url}`);
      }));
      if (!cfg.fiches_avec_liens) avert('plateformes', `aucune fiche de type ${t.type} n'a encore d'adresse enregistrée sous ${cfg.cle} : après l'écriture, vérifier sur l'aperçu que « Où regarder » affiche bien les logos`);
      charge.outils_plateformes = norme;
    }
  }
  const aCreer = [];
  if ((m.etiquettes_a_creer || []).length) {
    const txTag = (inv.taxonomies || []).find((x) => x.taxonomie === 'post_tag');
    if (!txTag || !t.taxonomies.includes('post_tag')) bloque('étiquettes', `le type ${t.type} n'a pas d'étiquettes`);
    else for (const nom of m.etiquettes_a_creer) {
      const ex = await wp(`wp/v2/${txTag.rest_base}`, { params: { search: nom, per_page: 20, _fields: 'id,name' } }).catch(() => []);
      const meme = ex.find((y) => String(y.name).toLowerCase() === String(nom).toLowerCase());
      if (meme) { charge[txTag.rest_base] = [...new Set([...(charge[txTag.rest_base] || []), meme.id])]; avert('étiquettes', `« ${nom} » existe déjà (#${meme.id}) : réutilisée`); }
      else if (!creer_etiquettes) avert('étiquettes', `« ${nom} » non créée : creer_etiquettes=false`);
      else { aCreer.push(nom); action({ quoi: 'créer étiquette', nom }); }
    }
  }
  if (m.meta && Object.keys(m.meta).length) {
    const props = (schema.meta && schema.meta.properties) || {};
    for (const k of Object.keys(m.meta)) if (!props[k]) bloque('métadonnées', `« ${k} » n'est pas une métadonnée exposée à l'API pour ${t.type}`);
    charge.meta = m.meta;
  }
  if (m.acf && Object.keys(m.acf).length) {
    if (!schema.acf) bloque('ACF', inv.acf_actif ? `champs ACF non exposés à l'API pour ${t.type} (réglage « Show in REST API » du groupe)` : 'ACF n\'est pas actif sur ce site');
    else {
      const props = schema.acf.properties || {};
      for (const k of Object.keys(m.acf)) if (Object.keys(props).length && !props[k]) bloque('ACF', `champ ACF « ${k} » inconnu pour ${t.type}`);
      charge.acf = m.acf;
    }
  }

  // ---- contrôles de style (charte en base) : périmètre, puis évaluation d'un texte ----
  // Nouveau, ou mise à jour qui remplace tout le contenu : tout l'article est contrôlé. Mise à jour par
  // remplacements : seules les parties que le dépôt écrit bloquent ; les tics de l'ancien texte sont listés.
  const MESURES = ['paragraphes_1_phrase', 'paragraphes_courts', 'rythme', 'phrases_longues'];
  const evaluer = (texte) => {
    const y = m.yoast || {};
    const opts = { titre: m.titre, cle: y.phrase_cle || '', champs: { titre_seo: y.titre, meta: y.meta }, charte: fiche.contenu };
    const complet = style.controler(texte, opts);
    if (!parRemplacements || ancienRemplace === null) return { complet, bloquant: complet.bloquant, avertissement: complet.avertissement, existant: [] };
    const ecrites = style.partiesEcrites(ancienRemplace, texte);
    const ecrit = style.controler(ecrites.join('\n'), opts);
    const nParas = ecrites.filter((u) => /^<p[\s>]/i.test(u)).length;
    const minParas = Number(((fiche.contenu.commun.controles || {}).seuils || {}).mise_a_jour_mesures_min_paragraphes) || 0;
    const bloquant = [], avertissement = [...ecrit.avertissement];
    for (const p of ecrit.bloquant) {
      if (MESURES.includes(p.code) && nParas < minParas) avertissement.push({ ...p, texte: `${p.texte} (mesure sur ${nParas} paragraphe(s) écrit(s), sous le seuil de ${minParas} : non bloquant)` });
      else bloquant.push(p);
    }
    const cleP = (p) => `${p.code}|${p.texte}`;
    const dansEcrit = new Set([...ecrit.bloquant, ...ecrit.avertissement].map(cleP));
    const existant = [...complet.bloquant, ...complet.avertissement].filter((p) => !dansEcrit.has(cleP(p)) && !MESURES.includes(p.code));
    return { complet, ecrit, bloquant, avertissement, existant, parties_ecrites: ecrites.length, paragraphes_ecrits: nParas };
  };
  let styleDepose = null;
  if (fiche && (m.contenu || contenuRemplace !== null)) {
    try { styleDepose = evaluer(lireContenu()); } catch (e) { /* contenu illisible : signalé plus bas */ }
  }

  // ---- relecture complète (un Claude indépendant) : avant tous les contrôles, qui portent sur le texte corrigé ----
  let contenuRelu = null;
  const titreDepose = m.titre;                                                   // repère stable du brouillon, avant relecture
  if (!relecture) avert('relecture', 'relecture désactivée pour cet appel (relecture=false) : faits et langue non vérifiés');
  else if (r.erreurs.length) avert('relecture', 'relecture non lancée tant que les erreurs ci-dessous ne sont pas corrigées');
  else if (m.contenu || contenuRemplace !== null) {
    try {
      const y = m.yoast || {};
      // Repère de l'article pour la relecture incrémentale : url_origine en mise à jour, sinon brouillon visé, slug ou titre.
      const repereArticle = mode === 'mise_a_jour' ? `url:${String(m.url_origine).replace(/[?#].*$/, '').replace(/\/+$/, '')}`
        : m.brouillon_id ? `brouillon:${m.brouillon_id}` : m.slug ? `slug:${m.slug}` : `titre:${titreDepose}`;
      const res = await relire({ db, domaine: s[0].domain, charte: fiche, site_id: d.site_id, depot_id: d.id, repere: repereArticle, manifeste: manifesteDepose, champs: { titre: m.titre, titre_seo: y.titre, meta: y.meta, contenu: lireContenu() } });
      contenuRelu = res.champs.contenu;
      m.titre = res.champs.titre; r.titre = m.titre;
      if (m.yoast && y.titre !== undefined) m.yoast.titre = res.champs.titre_seo;
      if (m.yoast && y.meta !== undefined) m.yoast.meta = res.champs.meta;
      r.relecture = res.rapport;
      action({ quoi: 'relecture', corrections: res.rapport.corrections_appliquees.length, signalements: (res.rapport.signalements || []).length });
      if (!res.rapport.complete) avert('relecture', `relecture INCOMPLÈTE${res.rapport.quota_atteint ? ` : ${res.rapport.quota_atteint}` : ''}${res.rapport.non_verifiees ? ` ; ${res.rapport.non_verifiees.length} affirmation(s) du texte nouveau non vérifiée(s) : voir relecture.non_verifiees` : ''}`);
      if (res.rapport.non_verifiees_ancien_texte) avert('relecture', `${res.rapport.non_verifiees_ancien_texte.length} affirmation(s) de l'ancien texte non vérifiée(s) (recherches gardées pour le texte nouveau ; ne bloque pas) : voir relecture.non_verifiees_ancien_texte`);
      if (res.rapport.faits_contestes) avert('relecture', `${res.rapport.faits_contestes} fait(s) contesté(s) par une seule source (ou introuvables) : rien n'est corrigé, à vérifier (voir relecture.signalements, type fait_conteste)`);
      if (res.rapport.signalements) avert('relecture', `${res.rapport.signalements.length} point(s) signalé(s) sans correction (style, structure, cohérence, faits contestés…) : voir relecture.signalements`);
      if (res.rapport.style && res.rapport.style.statut === 'STYLE À REVOIR') avert('relecture', `style à revoir : ${res.rapport.style.tics.length} tic(s) relevé(s) d'après la charte, avec une proposition avant → après (voir relecture.style ; rien n'est réécrit)`);
      if (res.rapport.voix && res.rapport.voix.statut !== 'OK') avert('relecture', `voix à reprendre${res.rapport.voix.explication ? ` : ${res.rapport.voix.explication}` : ''} (voir relecture.voix : phrases citées, jamais réécrites ; ne bloque pas, Marc décide)`);
      if (res.rapport.corrections_non_appliquees) avert('relecture', `${res.rapport.corrections_non_appliquees.length} correction(s) proposée(s) mais non appliquée(s) : voir relecture.corrections_non_appliquees`);
    } catch (e) { bloque('relecture', `relecture impossible : ${e.message} (relancer, ou relecture=false pour préparer sans relecture)`, e.code || 'relecture'); }
  }

  // ---- Yoast ----
  const yoast = {};
  for (const [k, v] of Object.entries(m.yoast || {})) {
    if (!YOAST.includes(k)) bloque('Yoast', `champ « ${k} » inconnu (${YOAST.join(', ')})`);
    else yoast[k] = v;
  }
  if (yoast.titre && longueur(yoast.titre) > LIMITE_TITRE_SEO) bloque('Yoast', `titre SEO de ${longueur(yoast.titre)} caractères (${LIMITE_TITRE_SEO} au plus)`);
  if (yoast.meta && longueur(yoast.meta) > LIMITE_META) bloque('Yoast', `méta de ${longueur(yoast.meta)} caractères (${LIMITE_META} au plus)`);
  if (Object.keys(m.yoast || {}).length && !inv.yoast_actif) avert('Yoast', "Yoast n'est pas actif : les champs seront enregistrés mais sans effet");

  // ---- fichiers ----
  const styleFichiers = [];                                                       // Claude / Anthropic dans les médias
  const fichiers = new Map();                                                     // chemin relatif -> infos
  const declarer = (f) => {
    const rel = norm(f.fichier);
    if (fichiers.has(rel)) return fichiers.get(rel);
    const x = { fichier: rel, alt: f.alt, legende: f.legende, titre: f.titre, description: f.description };
    fichiers.set(rel, x);
    return x;
  };
  for (const f of m.fichiers || []) { if (!f || !f.fichier) bloque('fichiers', 'entrée sans « fichier »'); else declarer(f); }
  if (m.image_a_la_une) declarer({ fichier: m.image_a_la_une });
  for (const k of ['og_image', 'x_image']) if (yoast[k] && !/^https?:\/\//.test(yoast[k])) declarer({ fichier: yoast[k] });
  const limite = Number(inv.limite_envoi) || 0;
  for (const x of fichiers.values()) {
    try {
      const abs = fichierDepot(x.fichier);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { bloque('fichiers', `${x.fichier} absent du dépôt`); continue; }
      x.abs = abs; x.octets = fs.statSync(abs).size;
      x.mime = mimeDe(x.fichier, inv.types_fichiers);
      if (!x.mime) bloque('fichiers', `${x.fichier} : type de fichier non accepté par le site`);
      if (limite && x.octets > limite) bloque('fichiers', `${x.fichier} : ${(x.octets / 1048576).toFixed(1)} Mo, plus que la limite d'envoi du serveur (${(limite / 1048576).toFixed(1)} Mo)`);
      if (x.mime && x.mime.startsWith('image/')) {
        if (!x.alt || !String(x.alt).trim()) bloque('fichiers', `${x.fichier} : texte alternatif (alt) manquant`);
        if (!x.legende) avert('fichiers', `${x.fichier} : pas de légende`);
      }
      const octets = fs.readFileSync(abs);
      x.sha = sha256(octets);
      if (fiche) {
        const motifs = (fiche.contenu.commun.controles || {}).ia_motifs || [];
        const dansFichier = style.iaDansFichier(octets, motifs);
        if (dansFichier) styleFichiers.push({ code: 'ia_credits', texte: `« ${dansFichier} » dans les métadonnées de ${x.fichier} (XMP, C2PA ou EXIF) : retirer les métadonnées, le crédit est le site` });
        for (const [champ, v] of [['légende', x.legende], ['titre', x.titre], ['description', x.description], ['texte alternatif', x.alt]]) {
          const trouve = v && style.iaDansFichier(String(v), motifs);
          if (trouve) styleFichiers.push({ code: champ === 'texte alternatif' ? 'ia_texte' : 'ia_credits', texte: `« ${trouve} » dans le champ ${champ} de ${x.fichier} : « ${String(v).slice(0, 100)} »` });
        }
      }
      const ex = await wp('outils-site/v1/media-empreinte', { params: { sha: x.sha } });
      if (ex && ex.id) { x.id = ex.id; x.url = ex.url; x.reutilise = true; }
      action({ quoi: x.reutilise ? 'réutiliser le média' : 'téléverser', fichier: x.fichier, ...(x.reutilise ? { id: x.id } : { octets: x.octets, type: x.mime }) });
    } catch (e) { bloque('fichiers', `${x.fichier} : ${e.message}`); }
  }
  if (m.image_a_la_une) action({ quoi: 'image à la une', fichier: norm(m.image_a_la_une) });

  // ---- contenu : marqueurs, puis vérification par le site (blocs, shortcodes, intégrations, images) ----
  let contenu = '';
  try { contenu = contenuRelu !== null ? contenuRelu : (parRemplacements && contenuRemplace === null ? '' : lireContenu()); } catch (e) { bloque('contenu', `${m.contenu} : ${e.message}`); }
  const marqueurs = [...contenu.matchAll(RE_MARQUEUR)];
  for (const mk of marqueurs) if (!fichiers.has(norm(mk[1]))) bloque('marqueurs', `${mk[0]} : fichier non déclaré dans « fichiers »`);
  const restes = (contenu.replace(RE_MARQUEUR, '').match(/\{\{media:[^}]*\}\}/g) || []);
  for (const x of restes) bloque('marqueurs', `${x} : forme attendue {{media:chemin:id}}, {{media:chemin:url}} ou {{media:chemin:url:taille}}`);
  const remplacer = (texte, provisoire) => texte.replace(RE_MARQUEUR, (tout, f, quoi, taille) => {
    const x = fichiers.get(norm(f));
    if (!x) return tout;
    if (quoi === 'id') return String(x.id || 0);
    if (provisoire && !x.url) return `https://exemple.invalid/media/${encodeURI(x.fichier)}`;
    if (taille) {
      const t2 = x.tailles && x.tailles[taille];
      if (!t2 && !provisoire) avert('marqueurs', `${f} : taille « ${taille} » non générée par le site, adresse du fichier d'origine utilisée`);
      return t2 || x.url;
    }
    return x.url;
  });
  if (contenu) {
    try {
      const v = await wp('outils-site/v1/verifier', { methode: 'POST', corps: { contenu: remplacer(contenu, true) } });
      for (const b of v.blocs.inconnus || []) bloque('blocs', `bloc « ${b} » non enregistré sur le site`);
      for (const sc of v.shortcodes.inconnus || []) bloque('shortcodes', `shortcode [${sc}] inconnu du site`);
      for (const e of v.embeds || []) if (!e.fournisseur) avert('intégrations', `${e.url} : WordPress ne sait pas l'intégrer (affichée comme simple lien)`);
      (v.images || []).forEach((im, i) => {
        if (!im.alt) bloque('images', `image n° ${i + 1} du contenu sans texte alternatif (alt)`);
        if (!im.legende) avert('images', `image n° ${i + 1} du contenu sans légende`);
      });
      r.blocs = v.blocs.utilises;
      r.integrations = (v.embeds || []).map((e) => ({ url: e.url, fournisseur: e.fournisseur || 'aucun' }));
    } catch (e) { bloque('vérification du contenu', e.message); }
  }

  // ---- contrôles de style sur le texte final (après les corrections de la relecture) ----
  if (fiche && contenu) {
    const fin2 = evaluer(contenu);
    const effets = ((fiche.contenu.site.controles || {}).effets) || {};
    for (const p of styleFichiers) {
      const e = effets[p.code] || 'bloquant';
      if (e === 'bloquant') fin2.bloquant.push(p); else if (e === 'avertissement') fin2.avertissement.push(p);
    }
    const textes = (l) => l.map((p) => p.texte);
    const avant = styleDepose ? new Set(textes(styleDepose.bloquant)) : new Set();
    const introduits = contenuRelu !== null ? fin2.bloquant.filter((p) => !avant.has(p.texte) && !styleFichiers.includes(p)) : [];
    r.style = {
      statut: fin2.bloquant.length ? 'ÉCHEC' : 'OK', bloquants: fin2.bloquant.length,
      perimetre: parRemplacements ? `parties écrites par le dépôt (${fin2.parties_ecrites || 0}, dont ${fin2.paragraphes_ecrits || 0} paragraphe(s)) ; ancien texte listé sans bloquer` : 'article entier',
      bloquant: textes(fin2.bloquant), avertissement: textes(fin2.avertissement), mesures: fin2.complet.mesures,
      ...(fin2.existant.length ? { ancien_texte_non_bloquant: textes(fin2.existant) } : {}),
      ...(introduits.length ? { introduits_par_la_relecture: textes(introduits) } : {}),
      ...(styleDepose && contenuRelu !== null && styleDepose.bloquant.length !== fin2.bloquant.length ? { avant_relecture: { bloquants: styleDepose.bloquant.length, bloquant: textes(styleDepose.bloquant) } } : {}),
    };
    for (const p of introduits) avert('style', `introduit par une correction de la relecture : ${p.texte}`);
    for (const p of fin2.bloquant) {
      if (simulation) avert('style', `bloquera à l'écriture : ${p.texte}`);
      else bloque('style', p.texte, `style_${p.code}`);
    }
  } else if (fiche && !contenu && !r.erreurs.length) avert('style', 'contenu vide : contrôles de style non faits');

  // ---- cible : même brouillon d'un appel à l'autre ; slug libre ----
  const repere = mode === 'mise_a_jour' ? String(m.url_origine).replace(/[?#].*$/, '').replace(/\/+$/, '') : (m.slug || titreDepose);
  const cle = sha256(`${d.site_id}|${t.type}|${mode}|${repere}`);
  let cibleId = null, original = null;
  const { rows: j } = await db.pool.query(
    'SELECT post_id FROM seo_wp_journal WHERE site_id = $1 AND cle = $2 AND simulation = false AND post_id IS NOT NULL ORDER BY cree_le DESC LIMIT 1', [d.site_id, cle]);
  if (j[0]) {
    const p = await wp(`wp/v2/${rb}/${j[0].post_id}`, { params: { context: 'edit', _fields: 'id,status' } }).catch(() => null);
    if (p && ['draft', 'pending', 'dp-rewrite-republish'].includes(p.status)) cibleId = p.id;
  }
  // Nouveau, brouillon désigné : « brouillon_id » réécrit ce brouillon précis (jamais un contenu publié, planifié
  // ou privé). Son contenu actuel est gardé dans le journal (avant), comme pour toute réécriture.
  if (m.brouillon_id !== undefined && m.brouillon_id !== null && m.brouillon_id !== '') {
    const bid = Number(m.brouillon_id);
    if (mode !== 'nouveau') bloque('brouillon_id', 'brouillon_id : seulement en mode nouveau (en mise à jour, la copie de travail se retrouve par url_origine)');
    else if (!Number.isInteger(bid) || bid <= 0) bloque('brouillon_id', 'brouillon_id : numéro du brouillon attendu');
    else {
      const b = await wp(`wp/v2/${rb}/${bid}`, { params: { context: 'edit', _fields: 'id,status,slug,type' } }).catch((e) => ({ erreur: e }));
      if (!b || b.erreur) bloque('brouillon_id', `brouillon #${bid} introuvable parmi les contenus de type ${t.type}${b && b.erreur ? ` (${b.erreur.message})` : ''}`);
      else if (!['draft', 'pending'].includes(b.status)) bloque('brouillon_id', `#${bid} est « ${b.status} », pas un brouillon : jamais réécrit en mode nouveau (contenu publié : mode mise_a_jour)`);
      else {
        if (cibleId && cibleId !== bid) avert('brouillon_id', `le dépôt précédent de ce manifeste visait #${cibleId} : c'est #${bid}, désigné par brouillon_id, qui est réécrit`);
        cibleId = bid;
        const connu = (await db.pool.query('SELECT 1 FROM seo_wp_journal WHERE site_id = $1 AND simulation = false AND post_id = $2 LIMIT 1', [d.site_id, bid])).rows[0];
        if (!connu) avert('brouillon_id', `brouillon #${bid} créé hors du CRM : son contenu actuel sera gardé dans le journal avant d'être remplacé`);
      }
    }
  }
  if (mode === 'mise_a_jour' && m.url_origine) {
    const slugOrig = decodeURI(new URL(m.url_origine).pathname).replace(/\/+$/, '').split('/').pop();
    const liste = await wp(`wp/v2/${rb}`, { params: { slug: slugOrig, status: 'publish', context: 'edit', _fields: 'id,slug,link,title,content,outils_yoast,outils_plateformes' } }).catch((e) => { bloque('original', e.message); return []; });
    original = liste.find((p) => p.link.replace(/\/+$/, '') === String(m.url_origine).replace(/\/+$/, ''));
    if (!original) bloque('original', `aucun contenu publié de type ${t.type} à l'adresse ${m.url_origine}`);
  }
  const slugVoulu = m.slug ? String(m.slug).toLowerCase() : null;
  if (slugVoulu && (mode === 'nouveau' || (original && slugVoulu !== original.slug))) {
    const pris = await wp(`wp/v2/${rb}`, { params: { slug: slugVoulu, status: 'any', context: 'edit', _fields: 'id,status' } }).catch(() => []);
    let autres = pris.filter((p) => p.id !== cibleId && (!original || p.id !== original.id));
    // Nouveau : le slug appartient à un brouillon non publié que le CRM a lui-même créé sur ce site (dépôt
    // précédent avec un autre titre, sans slug…) : c'est ce brouillon qu'on réécrit, pas un conflit.
    if (mode === 'nouveau' && !cibleId && autres.length) {
      const brouillons = autres.filter((p) => ['draft', 'pending'].includes(p.status)).map((p) => p.id);
      const duCrm = brouillons.length ? (await db.pool.query(
        'SELECT post_id FROM seo_wp_journal WHERE site_id = $1 AND simulation = false AND mode = $2 AND post_id = ANY($3::bigint[]) ORDER BY cree_le DESC LIMIT 1',
        [d.site_id, 'nouveau', brouillons])).rows[0] : null;
      if (duCrm) {
        cibleId = Number(duCrm.post_id);
        autres = autres.filter((p) => p.id !== cibleId);
        avert('slug', `« ${slugVoulu} » est le slug du brouillon #${cibleId}, créé par le CRM et pas encore publié : il est mis à jour`);
      }
    }
    if (autres.length) {
      const a = autres[0];
      const brouillon = ['draft', 'pending'].includes(a.status);
      bloque('slug', `« ${slugVoulu} » déjà pris par le contenu #${a.id} (statut ${a.status || 'inconnu'}${brouillon ? ', brouillon inconnu du journal du CRM' : ''})${brouillon ? ` : pour réécrire ce brouillon, ajouter "brouillon_id": ${a.id} au manifeste` : a.status === 'publish' ? ' : pour modifier ce contenu publié, mode mise_a_jour avec url_origine' : ''}`);
    }
  }
  if (mode === 'nouveau') action({ quoi: cibleId ? `mettre à jour le brouillon #${cibleId}` : 'créer un brouillon', type: t.type, slug: slugVoulu || '(tiré du titre)' });
  else if (original) action({ quoi: cibleId ? `mettre à jour la copie de travail #${cibleId}` : `créer une copie de travail de #${original.id}`, methode: inv.rewrite_republish ? 'Rewrite & Republish (Yoast Duplicate Post)' : "copie de travail + bouton « Remplacer l'original »", nouvelle_adresse: slugVoulu && slugVoulu !== original.slug ? `${slugVoulu} (appliquée à la validation)` : undefined });
  if (Object.keys(yoast).length) action({ quoi: 'champs Yoast', champs: Object.keys(yoast) });
  if (plateformesApres) {
    let avantPf = [];
    if (original) avantPf = original.outils_plateformes || [];
    else if (cibleId) avantPf = ((await wp(`wp/v2/${rb}/${cibleId}`, { params: { context: 'edit', _fields: 'outils_plateformes' } }).catch(() => ({}))).outils_plateformes) || [];
    const lib = (l) => (l.length ? l.map((x) => `${x.nom}${x.url ? ` (${x.url})` : ' (sans adresse)'}`) : ['aucune']);
    action({ quoi: 'plateformes « Où regarder »', avant: lib(avantPf), apres: lib(plateformesApres) });
  }

  r.cle = cle;
  if (r.erreurs.length || simulation) return fin();

  // ================= écriture =================
  try {
    // étiquettes demandées
    if (aCreer.length) {
      const txTag = (inv.taxonomies || []).find((x) => x.taxonomie === 'post_tag');
      for (const nom of aCreer) {
        const e = await wp(`wp/v2/${txTag.rest_base}`, { methode: 'POST', corps: { name: nom } });
        charge[txTag.rest_base] = [...new Set([...(charge[txTag.rest_base] || []), e.id])];
      }
    }
    // médias : téléversés une seule fois (empreinte gardée en métadonnée)
    for (const x of fichiers.values()) {
      if (!x.reutilise) {
        const media = await wp('wp/v2/media', { methode: 'POST', corps: fs.readFileSync(x.abs), entetes: { 'Content-Type': x.mime, 'Content-Disposition': `attachment; filename="${nomAscii(x.fichier)}"` } });
        x.id = media.id;
      }
      const maj = { meta: { outils_sha256: x.sha } };
      if (x.alt !== undefined) maj.alt_text = String(x.alt);
      if (x.legende !== undefined) maj.caption = String(x.legende);
      if (x.titre !== undefined) maj.title = String(x.titre);
      if (x.description !== undefined) maj.description = String(x.description);
      const media = await wp(`wp/v2/media/${x.id}`, { methode: 'POST', corps: maj });
      x.url = media.source_url;
      x.tailles = Object.fromEntries(Object.entries((media.media_details && media.media_details.sizes) || {}).map(([k, v]) => [k, v.source_url]));
    }
    const contenuFinal = remplacer(contenu, false);
    if (m.image_a_la_une) charge.featured_media = fichiers.get(norm(m.image_a_la_une)).id;
    for (const k of ['og_image', 'x_image']) {
      const x = yoast[k] && fichiers.get(norm(yoast[k]));
      if (x) { yoast[k] = x.url; yoast[`${k}_id`] = x.id; }
    }
    const corps = { ...charge, title: m.titre, content: contenuFinal, author: auteur.id, ...(Object.keys(yoast).length ? { outils_yoast: yoast } : {}) };

    let id, methode, avant = null;
    if (mode === 'nouveau') {
      if (cibleId) avant = await wp(`wp/v2/${rb}/${cibleId}`, { params: { context: 'edit', _fields: 'id,slug,title,content,outils_yoast,outils_plateformes,featured_media' } });
      const post = await wp(`wp/v2/${rb}${cibleId ? '/' + cibleId : ''}`, { methode: 'POST', corps: { ...corps, status: 'draft', ...(slugVoulu ? { slug: slugVoulu } : {}) } });
      id = post.id; methode = 'brouillon';
    } else {
      avant = { id: original.id, slug: original.slug, title: original.title, content: { raw: original.content && original.content.raw }, outils_yoast: original.outils_yoast, outils_plateformes: original.outils_plateformes };
      let copie = cibleId;
      if (!copie) {
        const c = await wp('outils-site/v1/copie-de-travail', { methode: 'POST', corps: { original: original.id, ...(slugVoulu ? { slug: slugVoulu } : {}) } });
        copie = c.id; methode = c.methode;
      } else {
        methode = 'copie existante';
        if (slugVoulu) await wp('outils-site/v1/copie-de-travail', { methode: 'POST', corps: { original: original.id, slug: slugVoulu } });
      }
      await wp(`wp/v2/${rb}/${copie}`, { methode: 'POST', corps });
      id = copie;
    }
    const apres = await wp(`wp/v2/${rb}/${id}`, { params: { context: 'edit', _fields: 'id,status,slug,link,title,outils_yoast,outils_plateformes,featured_media' } });
    // Blancs avant la ponctuation dans le rendu du brouillon (codes courts du thème) : contrôlé après écriture.
    let renduEchec = false;
    if (fiche) {
      const e = (((fiche.contenu.site.controles || {}).effets) || {}).blancs_rendu || 'bloquant';
      if (e !== 'inactif') {
        try {
          const rendu = await wp(`wp/v2/${rb}/${id}`, { params: { context: 'edit', _fields: 'content' } });
          const blancs = style.blancsRendu(rendu && rendu.content && rendu.content.rendered);
          r.style = { ...(r.style || {}), rendu: blancs.length ? { statut: 'ÉCHEC', effet: e, paragraphes: blancs.slice(0, 10) } : { statut: 'OK' } };
          if (blancs.length) {
            const msg = `aperçu rendu : blanc avant la ponctuation ou après une apostrophe dans ${blancs.length} paragraphe(s), ex. « ${blancs[0]} » (code court du thème)`;
            if (e === 'bloquant') { bloque('style (rendu)', `${msg} : ne pas publier`, 'style_blancs_rendu'); renduEchec = true; } else avert('style (rendu)', msg);
          }
        } catch (err) { avert('style (rendu)', `aperçu rendu non contrôlé : ${err.message}`); }
      }
    }
    const sortieFichiers = [...fichiers.values()].map((x) => ({ fichier: x.fichier, id: x.id, url: x.url, reutilise: x.reutilise || undefined }));
    const apercu = `${base}/?${t.type === 'page' ? 'page_id' : 'p'}=${id}${['post', 'page'].includes(t.type) ? '' : `&post_type=${t.type}`}&preview=true`;
    await db.pool.query(
      `INSERT INTO seo_wp_journal (site_id, depot_id, cle, mode, simulation, post_id, original_id, type, titre, fichiers, avant, apres, rapport)
       VALUES ($1, $2, $3, $4, false, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [d.site_id, d.id, cle, mode, id, original ? original.id : null, t.type, m.titre, JSON.stringify(sortieFichiers),
        avant ? JSON.stringify(avant) : null, JSON.stringify(apres), JSON.stringify({ entete: entete(), actions: r.actions, avertissements: r.avertissements, style: r.style, voix: r.relecture && r.relecture.voix })]);
    return {
      ...fin(), ...(renduEchec ? { statut: 'écrit, mais rendu en échec (blancs avant la ponctuation) : ne pas publier' } : {}),
      id, statut_wordpress: apres.status, methode, original_id: original ? original.id : undefined,
      lien_apercu: apercu, lien_edition: `${base}/wp-admin/post.php?post=${id}&action=edit`, fichiers: sortieFichiers,
    };
  } catch (e) {
    bloque('écriture', `${e.message} (rien n'est publié ; relancer le même manifeste reprend le même brouillon)`, e.code || 'ecriture');
    return { ...fin(), fichiers: [...fichiers.values()].filter((x) => x.id).map((x) => ({ fichier: x.fichier, id: x.id, url: x.url })) };
  }
}

module.exports = { preparer, LIMITE_TITRE_SEO, LIMITE_META };
