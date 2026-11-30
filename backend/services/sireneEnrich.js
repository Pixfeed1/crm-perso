// backend/services/sireneEnrich.js
// Enrichissement société via l'API publique recherche-entreprises.api.gouv.fr (GRATUITE,
// sans clé). À partir d'un nom/domaine, retourne raison sociale, dirigeant, SIREN, NAF,
// adresse, effectif -> permet un cold email nominatif ("Bonjour M. Dupont, [Raison Sociale]...").
const axios = require('axios');

const API = 'https://recherche-entreprises.api.gouv.fr/search';

const trancheEffectif = (code) => {
  const map = {
    '00': '0 salarié', '01': '1-2', '02': '3-5', '03': '6-9', '11': '10-19',
    '12': '20-49', '21': '50-99', '22': '100-199', '31': '200-249', '32': '250-499',
    '41': '500-999', '42': '1000-1999', '51': '2000-4999', '52': '5000+', '53': '5000+'
  };
  return code ? (map[code] || null) : null;
};

const formatAddress = (siege) => {
  if (!siege) return null;
  const parts = [];
  if (siege.numero_voie && siege.type_voie && siege.libelle_voie) parts.push(`${siege.numero_voie} ${siege.type_voie} ${siege.libelle_voie}`);
  else if (siege.libelle_voie) parts.push(siege.libelle_voie);
  if (siege.code_postal && siege.libelle_commune) parts.push(`${siege.code_postal} ${siege.libelle_commune}`);
  return parts.join(', ') || null;
};

const dirigeantName = (dirigeants) => {
  if (!Array.isArray(dirigeants) || !dirigeants.length) return null;
  const d = dirigeants[0];
  // Personne physique : prénoms + nom. Personne morale : dénomination.
  if (d.nom || d.prenoms) return `${(d.prenoms || '').trim()} ${(d.nom || '').trim()}`.trim();
  return d.denomination || null;
};
// Nom et PREMIER prénom séparés : pour une salutation (« Bonjour Ludovic Baudry, »), jamais
// l'état civil complet en capitales. null pour une personne morale.
const dirigeantParts = (dirigeants) => {
  if (!Array.isArray(dirigeants) || !dirigeants.length) return { nom: null, prenom: null };
  const d = dirigeants[0];
  if (!d.nom && !d.prenoms) return { nom: null, prenom: null };
  const prenom = String(d.prenoms || '').trim().split(/[\s,]+/)[0] || null;
  return { nom: String(d.nom || '').trim() || null, prenom };
};

// Parse une réponse brute de l'API en objet normalisé (exporté pour tests).
function parseCompany(company) {
  if (!company) return { found: false };
  return {
    found: true,
    raison_sociale: company.nom_complet || company.nom_raison_sociale || null,
    siren: company.siren || null,
    siret: company.siege?.siret || null,
    naf: company.activite_principale || null,
    naf_label: company.libelle_activite_principale || null,
    dirigeant: dirigeantName(company.dirigeants),
    dirigeant_nom: dirigeantParts(company.dirigeants).nom,
    dirigeant_prenom: dirigeantParts(company.dirigeants).prenom,
    effectif: trancheEffectif(company.tranche_effectif_salarie),
    adresse: formatAddress(company.siege),
    // Siège en morceaux : reconnaître l'adresse écrite sur un site (« 12, avenue de la République »).
    voie_numero: company.siege?.numero_voie || null,
    voie_libelle: company.siege?.libelle_voie || null,
    code_postal: company.siege?.code_postal || null,
    ville: company.siege?.libelle_commune || null,
    date_creation: company.date_creation || company.siege?.date_creation || null, // immatriculation (signaux : âge de l'entreprise)
    etat: company.etat_administratif || null, // A (active) | C (cessée)
    date_fermeture: company.date_fermeture || null, // cessation (signal prestataire disparu)
    nature_juridique: company.nature_juridique || null // 92xx association, 9150 copro, 72xx commune…
  };
}

