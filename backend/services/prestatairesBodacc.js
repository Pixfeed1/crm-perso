// Agences et prestataires web en difficulté, repérés DIRECTEMENT au BODACC (et plus seulement parmi les prestataires
// crédités sur les sites déjà crawlés), puis leurs clients retrouvés dans leurs pages de références.
//
// - Chaque jour (6 h 37) : annonces BODACC parues depuis le dernier relevé, procédures collectives et radiations.
//   Pour chaque SIREN, le code NAF (annuaire des entreprises, gratuit, mis en cache) : seules les entreprises du web
//   sont gardées (programmation, conseil informatique, portails, agences de communication, design, édition de
//   logiciels). Le liquidateur ou le mandataire est relevé quand l'annonce le donne.
// - Site de l'entreprise : déjà connu (prestataire au même SIREN), sinon cherché d'après son nom (nom.fr, nom.com…)
//   puis confirmé seulement si son SIREN figure sur le site (accueil, mentions légales, CGV) : le nom seul laisse le
//   site « à vérifier » (score de confiance) ou le rejette (autre SIREN lu), sans jamais lire son portefeuille.
// - Clients : sites cités dans une vraie page « Références », « Réalisations », « Portfolio »… de l'agence, ou qui
//   créditent l'agence en retour (« réalisé par »…) ; grands domaines et propres sites de l'agence écartés. Chaque
//   client retenu est analysé par le crawler et rattaché (source et preuve gardées). Les signaux,
//   prospects, campagnes et l'angle d'email « prestataire » s'appliquent ensuite comme aux autres.
// - Mail récapitulatif des nouvelles entreprises du web repérées (avec leurs clients).
// Aucune API d'IA. Les freelances en micro-entreprise ne passent presque jamais au BODACC : ils restent couverts par la
// vérification SIRENE des prestataires crédités sur les sites crawlés.
const axios = require('axios');

const err = (status, message) => Object.assign(new Error(message), { status });
const BODACC_URL = () => process.env.BODACC_API_URL || 'https://bodacc-datadila.opendatasoft.com/api/explore/v2.1/catalog/datasets/annonces-commerciales/records';
// Codes NAF des métiers du web : un prestataire web y est presque toujours.
const NAF_WEB = {
  '62.01Z': 'programmation informatique', '62.02A': 'conseil en systèmes et logiciels', '62.09Z': 'autres activités informatiques',
  '63.11Z': 'traitement de données, hébergement', '63.12Z': 'portails internet', '73.11Z': 'agences de publicité', '73.12Z': 'régie publicitaire',
  '74.10Z': 'design', '58.29C': 'édition de logiciels applicatifs', '70.21Z': 'conseil en relations publiques et communication',
};
const JOURS_MAX = 7;              // rattrapage au plus sur une semaine
const CLIENTS_MAX = 80;           // sites clients analysés par prestataire
const PAGES_MAX = 5;              // pages de références lues par prestataire

// ---------- tables ----------
const prets = new WeakSet();
async function assurerTables(q) {
  if (prets.has(q)) return;
  await require('./prestataireService').assurerTables(q);   // table prestataires d'abord
  await q.query(`
    CREATE TABLE IF NOT EXISTS prestataires_bodacc (
      siren TEXT PRIMARY KEY, nom TEXT, naf TEXT, naf_libelle TEXT, forme TEXT, dirigeant TEXT, ville TEXT, code_postal TEXT,
      famille TEXT, nature TEXT, date_parution DATE, date_jugement DATE, tribunal TEXT, liquidateur TEXT, url TEXT,
      domaine TEXT, domaine_source TEXT, nb_clients INTEGER DEFAULT 0, statut TEXT DEFAULT 'sans_site', erreur TEXT,
      cree_le TIMESTAMPTZ DEFAULT NOW(), maj_le TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS bodacc_jours (jour DATE PRIMARY KEY, annonces INTEGER, web INTEGER, traite_le TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS siren_naf (siren TEXT PRIMARY KEY, naf TEXT, nom TEXT, maj_le TIMESTAMPTZ DEFAULT NOW());
    ALTER TABLE crawl_results ADD COLUMN IF NOT EXISTS prestataire_source TEXT;
    ALTER TABLE crawl_results ADD COLUMN IF NOT EXISTS prestataire_preuve_url TEXT;
    ALTER TABLE prestataires ADD COLUMN IF NOT EXISTS portefeuille_le TIMESTAMPTZ;
    ALTER TABLE crawl_results ADD COLUMN IF NOT EXISTS prestataire_preuve TEXT;
    ALTER TABLE prestataires ADD COLUMN IF NOT EXISTS clients_controles_le TIMESTAMPTZ;
    ALTER TABLE prestataires_bodacc ADD COLUMN IF NOT EXISTS identite_statut TEXT;
    ALTER TABLE prestataires_bodacc ADD COLUMN IF NOT EXISTS identite_confiance INTEGER;
    ALTER TABLE prestataires_bodacc ADD COLUMN IF NOT EXISTS identite JSONB;`);
  prets.add(q);
}