// ─── Correspondance entreprise ↔ site ────────────────────────────────────────
// L'API renvoie toujours « quelque chose » : prendre le premier résultat sans contrôle
// associait un mauvais dirigeant à un site. On note chaque candidat contre la racine du
// domaine et les mots du titre, et on garde le meilleur avec un niveau de confiance.
const STOP = new Set(['sarl', 'sas', 'sasu', 'eurl', 'sci', 'snc', 'societe', 'société', 'the', 'les', 'des', 'and', 'et', 'du', 'de', 'la', 'le', 'boutique', 'shop', 'site', 'officiel', 'france', 'com', 'fr', 'net', 'org', 'www']);
const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const words = (s) => fold(s).split(' ').filter((w) => w.length >= 4 && !STOP.has(w));
const compact = (s) => fold(s).replace(/ /g, '');

function matchScore(company, { domain = '', title = '', code_postal_site = '' } = {}) {
  const nom = fold(`${company.nom_complet || ''} ${company.nom_raison_sociale || ''} ${(company.sigle || '')}`);
  const nomCompact = compact(nom);
  const root = compact(String(domain || '').toLowerCase().replace(/^www\./, '').split('.')[0]);
  let score = 0;
  // Racine du domaine incluse dans le nom (ou l'inverse) : signal fort.
  if (root && root.length >= 4 && (nomCompact.includes(root) || root.includes(nomCompact) && nomCompact.length >= 4)) score += 60;
  // Mots significatifs du titre présents dans le nom.
  const nomWords = new Set(words(nom));
  const hits = words(title).filter((w) => nomWords.has(w)).length;
  score += Math.min(40, hits * 20);
  // Code postal lu sur le site contre celui du siège : un même nom dans deux villes n'est pas
  // la même société. Autre département : la correspondance tombe. Même département, autre
  // commune : elle n'est plus que probable.
  const cpSite = String(code_postal_site || '').trim();
  const cpSiege = String(company.siege?.code_postal || '').trim();
  if (cpSite && cpSiege) {
    if (cpSite === cpSiege) score += 15;
    else if (cpSite.slice(0, 2) !== cpSiege.slice(0, 2)) score = Math.min(score, 15);
    else score = Math.min(score, 45);
  }
  return score;
}

// Clé de Luhn d'un SIREN (9 chiffres).
function sirenValide(s) {
  const d = String(s || '').replace(/\D/g, '');
  if (d.length !== 9) return false;
  let t = 0;
  for (let i = 0; i < 9; i++) { let x = Number(d[8 - i]); if (i % 2 === 1) { x *= 2; if (x > 9) x -= 9; } t += x; }
  return t % 10 === 0;
}

/** Entreprise désignée par son SIREN (lu sur le site ou saisi) : identité CERTAINE. */
async function parSiren(siren) {
  const s = String(siren || '').replace(/\D/g, '');
  if (!sirenValide(s)) return { found: false, error: 'SIREN invalide' };
  try {
    const res = await axios.get(API, { params: { q: s, per_page: 5, page: 1 }, timeout: 8000 });
    const c = (res.data?.results || []).find((x) => x.siren === s);
    if (!c) return { found: false, error: 'SIREN introuvable dans l\'annuaire des entreprises' };
    return { ...parseCompany(c), match: 'certain', match_score: 100, etat: c.etat_administratif || null };
  } catch (e) {
    return { found: false, error: e.message };
  }
}

// Sûr / probable / douteux à partir du meilleur score ET de l'écart avec le second : deux
// candidats aussi bons l'un que l'autre, c'est une ambiguïté, pas une certitude.
function confidence(best, second) {
  if (best >= 60 && (second == null || best - second >= 20)) return 'sur';
  if (best >= 20) return 'probable';
  return 'douteux';
}

/**
 * Enrichissement avec contrôle de correspondance.
 * Le SIREN lu sur le site (mentions légales, pied de page) fait foi : identité « certain ». Sans lui,
 * rapprochement par le nom (sûr / probable / douteux), qui ne sert jamais à nommer quelqu'un dans un email.
 * @param {object} p { query, domain?, title?, code_postal_site?, siren_site? }
 * @returns {{ found, match: 'certain'|'sur'|'probable'|'douteux', match_score, source, ...parseCompany }}
 */