// ---------- BODACC ----------
const json = (v) => { if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const sirenDe = (a) => { const r = [].concat(a.registre || []).map((x) => String(x).replace(/\D/g, '')).find((x) => /^\d{9}$/.test(x)); return r || null; };
// Liquidateur, mandataire ou administrateur judiciaire, tel que l'annonce le donne.
function liquidateur(a) {
  const j = json(a.jugement) || {};
  const t = String(j.complementJugement || j.complement || a.jugement || '').replace(/\s+/g, ' ');
  const m = /(liquidateur(?: judiciaire)?|mandataire judiciaire|administrateur judiciaire)\s*:?\s*((?:Me|Maître|SELARL|SCP|SELAS|SAS)?[^.;]{3,160})/i.exec(t);
  return m ? `${m[1].charAt(0).toUpperCase()}${m[1].slice(1).toLowerCase()} : ${m[2].replace(/\s*,\s*$/, '').trim()}` : null;
}
async function getDefaut(url, params) {
  const r = await require('./prestataireService').getBodacc(url, params);   // refus passagers réessayés
  if (r.status >= 400) throw new Error(`BODACC a répondu ${r.status}`);
  return r.data;
}
async function annoncesDuJour(jour, get = getDefaut) {
  const out = [];
  for (let offset = 0; offset < 10000; offset += 100) {
    const d = await get(BODACC_URL(), { where: `dateparution = date'${jour}' AND (familleavis = "collective" OR familleavis = "radiation")`, order_by: 'id', limit: 100, offset });
    const recs = (d && (d.results || d.records)) || [];
    out.push(...recs.map((x) => x.fields || x));
    if (recs.length < 100) break;
  }
  return out;
}

// ---------- site de l'entreprise ----------
const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const FORMES = new Set(['sarl', 'sas', 'sasu', 'eurl', 'sa', 'sci', 'scop', 'snc', 'selarl', 'ei', 'eirl', 'societe', 'ste', 'en', 'liquidation', 'judiciaire', 'the', 'et', 'de', 'la', 'le', 'les', 'du', 'des']);
const motsNom = (nom) => fold(nom).split(' ').filter((w) => w && !FORMES.has(w));
function domainesCandidats(nom) {
  const m = motsNom(nom);
  if (!m.length || m.join('').length < 3) return [];
  const colle = m.join(''), tiret = m.join('-'), sansAgence = m.filter((w) => w !== 'agence');
  const racines = [...new Set([colle, tiret, sansAgence.join(''), sansAgence.join('-'), m[0] === 'agence' ? null : `agence${colle}`].filter((x) => x && x.length >= 3))];
  return racines.flatMap((r) => [`${r}.fr`, `${r}.com`]).slice(0, 8);
}
// Le site retenu doit porter le SIREN (certain) ou un titre qui reprend le nom (probable).
function choisirSite(lignes, siren, nom) {
  const mots = motsNom(nom).filter((w) => w.length >= 4 && w !== 'agence');
  const vivants = lignes.filter((l) => Number(l.http_status) >= 200 && Number(l.http_status) < 400 && !/^(oui|true)$/i.test(String(l.parked || '')));
  const certain = vivants.find((l) => String(l.siren_site || '').replace(/\D/g, '') === siren);
  if (certain) return { domaine: String(certain.domain).toLowerCase(), source: 'SIREN lu sur le site' };
  const probable = mots.length ? vivants.find((l) => mots.every((w) => fold(l.title).includes(w))) : null;
  return probable ? { domaine: String(probable.domain).toLowerCase(), source: 'nom dans le titre du site' } : null;
}

// ---------- clients : vraie page de références, ou crédit en retour ----------
// Un client n'est retenu que (1) cité dans une vraie page références / réalisations / portfolio / clients (contenu
// principal : en-tête, menus et pied de page retirés), ou (2) s'il crédite l'agence en retour (« réalisé par »,
// « site créé par », « design »… + lien ou nom de l'agence) : la preuve la plus forte, gardée avec la phrase lue.
// Écartés d'office : grands domaines et plateformes, liens d'affiliation, et les propres sites de l'agence (même nom,
// même SIREN lu, même adresse IP, même titulaire du nom de domaine quand il est public).
const MOTS_REFERENCES = /r[ée]f[ée]rences?|r[ée]alisations?|portfolio|projets|nos[- ]?travaux|clients|cas[- ]clients?|cr[ée]ations|works?\b|showcase|ils[- ]nous[- ]font[- ]confiance/i;
const PAS_REFERENCES = /espace[- ]?clients?|mon[- ]?compte|connexion|login|account|support|aide|help|faq|panier|cart|tarifs?|contact|blog|actualit|news|mentions|cgv|cgu|politique|privacy|cookies?/i;
const HOTES_EXCLUS = /(^|\.)(facebook|instagram|linkedin|twitter|x|youtube|youtu|tiktok|pinterest|vimeo|behance|dribbble|google|googleapis|gstatic|googletagmanager|google-analytics|doubleclick|wordpress|wp|w3|schema|cloudflare|jsdelivr|unpkg|jquery|bootstrapcdn|fontawesome|gravatar|apple|microsoft|bing|yahoo|wa|whatsapp|t|bit|goo|maps|calendly|hubspot|mailchimp|sendinblue|brevo|matomo|hotjar|stripe|paypal|shopify|wix|squarespace|webflow|prestashop|woocommerce|elementor|divi|ovh|ovhcloud|o2switch|ionos|gandi|hostinger|github|gitlab|creativecommons|legifrance|cnil|gouv|europa|tripadvisor|pagesjaunes|societe|infogreffe|pappers|trustpilot|avis-verifies|yelp|waze|spotify|deezer|soundcloud|twitch|discord|telegram|messenger|snapchat|reddit|medium|substack|typeform|zoom|teams|skype|dropbox|drive|notion)\.[a-z.]+$/i;
// Grands domaines : navigateurs, GAFAM et grands marchands, raccourcisseurs, musique et vidéo, financement
// participatif, registres officiels, standards et associations internationales, outils de consentement.
const GRANDS_DOMAINES = /(^|\.)(mozilla|firefox|opera|chrome|chromium|brave|vivaldi|safari|amazon|amzn|aws|audible|meta|netflix|samsung|ebay|aliexpress|alibaba|cdiscount|fnac|leboncoin|booking|airbnb|uber|tinyurl|tiny|ow|buff|rebrand|cutt|is|shorturl|rb|lnkd|fb|bandcamp|distrokid|tunecore|cdbaby|itunes|qobuz|tidal|napster|dailymotion|vevo|kickstarter|ulule|kisskissbankbank|patreon|tipeee|gofundme|helloasso|eventbrite|meetup|orias|inpi|sacem|afnor|iso|w3c|ietf|whatwg|owasp|ieee|acm|apache|linuxfoundation|opensource|eff|scrumalliance|scrum|pmi|axelos|agilealliance|isaca|comptia|cisco|oracle|ibm|salesforce|sap|atlassian|slack|zendesk|intercom|cookiebot|tarteaucitron|axeptio|onetrust|recaptcha|hcaptcha|openstreetmap|mapbox|leafletjs|wikidata)\.[a-z.]+$/i;
const AFFILIATION = /[?&](tag|ref|aff|affid|affiliate|partner|partnerid)=|\/(aff|affiliate|affiliation|go|out|recommande)\//i;
const hrefs = (html) => [...String(html || '').matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map((m) => ({ href: m[1].trim(), texte: m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() }));
const hoteNu = (h) => String(h || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
// Contenu principal d'une page : sans en-tête, menus, pied de page ni encarts.
const contenuPrincipal = (html) => String(html || '').replace(/<(header|nav|footer|aside)\b[\s\S]*?<\/\1>/gi, ' ');
async function pageDefaut(url) {
  const r = await axios.get(url, { timeout: 15000, maxContentLength: 3 * 1024 * 1024, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CRM-PixFeed/1.0)' }, validateStatus: () => true, responseType: 'text' });
  return r.status >= 200 && r.status < 400 ? String(r.data || '') : '';
}
/**
 * Sites cités par le site de l'agence : ceux des vraies pages de références (via « page_references ») et ceux du
 * contenu principal de l'accueil (via « accueil » : retenus plus tard seulement s'ils créditent l'agence).
 */
async function clientsCites(domaine, { page = pageDefaut } = {}) {
  const base = `https://${domaine}/`;
  const accueil = await page(base).catch(() => '');
  if (!accueil) return { clients: [], pages: [] };
  const soi = hoteNu(domaine);
  const internes = [];
  for (const l of hrefs(accueil)) {
    let u; try { u = new URL(l.href, base); } catch { continue; }
    if (hoteNu(u.hostname) !== soi || !/^https?:$/.test(u.protocol) || u.pathname.replace(/\/+$/, '') === '') continue;
    let chemin = u.pathname; try { chemin = decodeURIComponent(chemin); } catch { /* tel quel */ }
    const quoi = `${chemin} ${l.texte}`;
    if (MOTS_REFERENCES.test(quoi) && !PAS_REFERENCES.test(quoi) && !internes.includes(u.href)) internes.push(u.href);
  }
  const pages = internes.slice(0, PAGES_MAX);
  const vus = new Map();
  const relire = (html, url, via) => {
    for (const l of hrefs(contenuPrincipal(html))) {
      if (AFFILIATION.test(l.href)) continue;
      let u; try { u = new URL(l.href, url); } catch { continue; }
      if (!/^https?:$/.test(u.protocol)) continue;
      const h = hoteNu(u.hostname);
      if (!h.includes('.') || h === soi || h.endsWith(`.${soi}`) || horsPortefeuille(h) || /^\d+\.\d+\.\d+\.\d+$/.test(h)) continue;
      if (!vus.has(h)) vus.set(h, { domaine: h, source: url, via });
    }
  };
  for (const p of pages) relire(await page(p).catch(() => ''), p, 'page_references');
  relire(accueil, base, 'accueil');
  return { clients: [...vus.values()].slice(0, CLIENTS_MAX), pages: [base, ...pages] };
}

// ---------- faux clients : institutions et plateformes ----------
// Jamais un site client : institutions (universités, .gouv, organismes de recherche) et plateformes (annuaires,
// avis, constructeurs de sites, banques d'images, thèmes…).
const PLATEFORMES = /(^|\.)(sortlist|trustindex|zyro|orcid|freepik|themeisle|themeforest|envato|codecanyon|templatemonster|elegantthemes|wpengine|wordpress|canva|unsplash|pexels|pixabay|shutterstock|adobe|figma|malt|codeur|clutch|goodfirms|designrush|awwwards|cssdesignawards|trustpilot|avis-verifies|linktr|linktree|researchgate|academia|arxiv|doi|semanticscholar|wikipedia|wikimedia|archive|issuu|slideshare|scribd|blogspot|over-blog|jimdo|weebly|webnode|site123|strikingly|godaddy|framer|carrd|airtable|jotform|tally|zapier|sumup|payplug|alma|klarna|stackoverflow|npmjs|bitbucket)\.[a-z.]+$/i;
const INSTITUTIONS = /\.gouv\.fr$|\.gov(\.[a-z]{2})?$|\.edu(\.[a-z]{2})?$|\.ac\.[a-z]{2}$|\.int$|(^|\.)(univ-[a-z0-9-]+|universite-[a-z0-9-]+|[a-z0-9-]+-univ|u-[a-z]+|unistra|sorbonne-universite|cnrs|inria|inserm|cea|ird|inrae|ifremer|cnes|onera|obspm|iap|cern|eso|nasa|esa|europa|unesco|oecd|who|insee|service-public|legifrance|ameli|caf|francetravail|pole-emploi|urssaf|impots|ademe|bpifrance|hal|theses|persee|cairn)\.[a-z.]+$|(^|\.)ac-[a-z-]+\.fr$/i;
const horsPortefeuille = (h) => PLATEFORMES.test(h) || INSTITUTIONS.test(h) || HOTES_EXCLUS.test(h) || GRANDS_DOMAINES.test(h);

// ---------- propres sites de l'agence ----------
const racineDe = (d) => fold(hoteNu(d).replace(/\.[a-z]{2,}$/, '').replace(/\.(com|co|net|org|gouv)$/, '')).replace(/[^a-z0-9]/g, '');
const GENERIQUES = new Set(['agence', 'digital', 'digitale', 'studio', 'conseil', 'conseils', 'design', 'communication', 'media', 'medias', 'creation', 'creations', 'webdesign',
  'informatique', 'solutions', 'services', 'groupe', 'france', 'consulting', 'marketing', 'graphique', 'graphic', 'numerique', 'technologies', 'technology', 'systems', 'software',
  'interactive', 'production', 'productions', 'images', 'photo', 'video', 'events', 'web', 'tech', 'group', 'online']);
function memeNom(candidat, agence, nom) {
  const rc = racineDe(candidat), ra = racineDe(agence);
  if (ra.length >= 5 && !GENERIQUES.has(ra) && rc.includes(ra)) return `même nom que l'agence (${ra})`;
  for (const w of motsNom(nom || '').filter((m) => m.length >= 5 && !GENERIQUES.has(m))) if (rc.includes(w)) return `nom de l'agence dans le domaine (${w})`;
  return null;
}
// Adresses partagées par des milliers de sites (CDN, constructeurs) : jamais une preuve de propriété commune.
const IP_PARTAGEES = /^(104\.(1[6-9]|2\d|3[01])\.|172\.(6[4-9]|7[01])\.|188\.114\.9[6-9]\.|190\.93\.|141\.101\.|162\.15[89]\.|198\.41\.|151\.101\.|199\.232\.|23\.227\.38\.|185\.199\.|76\.76\.21\.|75\.2\.60\.|99\.83\.|13\.248\.|185\.230\.63\.|198\.185\.159\.|198\.49\.23\.)/;
async function ipDefaut(domaine) {
  const dns = require('dns').promises;
  const r = await Promise.race([dns.lookup(domaine), new Promise((ok) => setTimeout(() => ok(null), 4000))]).catch(() => null);
  return (r && r.address) || null;
}
// Titulaire du nom de domaine (RDAP), seulement s'il est public (souvent masqué) : null sinon.
async function titulaireDefaut(domaine) {
  const r = await axios.get(`https://rdap.org/domain/${encodeURIComponent(domaine)}`, { timeout: 8000, validateStatus: () => true, headers: { 'User-Agent': 'CRM-PixFeed/1.0', Accept: 'application/rdap+json' } }).catch(() => null);
  if (!r || r.status !== 200 || !r.data) return null;
  const titulaire = (r.data.entities || []).find((e) => (e.roles || []).includes('registrant'));
  const v = titulaire && Array.isArray(titulaire.vcardArray) ? titulaire.vcardArray[1] || [] : [];
  const champ = v.find((c) => c[0] === 'org') || v.find((c) => c[0] === 'fn');
  const nom = champ ? String(champ[3] || '').trim() : '';
  if (!nom || /redact|privacy|private|protect|withheld|disclosed|gdpr|statutory|masked|non publi|anonym/i.test(nom)) return null;
  return fold(nom) || null;
}

// Crédit en retour sur la page d'un client : mot de crédit, puis lien vers l'agence ou son nom, dans le pied de page.
const MOTS_CREDIT = /r[ée]alis[ée]e?s?\s+par|site\s+(?:web\s+|internet\s+)?(?:cr[ée]{2}|r[ée]alis[ée]|con[çc]u|d[ée]velopp[ée])\s+par|cr[ée]ation\s*(?:du\s+site|web)?\s*(?:par|:)|con[çc]u\s+par|conception\s*(?:par|:)|design\s*(?:by|par|:)|d[ée]velopp(?:[ée]|ement)\s*(?:par|:)|webdesign\s*(?:par|:)?|site\s+by|made\s+by|built\s+by|powered\s+by/gi;
function creditEnRetour(html, agence, nom) {
  const s = String(html || '');
  const queue = s.slice(-Math.max(Math.floor(s.length / 3), 20000));
  const soi = hoteNu(agence), racine = racineDe(agence), nomF = fold(nom || '');
  MOTS_CREDIT.lastIndex = 0;
  let m;
  while ((m = MOTS_CREDIT.exec(queue))) {
    const bout = queue.slice(m.index, m.index + 300);
    const lien = [...bout.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].some((h) => { try { const x = hoteNu(new URL(h[1], 'https://exemple.invalid/').hostname); return x === soi || x.endsWith(`.${soi}`); } catch { return false; } });
    const lu = texteDe(bout).trim().slice(0, 120);
    const t = fold(lu.slice(0, 90));
    const nomCite = (nomF.length >= 4 && ` ${t} `.includes(` ${nomF} `)) || (racine.length >= 5 && !GENERIQUES.has(racine) && t.replace(/ /g, '').includes(racine));
    if (lien || nomCite) return { phrase: lu, lien };
  }
  return null;
}

/**
 * Tri des sites cités : grands domaines et sites de l'agence écartés ; retenus ceux d'une vraie page de références
 * et ceux qui créditent l'agence en retour (preuve gardée). Chaque écart a sa raison.
 */
async function trierClients(agence, candidats, x) {
  const ecartes = [], liste = [];
  for (const c of candidats) {
    const r = horsPortefeuille(c.domaine) ? 'grand domaine ou plateforme' : memeNom(c.domaine, agence.domaine, agence.nom);
    if (r) ecartes.push({ domaine: c.domaine, raison: r }); else liste.push(c);
  }
  const lignes = liste.length ? await x.detect(liste.map((c) => c.domaine)).catch(() => []) : [];
  const parDomaine = new Map(lignes.map((l) => [hoteNu(l.domain), l]));
  const soi = hoteNu(agence.domaine);
  let ipAgence, titulaireAgence;
  const retenus = [];
  for (const c of liste) {
    const l = parDomaine.get(c.domaine);
    if (!l || Number(l.http_status) === 0) { ecartes.push({ domaine: c.domaine, raison: 'site injoignable' }); continue; }
    if (agence.siren && String(l.siren_site || '').replace(/\D/g, '') === agence.siren) { ecartes.push({ domaine: c.domaine, raison: `site de l'agence : même SIREN (${agence.siren})` }); continue; }
    if (ipAgence === undefined) ipAgence = await x.ip(soi).catch(() => null);
    if (ipAgence && !IP_PARTAGEES.test(ipAgence) && (await x.ip(c.domaine).catch(() => null)) === ipAgence) { ecartes.push({ domaine: c.domaine, raison: `site de l'agence : même adresse IP (${ipAgence})` }); continue; }
    if (titulaireAgence === undefined) titulaireAgence = await x.titulaire(soi).catch(() => null);
    if (titulaireAgence && (await x.titulaire(c.domaine).catch(() => null)) === titulaireAgence) { ecartes.push({ domaine: c.domaine, raison: 'site de l\'agence : même titulaire du nom de domaine' }); continue; }
    let credit = null;
    const credite = hoteNu(l.prestataire);
    if (credite && (credite === soi || credite.endsWith(`.${soi}`))) credit = { phrase: `lien de crédit vers ${soi} en pied de page` };
    else if (c.via === 'accueil') credit = creditEnRetour(await x.page(`https://${c.domaine}/`).catch(() => ''), soi, agence.nom);
    if (credit) retenus.push({ ...c, trouve_par: 'credit_en_retour', preuve: credit.phrase, preuve_url: `https://${c.domaine}/`, ligne: l });
    else if (c.via === 'page_references') retenus.push({ ...c, trouve_par: 'page_references', preuve: null, preuve_url: c.source, ligne: l });
    else ecartes.push({ domaine: c.domaine, raison: 'cité hors page de références, sans crédit en retour' });
  }
  return { retenus, ecartes };
}

// ---------- identité d'un site trouvé par le nom ----------
// Le nom seul ne confirme jamais : le SIREN de l'annonce doit être lu sur le site (accueil et pied de page, mentions
// légales, CGV, CGU). Lu : « confirme ». Un autre SIREN lu : « rejete » (homonyme). Aucun : « a_verifier ».
// Hors SIREN, un score de confiance (0 à 70) sert à trier, jamais à confirmer.
const texteDe = (html) => String(html || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ');
const MOTS_FR = /\b(le|la|les|des|et|est|pour|vous|nous|une|sur|avec|dans|qui|votre|notre|accueil|mentions)\b/gi;
const CP_FR = /\b(?:0[1-9]|[1-8]\d|9[0-5]|97[1-6])\d{3}\b/;
const MOTS_EN = /\b(the|and|for|you|with|our|is|are|of|to|your|home|about|contact us)\b/gi;
const PAGES_LEGALES = /mentions|l[ée]gal|cgv|cgu|conditions[- _]g[ée]n[ée]rales|conditions[- _]d|imprint|impressum|terms/i;
const SIREN_CONTEXTE = /siren|siret|rcs|r\.\s?c\.\s?s|registre du commerce|immatricul|tva|identification/i;
const HEBERGEUR_CONTEXTE = /h[ée]berg|hosting|hosted|ovh|o2switch|ionos|gandi|hostinger|infomaniak|planethoster|lws|scaleway|online sas|amazon web|google cloud|microsoft|cloudflare|wix|shopify|squarespace|webflow|r[ée]alis[ée]e?\s+par|con[çc]u\s+par|cr[ée]{2}\s+par|d[ée]velopp[ée]\s+par/i;
const NUMEROS = /(?<!\d)(\d{3})[\s.]?(\d{3})[\s.]?(\d{3})(?:[\s.]?(\d{5}))?(?!\d)/g;
const TVA_FR = /\bFR\s?[0-9A-Z]{2}\s?(\d{3})\s?(\d{3})\s?(\d{3})(?!\d)/gi;
/** Numéros lus dans un texte : le SIREN attendu est-il là, et quels autres SIREN (contexte « SIREN, RCS, TVA… »). */
function sirensLus(texte, attendu) {
  const t = String(texte || '');
  const { sirenValide } = require('./sireneEnrich');
  let trouve = false;
  const autres = new Set();
  for (const re of [NUMEROS, TVA_FR]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(t))) {
      const s = `${m[1]}${m[2]}${m[3]}`;
      if (attendu && s === attendu) { trouve = true; continue; }
      const avant = t.slice(Math.max(0, m.index - 80), m.index);
      if (re === TVA_FR || SIREN_CONTEXTE.test(avant)) {
        if (sirenValide(s) && !HEBERGEUR_CONTEXTE.test(t.slice(Math.max(0, m.index - 160), m.index))) autres.add(s);
      }
    }
  }
  return { trouve, autres: [...autres] };
}
// Numéros déclarés dans les données structurées (JSON-LD : taxID, vatID, identifier…), retirées du texte lu.
function sirensStructures(html, attendu) {
  const t = [...String(html || '').matchAll(/"(?:taxID|vatID|identifier|siren|siret|leiCode)"\s*:\s*"([^"]{9,30})"/gi)].map((m) => m[1]).join(' · SIREN ');
  return t ? sirensLus(`SIREN ${t}`, attendu) : { trouve: false, autres: [] };
}
// Pages légales listées dans le plan du site (sitemap.xml, sitemap d'index suivi sur 3 sous-plans au plus).
async function pagesDuPlan(base, hote, x) {
  const locs = (xml) => [...String(xml || '').matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&'));
  let xml = await x.page(`${base}sitemap.xml`).catch(() => '');
  if (!/<(urlset|sitemapindex)\b/i.test(xml)) xml = await x.page(`${base}wp-sitemap.xml`).catch(() => '');
  if (!/<(urlset|sitemapindex)\b/i.test(xml)) return [];
  let urls = locs(xml);
  if (/<sitemapindex\b/i.test(xml)) {
    const sous = urls.sort((a, b) => Number(/page/i.test(b)) - Number(/page/i.test(a))).slice(0, 3);
    urls = [];
    for (const u of sous) urls.push(...locs(await x.page(u).catch(() => '')));
  }
  return urls.filter((u) => { try { const v = new URL(u); return hoteNu(v.hostname) === hote && PAGES_LEGALES.test(decodeURIComponent(v.pathname)); } catch { return false; } });
}
// Page construite par JavaScript (texte presque vide, application) : à afficher dans Chrome pour la lire.
const pageScript = (html) => !!html && (texteDe(html).trim().length < 400 || /<noscript|__NEXT_DATA__|__NUXT__|id=["'](root|app|__nuxt)["']|ng-version/i.test(html));
// Chrome du serveur (celui des PDF), bac à sable actif : la page est affichée, images et médias bloqués.
let renduSignale = false;
async function renduDefaut(url) {
  const chrome = require('./pdfService').getChromePath ? require('./pdfService').getChromePath() : null;
  if (!chrome) return '';
  const navigateur = await require('puppeteer-core').launch({ executablePath: chrome, headless: true, args: ['--disable-dev-shm-usage', '--disable-gpu', '--no-first-run'] })
    .catch((e) => { if (!renduSignale) { renduSignale = true; console.error('[Prestataires BODACC] Chrome (bac à sable) indisponible, pages construites en JavaScript non lues :', String(e.message).split('\n')[0]); } return null; });
  if (!navigateur) return '';
  try {
    const page = await navigateur.newPage();
    await page.setRequestInterception(true);
    page.on('request', (r) => (['image', 'media', 'font'].includes(r.resourceType()) ? r.abort() : r.continue()));
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 25000 });
    return await page.content();
  } catch { return ''; } finally { await navigateur.close().catch(() => {}); }
}

// Registre (annuaire des entreprises) : adresse du siège et dirigeant écrits sur le site ?
const echapper = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function lireRegistre(t, registre) {
  if (!registre) return { adresse: null, personne: null };
  const cp = String(registre.code_postal || '').replace(/\D/g, '');
  const voie = fold(registre.voie_libelle || '');
  const num = String(registre.voie_numero || '').replace(/\D/g, '');
  let adresse = null;
  if (cp.length === 5 && new RegExp(`\\b${cp}\\b`).test(t) && voie.length >= 4) {
    const re = num ? new RegExp(`\\b${num}\\b(?: [a-z]+){0,3} ${echapper(voie)}\\b`) : (voie.length >= 8 ? new RegExp(`\\b${echapper(voie)}\\b`) : null);
    if (re && re.test(t)) adresse = `${num ? `${num} ` : ''}${registre.voie_libelle.toLowerCase()}, ${cp}`;
  }
  // Dirigeant (personne physique), ou l'entrepreneur lui-même (entreprise individuelle : son nom est la raison sociale).
  const paires = [];
  if (registre.dirigeant_nom && registre.dirigeant_prenom) paires.push([fold(registre.dirigeant_prenom), fold(registre.dirigeant_nom)]);
  if (/^1/.test(String(registre.nature_juridique || ''))) {
    const mots = fold(String(registre.raison_sociale || '').replace(/\(.*?\)/g, '')).split(' ').filter(Boolean);
    if (mots.length >= 2) paires.push([mots[0], mots.slice(1).join(' ')], [mots[mots.length - 1], mots.slice(0, -1).join(' ')]);
  }
  let personne = null;
  for (const [p, n] of paires) {
    if (!p || n.length < 2) continue;
    if (` ${t} `.includes(` ${p} ${n} `) || ` ${t} `.includes(` ${n} ${p} `)) { personne = `${p} ${n}`; break; }
  }
  return { adresse, personne };
}

/**
 * Identité d'un site trouvé par le nom. Pages lues : accueil, liens légaux, sinon plan du site, sinon adresses
 * courantes ; une page construite par JavaScript est affichée dans Chrome (une par site). Statuts :
 * - confirme : SIREN de l'annonce lu (texte ou données structurées) ;
 * - confirme_registre : sans SIREN, adresse du siège ET dirigeant (ou entrepreneur) lus sur le site ;
 * - rejete : autre SIREN lu, ou rejet automatique (ni en français ni d'adresse en France, rien du registre) ;
 * - a_verifier : le reste, avec une confiance 0-70.
 */
async function verifierIdentite({ domaine, siren, nom, code_postal: cp = null, ville = null, registre = null }, x) {
  const base = `https://${domaine}/`;
  const hote = hoteNu(domaine);
  const accueil = await x.page(base).catch(() => '');
  const legales = [];
  for (const l of hrefs(accueil)) {
    let u; try { u = new URL(l.href, base); } catch { continue; }
    if (hoteNu(u.hostname) === hote && u.href !== base && PAGES_LEGALES.test(`${u.pathname} ${l.texte}`) && !legales.includes(u.href)) legales.push(u.href);
  }
  const lues = [{ url: base, html: accueil }];
  for (const u of legales.slice(0, 3)) lues.push({ url: u, html: await x.page(u).catch(() => '') });
  let source = legales.length ? 'lien' : null;
  if (accueil && !lues.slice(1).some((p) => p.html)) {
    const plan = (await pagesDuPlan(base, hote, x).catch(() => [])).filter((u) => !legales.includes(u)).slice(0, 2);
    for (const u of plan) lues.push({ url: u, html: await x.page(u).catch(() => '') });
    if (plan.length) source = 'plan du site';
  }
  if (accueil && !lues.slice(1).some((p) => p.html)) {
    for (const chemin of ['mentions-legales', 'mentions-legales/', 'legal', 'cgv']) {
      const html = await x.page(`${base}${chemin}`).catch(() => '');
      if (html && html !== accueil) { lues.push({ url: `${base}${chemin}`, html }); source = 'adresse courante'; break; }
    }
  }
  let sirenPage = null;
  const autres = new Set();
  const lire = (p) => {
    for (const r of [sirensLus(texteDe(p.html), siren), sirensStructures(p.html, siren)]) {
      if (r.trouve && !sirenPage) sirenPage = p.url;
      r.autres.forEach((s) => autres.add(s));
    }
  };
  lues.forEach(lire);
  // Rien lu : la page légale (sinon l'accueil) est peut-être construite par JavaScript → affichée dans Chrome.
  if (!sirenPage && !autres.size && x.rendu) {
    const cible = lues.slice(1).find((p) => p.html && pageScript(p.html)) || (pageScript(accueil) ? lues[0] : null);
    if (cible) {
      const html = await x.rendu(cible.url).catch(() => '');
      if (html) { const p = { url: cible.url, html, rendu: true }; lues.push(p); lire(p); }
    }
  }
  const pageLegale = lues.slice(1).find((p) => p.html) || null;
  const texte = texteDe(lues.map((p) => p.html).join(' ')), t = fold(texte);
  const fr = (texte.match(MOTS_FR) || []).length, en = (texte.match(MOTS_EN) || []).length;
  const francais = /<html[^>]*\blang\s*=\s*["']?fr/i.test(accueil) || (fr >= 15 && fr > en * 1.5);
  const adresseFrance = CP_FR.test(texte) && /\bfrance\b|\+33|\b0[1-9](?:[ .]?\d{2}){4}\b/i.test(texte);
  const reg = lireRegistre(t, registre);
  const indices = [];
  let score = 0;
  const cpN = String(cp || '').replace(/\D/g, '');
  if (cpN.length === 5 && new RegExp(`\\b${cpN}\\b`).test(texte)) { indices.push(`code postal de l'annonce (${cpN})`); score += 35; }
  else if (ville && fold(ville).length >= 3 && new RegExp(`\\b${fold(ville)}\\b`).test(t)) { indices.push(`ville de l'annonce (${ville})`); score += 35; }
  if (/\.fr$/i.test(domaine)) { indices.push('domaine .fr'); score += 20; }
  else if (/\.com$/i.test(domaine) && francais) { indices.push('.com francophone'); score += 10; }
  if (francais) { indices.push('site en français'); score += 15; }
  const nomExact = fold(nom);
  if (nomExact.length >= 4 && ` ${t} `.includes(` ${nomExact} `)) { indices.push('raison sociale exacte'); score += 10; }
  if (pageLegale) { indices.push('page de mentions légales ou CGV'); score += 10; }
  if (reg.adresse) { indices.push(`adresse du siège (${reg.adresse})`); score += 20; }
  if (reg.personne) { indices.push(`dirigeant nommé (${reg.personne})`); score += 20; }
  let statut = sirenPage ? 'confirme' : autres.size ? 'rejete' : reg.adresse && reg.personne ? 'confirme_registre' : 'a_verifier';
  let motif = null;
  // Jamais pour une page vide ou construite en JavaScript qu'on n'a pas pu afficher : la langue n'y est pas lisible.
  const coquille = /<noscript|__NEXT_DATA__|__NUXT__|id=["'](root|app|__nuxt)["']|ng-version/i.test(accueil);
  const langueDeclaree = /<html[^>]*\blang\s*=\s*["']?[a-z]{2}/i.test(accueil);
  const lisible = !!accueil && (texte.trim().length >= 80 || langueDeclaree) && (!coquille || lues.some((p) => p.rendu));
  // Jamais pour un .fr : le domaine lui-même est un signal français.
  if (statut === 'a_verifier' && lisible && !/\.fr$/i.test(domaine) && !francais && !adresseFrance && !reg.adresse && !reg.personne) {
    statut = 'rejete';
    motif = 'rejet automatique : domaine non .fr, site ni en français ni avec une adresse en France, sans l\'adresse ni le dirigeant du registre';
  }
  return {
    statut, confiance: statut === 'confirme' ? 100 : statut === 'confirme_registre' ? 90 : statut === 'rejete' ? 0 : Math.min(70, score),
    par: statut === 'confirme' || (statut === 'rejete' && !motif) ? 'site' : statut === 'confirme_registre' ? 'registre' : motif ? 'auto' : null, motif,
    siren_lu: sirenPage ? siren : ([...autres][0] || null), siren_page: sirenPage, autres_siren: [...autres],
    registre: reg.adresse || reg.personne ? { adresse: reg.adresse, dirigeant: reg.personne } : null,
    indices, pages_lues: lues.filter((p) => p.html).map((p) => p.url), page_legale_trouvee_par: pageLegale ? source : null,
    rendu_chrome: lues.some((p) => p.rendu), lu: !!accueil,
  };
}
function texteIdentite(r) {
  if (r.statut === 'confirme') return `SIREN lu sur le site${r.siren_page ? ` (${r.siren_page})` : ''}`;
  if (r.statut === 'confirme_registre') return `adresse du siège et dirigeant lus sur le site (${r.registre.adresse} ; ${r.registre.dirigeant}), SIREN absent`;
  if (r.statut === 'confirme_manuel') return `confirmé à la main${r.auteur ? ` par ${r.auteur}` : ''}${r.motif ? ` : ${r.motif}` : ''}`;
  if (r.statut === 'rejete') return r.motif ? (r.par === 'manuel' ? `rejeté à la main${r.auteur ? ` par ${r.auteur}` : ''} : ${r.motif}` : r.motif) : `autre SIREN lu sur le site (${(r.autres_siren || []).join(', ')}) : homonyme`;
  return `SIREN absent du site${r.lu ? '' : ' (site illisible)'}, confiance ${r.confiance}/100${r.indices.length ? ` : ${r.indices.join(', ')}` : ''}`;
}
const confirmeParCrawler = (siren, domaine) => ({ statut: 'confirme', confiance: 100, par: 'site', siren_lu: siren, siren_page: `https://${domaine}/`, autres_siren: [], indices: [], pages_lues: [], lu: true });
// Données du registre utiles à la reconnaissance du site (fiche de l'annuaire des entreprises).
const registreDe = (e) => (e && e.found !== false ? { code_postal: e.code_postal, voie_numero: e.voie_numero, voie_libelle: e.voie_libelle, dirigeant_nom: e.dirigeant_nom, dirigeant_prenom: e.dirigeant_prenom, raison_sociale: e.raison_sociale, nature_juridique: e.nature_juridique } : null);

// Clients rattachés depuis le site d'un prestataire : détachés (homonyme, ou faux client). Rien n'est supprimé.
const SOURCES_AGENCE = ['références du prestataire', 'crédit en retour'];
async function detacher(db, ids) {
  if (!ids.length) return 0;
  await db.pool.query('UPDATE leads SET prestataire = NULL WHERE crawl_result_id = ANY($1::int[])', [ids]).catch(() => {});
  const r = await db.pool.query('UPDATE crawl_results SET prestataire = NULL, prestataire_source = NULL, prestataire_preuve_url = NULL, prestataire_preuve = NULL WHERE id = ANY($1::int[])', [ids]);
  return r.rowCount;
}
const clientsRattaches = async (db, domaine) => (await db.pool.query("SELECT id, domain FROM crawl_results WHERE LOWER(REGEXP_REPLACE(prestataire, '^www\\.', '')) = $1 AND prestataire_source = ANY($2::text[])", [domaine, SOURCES_AGENCE])).rows;

// Site non confirmé : « a_verifier » (SIREN absent) ou « homonyme » (autre SIREN lu), gravité 0, hors liste par
// défaut, jamais cité, raison dans les preuves, clients détachés. Seulement pour un site trouvé par le nom au BODACC :
// un prestataire connu autrement (crawl, mentions légales) n'est jamais touché.
// Sources d'un site trouvé par le nom (jamais par son SIREN) : seules celles-là changent au contrôle d'identité.
const SOURCE_NOM = 'BODACC, site trouvé par le nom';
const SOURCE_REGISTRE = 'registre : adresse du siège et dirigeant sur le site';
const SOURCE_MANUEL = 'décision manuelle';
const SOURCES_NOM = [SOURCE_NOM, SOURCE_REGISTRE, SOURCE_MANUEL];
const IDENTITE_VERSION = 2;   // règles d'identité : 2 = plan du site, Chrome, registre, rejet automatique
async function marquerNonConfirme(db, domaine, idt) {
  const rejete = idt.statut === 'rejete';
  const nature = rejete ? `homonyme : ${texteIdentite(idt)}` : `rattachement à vérifier : ${texteIdentite(idt)}`;
  await db.pool.query(
    `UPDATE prestataires SET statut = $2, gravite = 0, identite_statut = $3, identite_confiance = $4, identite = $5, identite_indices = $6, portefeuille_le = NULL,
       siren_source = $8, identite_version = $9,
       preuves = $7::jsonb || COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(COALESCE(preuves, '[]'::jsonb)) e WHERE e->>'type' NOT IN ('homonyme', 'identite')), '[]'::jsonb)
     WHERE domaine = $1 AND siren_source = ANY($10::text[])`,
    [domaine, rejete ? 'homonyme' : 'a_verifier', idt.statut, idt.confiance, JSON.stringify(idt), texteIdentite(idt),
      JSON.stringify([{ source: 'contrôle d\'identité', type: rejete ? 'homonyme' : 'identite', niveau: 0, date: new Date().toISOString().slice(0, 10), nature }]),
      SOURCE_NOM, IDENTITE_VERSION, SOURCES_NOM]);
  return detacher(db, (await clientsRattaches(db, domaine)).map((r) => r.id));
}
// Site confirmé (SIREN lu ; ou adresse et dirigeant du registre ; ou à la main) : statut d'après les faits du BODACC,
// portefeuille à lire. Seul un SIREN lu rend le fait citable dans un email (source « mentions légales du site »).
async function marquerConfirme(db, domaine, idt) {
  const source = idt.statut === 'confirme' ? 'mentions légales du site' : idt.statut === 'confirme_registre' ? SOURCE_REGISTRE : SOURCE_MANUEL;
  const P = require('./prestataireService');
  const p = (await db.pool.query('SELECT preuves FROM prestataires WHERE domaine = $1', [domaine])).rows[0];
  const faits = ((p && p.preuves) || []).filter((e) => e && !['homonyme', 'identite'].includes(e.type));
  const { gravite, statut } = P.conclure(faits);
  await db.pool.query(
    `UPDATE prestataires SET siren_source = $7, identite_statut = $8, identite_confiance = $9, identite = $2, identite_indices = $3, identite_version = $10,
       statut = $4, gravite = $5, preuves = $6, portefeuille_le = NULL WHERE domaine = $1`,
    [domaine, JSON.stringify(idt), texteIdentite(idt), statut, gravite, JSON.stringify(faits), source, idt.statut, idt.confiance, IDENTITE_VERSION]);
}

/**
 * Données existantes, au démarrage et à chaque relevé :
 * 1) chaque site « trouvé par le nom » au BODACC est recontrôlé (SIREN lu sur le site, sinon à vérifier ou homonyme) ;
 * 2) grands domaines, institutions et plateformes détachés des portefeuilles ;
 * 3) les portefeuilles lus avec les anciennes règles sont relus avec les nouvelles (quelques agences par passage).
 */
async function controlerIdentites(db, deps = {}, { limite = 30, portefeuilles = 10 } = {}) {
  const x = D(deps);
  await assurerTables(db.pool);
  const out = { controles: [], confirmes: [], a_verifier: [], homonymes: [], faux_clients_detaches: 0, portefeuilles_revus: [] };
  const { rows } = await db.pool.query(
    `SELECT p.domaine, p.nom, p.siren, b.nom AS nom_bodacc, b.code_postal, b.ville FROM prestataires p LEFT JOIN prestataires_bodacc b ON b.siren = p.siren
      WHERE p.siren_source = ANY($2::text[]) AND COALESCE(p.identite->>'par', '') <> 'manuel' AND p.ignore_le IS NULL
        AND (COALESCE(p.identite_version, 0) < $3 OR (p.identite->>'par' = 'auto' AND p.domaine ~ '\.fr$'))   -- .fr rejetés avant la règle du 30/11
      ORDER BY p.domaine LIMIT $1`, [limite, SOURCES_NOM, IDENTITE_VERSION]);
  for (const p of rows) {
    const e = p.siren ? await x.parSiren(p.siren).catch(() => null) : null;   // adresse du siège, dirigeant
    if (x.pause) await sleep(x.pause);
    const idt = await verifierIdentite({ domaine: p.domaine, siren: p.siren, nom: p.nom_bodacc || p.nom, code_postal: p.code_postal, ville: p.ville, registre: registreDe(e) }, x);
    const confirme = ['confirme', 'confirme_registre'].includes(idt.statut);
    const bodaccStatut = confirme ? 'site_trouve' : idt.statut === 'rejete' ? 'homonyme' : 'a_verifier';
    if (confirme) { await marquerConfirme(db, p.domaine, idt); out.confirmes.push(p.domaine); }
    else { await marquerNonConfirme(db, p.domaine, idt); (idt.statut === 'rejete' ? out.homonymes : out.a_verifier).push(p.domaine); }
    // Confirmé : portefeuille lu tout de suite (clients retenus comptés) ; sinon aucun client.
    let nb = 0;
    if (confirme) {
      await decouvrirPortefeuille(db, p.domaine, x).catch((er) => console.error('[Prestataires BODACC] portefeuille', p.domaine, ':', er.message));
      nb = (await db.pool.query("SELECT COUNT(*)::int AS n FROM crawl_results WHERE LOWER(REGEXP_REPLACE(prestataire, '^www\\.', '')) = $1", [p.domaine])).rows[0].n;
    }
    if (p.siren) {
      await db.pool.query(
        `UPDATE prestataires_bodacc SET statut = $2, nb_clients = $7, identite_statut = $3, identite_confiance = $4, identite = $5,
           domaine_source = 'nom dans le titre du site ; ' || $6 WHERE siren = $1`,
        [p.siren, confirme && nb ? 'clients_trouves' : bodaccStatut, idt.statut, idt.confiance, JSON.stringify(idt), texteIdentite(idt), nb]);
    }
    out.controles.push({ domaine: p.domaine, statut: idt.statut, confiance: idt.confiance, indices: idt.indices, motif: idt.motif || undefined, registre: idt.registre || undefined });
  }
  const faux = (await db.pool.query('SELECT id, domain FROM crawl_results WHERE prestataire IS NOT NULL AND prestataire_source = ANY($1::text[])', [SOURCES_AGENCE])).rows.filter((r) => horsPortefeuille(hoteNu(r.domain)));
  out.faux_clients_detaches = await detacher(db, faux.map((r) => r.id));
  const anciens = (await db.pool.query(
    `SELECT domaine FROM (SELECT DISTINCT LOWER(REGEXP_REPLACE(r.prestataire, '^www\\.', '')) AS domaine FROM crawl_results r JOIN prestataires p ON p.domaine = LOWER(REGEXP_REPLACE(r.prestataire, '^www\\.', ''))
      WHERE r.prestataire_source = ANY($1::text[]) AND p.clients_controles_le IS NULL) t ORDER BY random() LIMIT $2`, [SOURCES_AGENCE, portefeuilles])).rows;
  for (const a of anciens) out.portefeuilles_revus.push(await decouvrirPortefeuille(db, a.domaine, x).catch((e) => ({ domaine: a.domaine, erreur: e.message })));
  return out;
}

// Rattache les clients retenus au prestataire : ligne de crawl créée (ou complétée), source et preuve gardées.
async function rattacherClients(db, domaine, retenus) {
  if (!retenus.length) return 0;
  const crawl = require('../controllers/crawlController');
  const job = (await db.pool.query("SELECT id FROM crawl_jobs WHERE techno = 'prestataires' ORDER BY id LIMIT 1")).rows[0]
    || (await db.pool.query("INSERT INTO crawl_jobs (techno, nb_sites, statut, phase, message) VALUES ('prestataires', 0, 'done', 'done', 'Sites clients cités par des prestataires en difficulté') RETURNING id")).rows[0];
  let n = 0;
  for (const c of retenus) {
    const source = c.trouve_par === 'credit_en_retour' ? 'crédit en retour' : 'références du prestataire';
    const ex = (await db.pool.query("SELECT id, prestataire, prestataire_source FROM crawl_results WHERE LOWER(REGEXP_REPLACE(domain, '^www\\.', '')) = $1 ORDER BY id DESC LIMIT 1", [c.domaine])).rows[0];
    if (ex) {
      const notre = ex.prestataire && hoteNu(ex.prestataire) === domaine && SOURCES_AGENCE.includes(ex.prestataire_source);
      if (!ex.prestataire || notre) {
        await db.pool.query('UPDATE crawl_results SET prestataire = $2, prestataire_source = $3, prestataire_preuve_url = $4, prestataire_preuve = $5 WHERE id = $1', [ex.id, domaine, source, c.preuve_url || null, c.preuve || null]);
        if (!ex.prestataire) n++;
      }
      continue;
    }
    const l = c.ligne;
    const id = await crawl.insertCrawlResult(db, job.id, crawl.typedResult({ ...l, prestataire: domaine }));
    await db.pool.query('UPDATE crawl_results SET prestataire_source = $2, prestataire_preuve_url = $3, prestataire_preuve = $4, score = COALESCE(score, $5) WHERE id = $1',
      [id, source, c.preuve_url || null, c.preuve || null, require('../utils/prospectScore').prospectScore(crawl.typedResult(l))]);
    n++;
  }
  return n;
}

/**
 * Portefeuille d'un prestataire : ses clients retenus (page de références ou crédit en retour), rattachés ; ceux
 * rattachés avant et qui ne remplissent plus les conditions sont détachés. Jamais pour une identité non confirmée.
 */
async function decouvrirPortefeuille(db, domaine, deps = {}) {
  const x = D(deps);
  await assurerTables(db.pool);
  const p = (await db.pool.query('SELECT domaine, nom, siren, statut, identite_statut FROM prestataires WHERE domaine = $1', [domaine])).rows[0] || { domaine };
  if (p.statut === 'homonyme' || ['a_verifier', 'rejete'].includes(p.identite_statut)) {
    const detaches = await detacher(db, (await clientsRattaches(db, domaine)).map((r) => r.id));
    return { domaine, refuse: 'identité non confirmée : portefeuille non lu', detaches };
  }
  const { clients: candidats, pages } = await clientsCites(domaine, { page: x.page });
  if (!pages.length) return { domaine, erreur: 'site de l\'agence illisible : portefeuille relu plus tard' };   // rien détaché
  const { retenus, ecartes } = await trierClients({ domaine, siren: p.siren || null, nom: p.nom || null }, candidats, x);
  const ajoutes = await rattacherClients(db, domaine, retenus);
  const garder = new Set(retenus.map((c) => c.domaine));
  const detaches = await detacher(db, (await clientsRattaches(db, domaine)).filter((r) => !garder.has(hoteNu(r.domain))).map((r) => r.id));
  await db.pool.query('UPDATE prestataires SET portefeuille_le = NOW(), clients_controles_le = NOW() WHERE domaine = $1', [domaine]);
  return {
    domaine, pages_lues: pages.length, sites_cites: candidats.length, retenus: retenus.map((c) => ({ domaine: c.domaine, trouve_par: c.trouve_par, preuve: c.preuve || c.preuve_url })),
    rattaches: ajoutes, detaches, ecartes,
  };
}

// ---------- relevé quotidien ----------
const D = (deps = {}) => ({
  get: getDefaut, page: pageDefaut, parSiren: require('./sireneEnrich').parSiren,
  detect: (l) => require('./ccProspectorRunner').runDetect(l, { concurrency: 6, timeout: 12 }), ip: ipDefaut, titulaire: titulaireDefaut, rendu: renduDefaut,
  pause: 250, maintenant: () => new Date(), mail: envoyerMail, ...deps,
});
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const jourIso = (d) => new Date(d).toISOString().slice(0, 10);

async function nafDe(db, siren, x) {
  const c = (await db.pool.query("SELECT naf, nom FROM siren_naf WHERE siren = $1 AND maj_le > NOW() - INTERVAL '180 days'", [siren])).rows[0];
  if (c) return { naf: c.naf, cache: true };
  const e = await x.parSiren(siren);
  if (x.pause) await sleep(x.pause);
  if (!e || !e.found) return { naf: null, erreur: (e && e.error) || 'introuvable' };
  await db.pool.query('INSERT INTO siren_naf (siren, naf, nom) VALUES ($1, $2, $3) ON CONFLICT (siren) DO UPDATE SET naf = EXCLUDED.naf, nom = EXCLUDED.nom, maj_le = NOW()', [siren, e.naf || null, e.raison_sociale || null]);
  return { naf: e.naf || null, entreprise: e };
}

/** Une annonce d'une entreprise du web : fiche, site, prestataire, clients. Renvoie la fiche ou null. */
async function traiterAnnonce(db, a, x) {
  const P = require('./prestataireService');
  const siren = sirenDe(a);
  const preuve = P.preuveBodacc(a);
  if (!siren || !preuve || preuve.niveau < 2) return null;
  const n = await nafDe(db, siren, x);
  if (!n.naf || !NAF_WEB[n.naf]) return null;
  const e = n.entreprise || (await x.parSiren(siren).catch(() => null)) || {};
  const deja = (await db.pool.query('SELECT * FROM prestataires_bodacc WHERE siren = $1', [siren])).rows[0];
  const j = json(a.jugement) || {};
  const fiche = {
    siren, nom: e.raison_sociale || a.commercant || null, naf: n.naf, naf_libelle: e.naf_label || NAF_WEB[n.naf], forme: e.nature_juridique || null, dirigeant: e.dirigeant || null,
    ville: e.ville || a.ville || null, code_postal: e.code_postal || a.cp || null, famille: preuve.type, nature: preuve.nature, date_parution: preuve.date || null,
    date_jugement: preuve.date_jugement || j.date || null, tribunal: preuve.tribunal || null, liquidateur: liquidateur(a), url: preuve.url || null,
  };
  await db.pool.query(
    `INSERT INTO prestataires_bodacc (siren, nom, naf, naf_libelle, forme, dirigeant, ville, code_postal, famille, nature, date_parution, date_jugement, tribunal, liquidateur, url)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (siren) DO UPDATE SET famille = EXCLUDED.famille, nature = EXCLUDED.nature, date_parution = EXCLUDED.date_parution, date_jugement = EXCLUDED.date_jugement,
       tribunal = EXCLUDED.tribunal, liquidateur = COALESCE(EXCLUDED.liquidateur, prestataires_bodacc.liquidateur), url = EXCLUDED.url, maj_le = NOW()`,
    [fiche.siren, fiche.nom, fiche.naf, fiche.naf_libelle, fiche.forme, fiche.dirigeant, fiche.ville, fiche.code_postal, fiche.famille, fiche.nature, fiche.date_parution, fiche.date_jugement, fiche.tribunal, fiche.liquidateur, fiche.url]);
  if (deja && deja.domaine) return { ...fiche, domaine: deja.domaine, nb_clients: deja.nb_clients, nouveau: false };
  // Site : prestataire déjà connu à ce SIREN, sinon d'après le nom.
  let site = (await db.pool.query('SELECT domaine, siren_source FROM prestataires WHERE siren = $1 ORDER BY (siren_source = \'mentions légales du site\') DESC LIMIT 1', [siren])).rows[0];
  site = site ? { domaine: site.domaine, source: 'prestataire déjà connu du CRM', certain: site.siren_source === 'mentions légales du site' } : null;
  if (!site && fiche.nom) {
    const cands = domainesCandidats(fiche.nom);
    if (cands.length) site = choisirSite(await x.detect(cands).catch(() => []), siren, fiche.nom);
  }
  if (!site) { await db.pool.query("UPDATE prestataires_bodacc SET statut = 'sans_site' WHERE siren = $1", [siren]); return { ...fiche, nouveau: !deja }; }
  // Identité : SIREN lu sur le site (par le crawler, ou ici dans l'accueil, les mentions légales, les CGV). Le nom
  // seul ne confirme jamais : sinon « a_verifier » (SIREN absent) ou « homonyme » (autre SIREN), sans portefeuille.
  const idt = site.source === 'SIREN lu sur le site' || site.certain ? confirmeParCrawler(siren, site.domaine)
    : await verifierIdentite({ domaine: site.domaine, siren, nom: fiche.nom, code_postal: fiche.code_postal, ville: fiche.ville, registre: registreDe(e) }, x);
  const domaineSource = site.source === 'SIREN lu sur le site' ? site.source : `${site.source} ; ${texteIdentite(idt)}`;
  const majBodacc = (statut, nb, erreur = null) => db.pool.query(
    'UPDATE prestataires_bodacc SET domaine = $2, domaine_source = $3, nb_clients = $4, statut = $5, erreur = $6, identite_statut = $7, identite_confiance = $8, identite = $9, maj_le = NOW() WHERE siren = $1',
    [siren, site.domaine, domaineSource, nb, statut, erreur, idt.statut, idt.confiance, JSON.stringify(idt)]);
  const { gravite, statut } = P.conclure([preuve]);
  if (!['confirme', 'confirme_registre'].includes(idt.statut)) {
    if (site.source !== 'prestataire déjà connu du CRM') {
      await db.pool.query(
        `INSERT INTO prestataires (domaine, nom, siren, siren_source, statut, gravite, preuves, verifie_le) VALUES ($1, $2, $3, 'BODACC, site trouvé par le nom', 'a_verifier', 0, $4, NOW())
         ON CONFLICT (domaine) DO NOTHING`, [site.domaine, fiche.nom, siren, JSON.stringify([preuve])]);
      await marquerNonConfirme(db, site.domaine, idt);
    }
    await majBodacc(idt.statut === 'rejete' ? 'homonyme' : 'a_verifier', 0);
    return { ...fiche, domaine: site.domaine, domaine_source: domaineSource, identite_statut: idt.statut, identite_confiance: idt.confiance, nb_clients: 0, homonyme: idt.statut === 'rejete', nouveau: !deja };
  }
  // Prestataire du signal : même table que ceux crédités sur les sites crawlés (vérification du lundi comprise).
  await db.pool.query(
    `INSERT INTO prestataires (domaine, nom, siren, siren_source, statut, gravite, preuves, verifie_le) VALUES ($1, $2, $3, $7, $4, $5, $6, NOW())
     ON CONFLICT (domaine) DO UPDATE SET siren = COALESCE(prestataires.siren, EXCLUDED.siren), siren_source = COALESCE(prestataires.siren_source, EXCLUDED.siren_source),
       nom = COALESCE(prestataires.nom, EXCLUDED.nom), statut = CASE WHEN EXCLUDED.gravite > prestataires.gravite THEN EXCLUDED.statut ELSE prestataires.statut END,
       gravite = GREATEST(prestataires.gravite, EXCLUDED.gravite), preuves = CASE WHEN EXCLUDED.gravite > prestataires.gravite THEN EXCLUDED.preuves ELSE prestataires.preuves END`,
    [site.domaine, fiche.nom, siren, statut, gravite, JSON.stringify([preuve]), idt.statut === 'confirme' ? 'mentions légales du site' : SOURCE_REGISTRE]);
  await db.pool.query('UPDATE prestataires SET identite_statut = $4, identite_confiance = $5, identite = $2, identite_indices = $3, identite_version = $6 WHERE domaine = $1',
    [site.domaine, JSON.stringify(idt), texteIdentite(idt), idt.statut, idt.confiance, IDENTITE_VERSION]);
  const pf = await decouvrirPortefeuille(db, site.domaine, x).catch((er) => ({ rattaches: 0, erreur: er.message }));
  const nb = (await db.pool.query("SELECT COUNT(*)::int AS n FROM crawl_results WHERE LOWER(REGEXP_REPLACE(prestataire, '^www\\.', '')) = $1", [site.domaine])).rows[0].n;
  await majBodacc(nb ? 'clients_trouves' : 'site_trouve', nb, pf.erreur || null);
  return { ...fiche, domaine: site.domaine, domaine_source: domaineSource, identite_statut: idt.statut, identite_confiance: idt.confiance, nb_clients: nb, nouveau: !deja };
}

/**
 * Décision manuelle sur le site d'une agence trouvée par le nom (bouton de l'onglet, outil trancher_site_agence) :
 * « confirme » : le site est bien le sien → portefeuille lu (jamais cité dans un email : seul un SIREN lu le permet) ;
 * « rejete » : homonyme → clients détachés, hors liste. Gardée (auteur, date, motif) et jamais recontrôlée ensuite.
 * Refusée si l'identité est déjà certaine (SIREN lu sur le site). simulation : aperçu, rien d'écrit.
 */
async function trancher(db, { siren = null, domaine = null, decision, motif = null, auteur = null, simulation = false, attendre = true } = {}, deps = {}) {
  await assurerTables(db.pool);
  if (!['confirme', 'rejete'].includes(decision)) throw err(400, 'decision : confirme ou rejete');
  const b = siren ? (await db.pool.query('SELECT * FROM prestataires_bodacc WHERE siren = $1', [String(siren).replace(/\D/g, '')])).rows[0] : null;
  if (siren && !b) throw err(404, `SIREN ${siren} absent des agences repérées au BODACC`);
  const d = hoteNu((b && b.domaine) || domaine);
  if (!d) throw err(404, 'aucun site rattaché à cette agence');
  const p = (await db.pool.query('SELECT * FROM prestataires WHERE domaine = $1', [d])).rows[0];
  if (!p) throw err(404, `prestataire ${d} inconnu`);
  if (p.siren_source === 'mentions légales du site') throw err(409, `${d} : identité déjà certaine (SIREN lu sur le site), rien à trancher`);
  if (!SOURCES_NOM.includes(p.siren_source)) throw err(409, `${d} : prestataire connu par le crawl (${p.siren_source || 'sans SIREN'}), pas un site trouvé par le nom`);
  const avant = require('./prestataireService').identite(p);
  const idt = { statut: decision === 'confirme' ? 'confirme_manuel' : 'rejete', confiance: decision === 'confirme' ? null : 0, par: 'manuel', motif: motif || null, auteur: auteur || null,
    date: new Date().toISOString(), indices: (p.identite && p.identite.indices) || [], autres_siren: (p.identite && p.identite.autres_siren) || [], lu: true };
  const effet = decision === 'confirme' ? 'portefeuille lu (clients cités dans ses références ou qui le créditent) ; fait jamais cité dans un email (pas de SIREN lu)' : 'clients détachés ; hors liste par défaut ; plus jamais rattaché automatiquement';
  if (simulation) return { simulation: true, domaine: d, siren: p.siren, identite_avant: avant, identite_apres: { statut: idt.statut, par: 'manuel', motif: idt.motif }, effet };
  const sirenP = p.siren || (b && b.siren);
  if (decision === 'confirme') {
    await marquerConfirme(db, d, idt);
    if (sirenP) await db.pool.query("UPDATE prestataires_bodacc SET statut = 'site_trouve', identite_statut = $2, identite_confiance = NULL, identite = $3, domaine_source = 'nom dans le titre du site ; ' || $4 WHERE siren = $1", [sirenP, idt.statut, JSON.stringify(idt), texteIdentite(idt)]);
    const lire = async () => {
      const pf = await decouvrirPortefeuille(db, d, deps);
      const nb = (await db.pool.query("SELECT COUNT(*)::int AS n FROM crawl_results WHERE LOWER(REGEXP_REPLACE(prestataire, '^www\\.', '')) = $1", [d])).rows[0].n;
      if (sirenP) await db.pool.query('UPDATE prestataires_bodacc SET nb_clients = $2, statut = $3 WHERE siren = $1', [sirenP, nb, nb ? 'clients_trouves' : 'site_trouve']);
      return { ...pf, sites_clients: nb };
    };
    if (!attendre) { lire().catch((e) => console.error('[Prestataires BODACC] portefeuille', d, ':', e.message)); return { domaine: d, siren: sirenP, identite: idt.statut, effet, portefeuille: 'lecture en cours' }; }
    const pf = await lire();
    return { domaine: d, siren: sirenP, identite: idt.statut, effet, portefeuille: { retenus: pf.retenus || [], ecartes: (pf.ecartes || []).length, sites_clients: pf.sites_clients, erreur: pf.erreur || pf.refuse || undefined } };
  }
  const detaches = await marquerNonConfirme(db, d, idt);
  await db.pool.query('UPDATE prestataires SET identite_version = $2 WHERE domaine = $1', [d, IDENTITE_VERSION]);
  if (sirenP) await db.pool.query("UPDATE prestataires_bodacc SET statut = 'homonyme', nb_clients = 0, identite_statut = 'rejete', identite_confiance = 0, identite = $2, domaine_source = 'nom dans le titre du site ; ' || $3 WHERE siren = $1", [sirenP, JSON.stringify(idt), texteIdentite(idt)]);
  return { domaine: d, siren: sirenP, identite: 'rejete', effet, clients_detaches: detaches };
}

let enCours = null;
/** Relevé : jours non encore traités (une semaine au plus), annonces, entreprises du web, clients, mail. */
async function relever(db, deps = {}, { jours = null } = {}) {
  if (enCours) return { deja_en_cours: true, depuis: enCours };
  enCours = new Date();
  const x = D(deps);
  try {
    await assurerTables(db.pool);
    const auj = x.maintenant();
    const liste = [];
    for (let i = jours || JOURS_MAX; i >= 1; i--) liste.push(jourIso(auj.getTime() - i * 86400000));
    const faits = new Set((await db.pool.query('SELECT jour::text FROM bodacc_jours WHERE jour = ANY($1::date[])', [liste])).rows.map((r) => r.jour));
    const out = { jours: [], nouveaux: [], identites: await controlerIdentites(db, x).catch((e) => ({ erreur: e.message })) };
    for (const jour of liste.filter((j) => !faits.has(j))) {
      const annonces = await annoncesDuJour(jour, x.get);
      // Annonces des SIREN suivis gardées dans le CRM (vérification du lundi sans appel au BODACC).
      await require('./bodaccLocal').releve(db, jour, annonces).catch((e) => console.error('[Prestataires BODACC] annonces gardées :', e.message));
      let web = 0;
      if (x.surProgression) x.surProgression({ jour, fait: 0, total: annonces.length, web });
      for (const [i, a] of annonces.entries()) {
        const f = await traiterAnnonce(db, a, x).catch((e) => { console.error('[Prestataires BODACC]', sirenDe(a), e.message); return null; });
        if (f) { web++; if (f.nouveau) out.nouveaux.push(f); if (x.surProgression) x.surProgression({ jour, fait: i + 1, total: annonces.length, web, trouve: f }); }
        else if (x.surProgression && (i + 1) % 100 === 0) x.surProgression({ jour, fait: i + 1, total: annonces.length, web });
      }
      await db.pool.query('INSERT INTO bodacc_jours (jour, annonces, web) VALUES ($1, $2, $3) ON CONFLICT (jour) DO UPDATE SET annonces = EXCLUDED.annonces, web = EXCLUDED.web, traite_le = NOW()', [jour, annonces.length, web]);
      out.jours.push({ jour, annonces: annonces.length, web });
    }
    out.nouveaux = out.nouveaux.filter((f) => !f.homonyme);
    if (out.nouveaux.length) await x.mail(`Prestataires web en difficulté : ${out.nouveaux.length} nouveau(x) au BODACC`, texteMail(out.nouveaux)).catch((e) => console.error('[Prestataires BODACC] mail :', e.message));
    return out;
  } finally { enCours = null; }
}

const fmt = (d) => (d ? new Date(d).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' }) : '');
function texteMail(liste) {
  const tri = [...liste].sort((a, b) => (b.nb_clients || 0) - (a.nb_clients || 0));
  return tri.map((f) => [
    `• ${f.nom || f.siren} (${f.ville || 'ville inconnue'}${f.code_postal ? `, ${String(f.code_postal).slice(0, 2)}` : ''}) · ${f.naf_libelle}`,
    `  ${f.nature} · BODACC du ${fmt(f.date_parution)}${f.tribunal ? ` · ${f.tribunal}` : ''}`,
    f.liquidateur ? `  ${f.liquidateur}` : null,
    !f.domaine ? '  Site non trouvé'
      : f.identite_statut === 'confirme_registre' ? `  Site : ${f.domaine} (adresse du siège et dirigeant lus sur le site, SIREN absent : jamais cité) · ${f.nb_clients || 0} site(s) client(s) retrouvé(s)`
      : f.identite_statut && f.identite_statut !== 'confirme' ? `  Site non confirmé : ${f.domaine} (SIREN absent du site, confiance ${f.identite_confiance}/100) · clients non recherchés`
        : `  Site : ${f.domaine} · ${f.nb_clients || 0} site(s) client(s) retrouvé(s)`,
    f.url ? `  ${f.url}` : null,
  ].filter(Boolean).join('\n')).join('\n\n') + '\n\nÀ suivre dans le CRM : Portefeuille > Signaux > Prestataires en difficulté (sites clients en prospects ou en campagne).';
}
async function envoyerMail(sujet, texte) {
  const mail = require('./emailService');
  const to = process.env.ALERT_EMAIL || process.env.REPORT_REPLY_TO || process.env.EMAIL_USER;
  if (!to) return;
  await mail.sendEmail({ to, subject: sujet, text: texte, html: `<div style="font-family:sans-serif;font-size:15px;line-height:1.6;white-space:pre-line">${texte.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</div>` });
}

// Prestataires déjà repérés (crawl ou BODACC) en difficulté dont les références n'ont pas encore été lues.
async function portefeuillesEnAttente(db, deps = {}, { limite = 20 } = {}) {
  await assurerTables(db.pool);
  const { rows } = await db.pool.query("SELECT domaine FROM prestataires WHERE statut IN ('procedure', 'ferme', 'a_verifier', 'abandon') AND COALESCE(identite_statut, '') NOT IN ('a_verifier', 'rejete') AND portefeuille_le IS NULL AND ignore_le IS NULL ORDER BY gravite DESC, domaine LIMIT $1", [limite]);   // jamais un homonyme
  const out = [];
  for (const r of rows) out.push(await decouvrirPortefeuille(db, r.domaine, deps).catch((e) => ({ domaine: r.domaine, erreur: e.message })));
  return out;
}

async function lister(db, { statut = null, limite = 100 } = {}) {
  await assurerTables(db.pool);
  const { rows } = await db.pool.query(`SELECT * FROM prestataires_bodacc WHERE ($1::text IS NULL OR statut = $1) ORDER BY date_parution DESC NULLS LAST, nb_clients DESC LIMIT $2`, [statut, Math.min(500, Number(limite) || 100)]);
  const jours = (await db.pool.query('SELECT * FROM bodacc_jours ORDER BY jour DESC LIMIT 7')).rows;
  return { agences: rows, derniers_jours: jours, codes_naf: NAF_WEB, en_cours: enCours };
}

function start(db) {
  const cron = require('node-cron');
  assurerTables(db.pool).then(() => controlerIdentites(db)).then((r) => { if (r.controles.length || r.faux_clients_detaches || r.portefeuilles_revus.length) console.log(`[Prestataires BODACC] identités : ${r.confirmes.length} confirmée(s), ${r.a_verifier.length} à vérifier, ${r.homonymes.length} homonyme(s) ; ${r.faux_clients_detaches} faux client(s) détaché(s) ; ${r.portefeuilles_revus.length} portefeuille(s) relu(s)`); })
    .catch((e) => console.error('[Prestataires BODACC] démarrage :', e.message));
  cron.schedule('37 6 * * *', async () => {
    try {
      const r = await relever(db);
      if (r.jours) console.log(`[Prestataires BODACC] ${r.jours.map((j) => `${j.jour} : ${j.annonces} annonce(s), ${j.web} du web`).join(' ; ')} · ${r.nouveaux.length} nouveau(x)`);
      await portefeuillesEnAttente(db);
    } catch (e) { console.error('[Prestataires BODACC] relevé :', e.message); }
  }, { timezone: 'Europe/Paris' });
}
function lancer(db) {
  if (enCours) return { deja_en_cours: true, depuis: enCours };
  relever(db).then(() => portefeuillesEnAttente(db)).catch((e) => console.error('[Prestataires BODACC] relevé :', e.message));
  return { lance: true };
}
const _reinitialiser = () => { enCours = null; };

module.exports = { trancher, IDENTITE_VERSION, controlerIdentites, verifierIdentite, lireRegistre, sirensLus, trierClients, creditEnRetour, texteIdentite, horsPortefeuille, NAF_WEB, assurerTables, annoncesDuJour, liquidateur, domainesCandidats, choisirSite, clientsCites, decouvrirPortefeuille, traiterAnnonce, relever, portefeuillesEnAttente, lister, lancer, start, texteMail, _reinitialiser };