async function enrichMatch({ query, domain = '', title = '', code_postal_site = '', siren_site = '' }) {
  if (sirenValide(siren_site)) {
    const c = await parSiren(siren_site);
    if (c.found) return { ...c, source: 'SIREN lu sur le site' };
    // SIREN lu mais introuvable (radié, faute de frappe…) : rapprochement par le nom, avec la remarque.
    const nom = await enrichMatch({ query, domain, title, code_postal_site });
    return { ...nom, remarque: `SIREN ${siren_site} lu sur le site : ${c.error}` };
  }
  const q = (query || '').trim();
  if (!q) return { found: false };
  try {
    // Trois formulations, toutes interrogées, meilleur candidat de l'ensemble : le titre complet
    // (« Accueil - AGRIGOM SAS »), le segment du titre qui ressemble au domaine, nettoyé
    // (« AGRIGOM »), et la racine du domaine (« agrigom »). S'arrêter à la première requête qui
    // répond faisait gagner « ACCUEIL » à Rennes.
    const rootRaw = String(domain || '').toLowerCase().replace(/^www\./, '').split('.')[0];
    const root = rootRaw.replace(/-/g, ' ').trim();
    const generique = /^(accueil|home|bienvenue|welcome|boutique|shop|site officiel|page d'accueil|index)$/i;
    const segs = q.split(/\s+[-|–—:]\s+/).map((x) => x.split(/,\s/)[0].replace(/\b(SARL|SAS|SASU|EURL|SA|SCI|SNC|EI)\b\.?/gi, '').replace(/\s+/g, ' ').trim())
      .filter((x) => x.length >= 3 && !generique.test(x));
    const rc = compact(rootRaw);
    segs.sort((a, b) => { const ca = compact(a), cb = compact(b); const la = rc && ca.length >= 4 && (rc.includes(ca) || ca.includes(rc)) ? 0 : 1; const lb = rc && cb.length >= 4 && (rc.includes(cb) || cb.includes(rc)) ? 0 : 1; return la - lb || a.length - b.length; });
    const queries = [...new Set([q, segs[0] || '', root].map((x) => x.trim()).filter((x) => x.length >= 3))];
    const bySiren = new Map();
    for (const query of queries) {
      const res = await axios.get(API, { params: { q: query, per_page: 5, page: 1 }, timeout: 8000 });
      for (const c of (Array.isArray(res.data?.results) ? res.data.results : [])) {
        const k = c.siren || c.nom_complet;
        if (!bySiren.has(k)) bySiren.set(k, c);
      }
    }
    const results = [...bySiren.values()];
    if (results.length === 0) return { found: false };
    const scored = results.map((c) => ({ c, sc: matchScore(c, { domain, title, code_postal_site }) })).sort((a, b) => b.sc - a.sc);
    const best = scored[0].c; const bestScore = scored[0].sc;
    const second = scored[1] ? scored[1].sc : null;
    const match = confidence(bestScore, second);
    return { ...parseCompany(best), match, match_score: bestScore, match_second: second, source: `rapprochement par le nom (score ${bestScore})` };
  } catch (e) {
    return { found: false, error: e.message };
  }
}

// query = nom d'entreprise (idéalement le titre de la home) ou racine de domaine.
// Conservé pour compatibilité : premier résultat, sans contrôle (préférer enrichMatch).
async function enrich(query) {
  const q = (query || '').trim();
  if (!q) return { found: false };
  try {
    const res = await axios.get(API, { params: { q, per_page: 1, page: 1 }, timeout: 8000 });
    const company = res.data?.results?.[0];
    return parseCompany(company);
  } catch (e) {
    return { found: false, error: e.message };
  }
}

module.exports = { enrich, enrichMatch, parSiren, sirenValide, parseCompany, matchScore, confidence };
