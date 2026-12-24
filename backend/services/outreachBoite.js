// Netlinking : lecture des boîtes de réception des sites expéditeurs (jurojin.net : site 2, pixfeed.net : site 15),
// en IMAP et en LECTURE SEULE. Dossier ouvert en lecture seule (EXAMINE) et contenu lu sans le marquer lu
// (BODY.PEEK) : rien n'est supprimé, déplacé, marqué lu ni envoyé. Aucune méthode d'écriture IMAP n'est appelée.
//
// Accès, une série par site, dans backend/.env seulement (jamais en base ni renvoyés) :
//   OUTREACH_IMAP_HOST_<site>      (obligatoire pour activer la lecture de cette boîte)
//   OUTREACH_IMAP_PORT_<site>      (993 par défaut)
//   OUTREACH_IMAP_USER_<site>, OUTREACH_IMAP_PASSWORD_<site>
//                                  (à défaut : l'identifiant et le mot de passe d'envoi du site, même boîte)
//   OUTREACH_IMAP_SECURE_<site>    (true par défaut), OUTREACH_IMAP_DOSSIER_<site> (INBOX par défaut)
//
// Rapprochement d'un message reçu avec un mail d'outreach envoyé par ce site :
//   1. en-têtes In-Reply-To puis References comparés au message_id stocké (pour un avis de non-remise : le
//      Message-ID du mail d'origine recopié dans le rapport) ;
//   2. à défaut, adresse de l'expéditeur = destinataire d'un mail envoyé (avis de non-remise : adresse en échec) ;
//   3. à défaut, domaine de l'expéditeur = domaine de la cible.
// Effets (relevé automatique toutes les 15 min, pas par lister_reponses) :
//   - réponse : le dernier mail du fil de la cible (celui que qualifie marquer_reponse) passe « repondu », date de
//     la réponse posée, nature laissée vide (qualifiée ensuite), relances arrêtées, envois programmés annulés ;
//   - avis de non-remise définitif (5.x.x) : PAS une réponse. Cible marquée injoignable (date, motif), mail marqué
//     rejeté, relances vers cette adresse arrêtées ; un nouvel envoi à cette adresse est refusé ;
//   - non-remise temporaire (4.x.x), réponse automatique (absence) : signalées, rien de modifié.
const { simpleParser } = require('mailparser');
const { classer, sansCitation } = require('../utils/boiteClassement');
const { cleDomaine, domaineCourt } = require('../utils/domaineCourt');
const site = require('./outreachSite');

const err = (status, message) => Object.assign(new Error(message), { status });
const env = (k, s) => (process.env[`${k}_${s}`] || '').trim();
const EXTRAIT_MAX = 500;
const LIMITE_DEFAUT = 20, LIMITE_MAX = 50;
const BALAYAGE_MAX = 300;   // messages examinés au plus par appel de lister_reponses (la suite : curseur)
const LOT = 50;             // messages lus par aller-retour IMAP
const ENVOYES = "('envoye', 'relance', 'repondu', 'abandonne')"; // mails réellement partis

// ---- accès ------------------------------------------------------------------------------------------------
function acces(siteId) {
  const s = Number(siteId);
  const host = env('OUTREACH_IMAP_HOST', s);
  if (!host) return null;
  const envoi = site.config(s) || {};
  const user = env('OUTREACH_IMAP_USER', s) || envoi.user || '';
  const pass = process.env[`OUTREACH_IMAP_PASSWORD_${s}`] || envoi.pass || '';
  if (!user || !pass) return null;
  return {
    site_id: s, host, port: Number(env('OUTREACH_IMAP_PORT', s) || 993), secure: env('OUTREACH_IMAP_SECURE', s) !== 'false',
    user, pass, dossier: env('OUTREACH_IMAP_DOSSIER', s) || 'INBOX', adresse: envoi.adresse || user.toLowerCase(),
  };
}
function sitesConfigures() {
  const ids = new Set();
  for (const k of Object.keys(process.env)) { const m = /^OUTREACH_IMAP_HOST_(\d+)$/.exec(k); if (m) ids.add(Number(m[1])); }
  return [...ids].filter((id) => acces(id)).sort((a, b) => a - b);
}
function accesOuErreur(siteId) {
  const a = acces(siteId);
  if (!a) throw err(400, `site ${siteId} : boîte de réception non réglée (OUTREACH_IMAP_HOST_${siteId}, OUTREACH_IMAP_USER_${siteId}, OUTREACH_IMAP_PASSWORD_${siteId} dans backend/.env)`);
  return a;
}

// Client IMAP injectable pour les tests (fabrique (acces) => client au format ImapFlow).
let fabriqueTest = null;
function definirClient(f) { fabriqueTest = f; }
function client(a) {
  if (fabriqueTest) return fabriqueTest(a);
  const { ImapFlow } = require('imapflow');
  return new ImapFlow({ host: a.host, port: a.port, secure: a.secure, auth: { user: a.user, pass: a.pass }, logger: false });
}

// Ouvre la boîte, verrouille le dossier EN LECTURE SEULE, exécute fn, referme toujours.
async function enLecture(a, fn) {
  const imap = client(a);
  if (imap.on) imap.on('error', (e) => console.error(`[Boîte outreach ${a.site_id}] connexion :`, e.message));
  await imap.connect();
  try {
    const lock = await imap.getMailboxLock(a.dossier, { readOnly: true });
    try { return await fn(imap, String(imap.mailbox.uidValidity)); } finally { lock.release(); }
  } finally { await imap.logout().catch(() => {}); }
}

// ---- lecture d'un message ------------------------------------------------------------------------------------
const nettoyerId = (x) => String(x || '').trim().replace(/^<|>$/g, '').trim().toLowerCase();
// Identifiants de message (<...>) d'un en-tête ou d'un texte.
function idsDe(v) {
  const liste = Array.isArray(v) ? v.join(' ') : String(v || '');
  return [...liste.matchAll(/<([^<>\s]+@[^<>\s]+)>/g)].map((m) => nettoyerId(m[1]));
}
const texteDe = (p) => String(p.text || (p.html ? String(p.html).replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li)>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>') : '') || '');
const TYPES = { reponse: 'reponse', refus_probable: 'reponse', auto: 'reponse_automatique', rebond: 'rejet', rebond_temporaire: 'rejet_temporaire' };

// Message décodé (mailparser) -> ce qui sert au rapprochement et à l'affichage.
function analyser(p) {
  const c = classer(p);
  const brut = `${texteDe(p)}\n${(p.attachments || []).map((x) => (x.content ? x.content.toString('utf8') : '')).join('\n')}`;
  const rejet = c.type === 'rebond' || c.type === 'rebond_temporaire';
  const corps = texteDe(p).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return {
    type: TYPES[c.type] || 'reponse',
    ...(c.type === 'refus_probable' ? { indice: `refus probable : ${c.raison}` } : {}),
    expediteur: c.de, adresse: c.adresse, objet: c.sujet || '',
    date: p.date || null, message_id: p.messageId ? nettoyerId(p.messageId) : null,
    in_reply_to: idsDe(p.inReplyTo), references: idsDe(p.references),
    // Avis de non-remise : Message-ID du mail d'origine recopié dans le rapport (en-têtes joints).
    ids_rapport: rejet ? idsDe(brut).filter((x) => x !== nettoyerId(p.messageId)) : [],
    raison: rejet ? c.raison : null,
    extrait: (rejet ? brut.replace(/\s+/g, ' ').trim() : sansCitation(corps)).slice(0, EXTRAIT_MAX),
  };
}

// ---- rapprochement ---------------------------------------------------------------------------------------------
const COLONNES = `m.id AS mail_id, m.target_id, m.domaine, m.campaign_id, n.name AS campagne, m.destinataire, m.objet AS objet_envoye,
  m.envoye_le, m.statut AS mail_statut, m.rejet_le, t.injoignable_le,
  EXISTS (SELECT 1 FROM outreach_mails x WHERE (x.id = m.id OR (m.target_id IS NOT NULL AND x.target_id = m.target_id))
                 AND x.statut IN ('repondu', 'abandonne')) AS reponse_enregistree`;
const DEPUIS = 'FROM outreach_mails m LEFT JOIN seo_niches n ON n.id = m.campaign_id LEFT JOIN seo_link_targets t ON t.id = m.target_id';

async function rapprocher(db, siteId, a, { domaineSite = null } = {}) {
  const parId = async (ids) => (ids.length ? (await db.pool.query(
    `SELECT ${COLONNES} ${DEPUIS} WHERE m.site = $1 AND m.statut IN ${ENVOYES} AND lower(btrim(m.message_id, '<> ')) = ANY($2::text[])
      ORDER BY m.envoye_le DESC LIMIT 1`, [siteId, ids])).rows[0] : null);
  let r;
  if ((r = await parId(a.in_reply_to))) return { ...r, rapprochement: 'in-reply-to' };
  if ((r = await parId(a.references))) return { ...r, rapprochement: 'references' };
  if ((r = await parId(a.ids_rapport))) return { ...r, rapprochement: 'rapport de non-remise' };
  const avant = a.date || new Date();
  const estRejet = a.type === 'rejet' || a.type === 'rejet_temporaire';
  // Adresse : l'expéditeur de la réponse, ou l'adresse en échec d'un avis de non-remise (jamais le serveur de mail).
  const adresse = a.adresse && !(estRejet && a.adresse === a.expediteur) ? String(a.adresse).toLowerCase() : null;
  if (adresse) {
    r = (await db.pool.query(
      `SELECT ${COLONNES} ${DEPUIS} WHERE m.site = $1 AND m.statut IN ${ENVOYES} AND lower(m.destinataire) = $2 AND m.envoye_le <= $3
        ORDER BY m.envoye_le DESC LIMIT 1`, [siteId, adresse, avant])).rows[0];
    if (r) return { ...r, rapprochement: 'adresse' };
  }
  // Domaine de l'expéditeur (jamais pour un avis de non-remise : le domaine serait celui du serveur de mail).
  if (estRejet || !adresse) return null;
  const dom = cleDomaine(adresse);
  if (!dom || (domaineSite && domaineCourt(dom) === domaineCourt(domaineSite))) return null;
  const candidats = (await db.pool.query(
    `SELECT ${COLONNES} ${DEPUIS} WHERE m.site = $1 AND m.statut IN ${ENVOYES} AND m.envoye_le <= $2
        AND (m.domaine = $3 OR m.domaine LIKE $4) ORDER BY m.envoye_le DESC`, [siteId, avant, dom, `%${domaineCourt(dom)}`])).rows;
  r = candidats.find((x) => x.domaine === dom) || candidats.find((x) => domaineCourt(x.domaine) === domaineCourt(dom));
  return r ? { ...r, rapprochement: 'domaine' } : null;
}

// ---- effets (relevé automatique seulement) --------------------------------------------------------------------
// Réponse : même ligne que marquer_reponse (dernier mail du fil de la cible), nature vide.
async function noterReponse(db, r, a) {
  const quand = a.date || new Date();
  const fil = r.target_id
    ? (await db.pool.query("SELECT * FROM outreach_mails WHERE target_id = $1 AND statut NOT IN ('envoi', 'programme', 'annule', 'echec') ORDER BY envoye_le DESC", [r.target_id])).rows
    : (await db.pool.query('SELECT * FROM outreach_mails WHERE id = $1', [r.mail_id])).rows;
  const fin = fil.find((m) => ['repondu', 'abandonne'].includes(m.statut));
  if (fin) return `déjà enregistrée (mail #${fin.id} « ${fin.statut} »)`;
  const dernier = fil[0];
  if (!dernier) return 'mail introuvable';
  const maj = await db.pool.query("UPDATE outreach_mails SET statut = 'repondu', reponse_le = $2, reponse_nature = NULL, relance_prevue_le = NULL WHERE id = $1 AND statut IN ('envoye', 'relance')", [dernier.id, quand]);
  if (!maj.rowCount) return `rien modifié : mail #${dernier.id} au statut « ${dernier.statut} »`;
  const portee = r.target_id ? ['target_id = $1', r.target_id] : ['id = $1', r.mail_id];
  await db.pool.query(`UPDATE outreach_mails SET relance_prevue_le = NULL WHERE ${portee[0]}`, [portee[1]]);
  const annules = (await db.pool.query(`UPDATE outreach_mails SET statut = 'annule', annule_le = NOW(), erreur = 'annulé : réponse lue dans la boîte de réception' WHERE ${portee[0]} AND statut = 'programme' RETURNING id`, [portee[1]])).rows.map((x) => x.id);
  return `mail #${dernier.id} passé « repondu » (nature à qualifier), relances arrêtées${annules.length ? `, envoi(s) programmé(s) annulé(s) : #${annules.join(', #')}` : ''}`;
}

// Avis de non-remise définitif : cible injoignable, mail rejeté, plus de relance vers cette adresse.
async function noterRejet(db, r, a) {
  const quand = a.date || new Date();
  const adresse = String(a.adresse && a.adresse !== a.expediteur ? a.adresse : r.destinataire).toLowerCase();
  const motif = `non-remise définitive (${a.raison || 'avis de non-remise'}) pour ${adresse}, mail #${r.mail_id}`;
  await db.pool.query('UPDATE outreach_mails SET rejet_le = $2, rejet_motif = $3, relance_prevue_le = NULL WHERE id = $1 AND rejet_le IS NULL', [r.mail_id, quand, motif]);
  if (r.target_id) {
    await db.pool.query('UPDATE seo_link_targets SET injoignable_le = $2, injoignable_motif = $3 WHERE id = $1 AND injoignable_le IS NULL', [r.target_id, quand, motif]);
    await db.pool.query('UPDATE outreach_mails SET relance_prevue_le = NULL WHERE target_id = $1 AND lower(destinataire) = $2', [r.target_id, adresse]);
  }
  const annules = (await db.pool.query("UPDATE outreach_mails SET statut = 'annule', annule_le = NOW(), erreur = $2 WHERE lower(destinataire) = $1 AND statut = 'programme' RETURNING id", [adresse, `annulé : ${motif}`])).rows.map((x) => x.id);
  return `cible marquée injoignable (${motif}), pas « repondu »${annules.length ? ` ; envoi(s) programmé(s) annulé(s) : #${annules.join(', #')}` : ''}`;
}

// ---- présélection sur les en-têtes (pour ne télécharger que les messages qui peuvent concerner un envoi) --------
async function index(db, siteId) {
  const rows = (await db.pool.query(`SELECT message_id, lower(destinataire) AS destinataire, domaine FROM outreach_mails WHERE site = $1 AND statut IN ${ENVOYES}`, [siteId])).rows;
  return {
    ids: new Set(rows.map((x) => nettoyerId(x.message_id)).filter(Boolean)),
    adresses: new Set(rows.map((x) => x.destinataire)),
    racines: new Set(rows.map((x) => domaineCourt(x.domaine)).filter(Boolean)),
    premier: (await db.pool.query(`SELECT MIN(envoye_le) AS d FROM outreach_mails WHERE site = $1 AND statut IN ${ENVOYES}`, [siteId])).rows[0].d,
  };
}
const RE_DSN_DE = /^(mailer-daemon|postmaster|mail-daemon|mailerdaemon|bounces?)@/i;
function candidat(msg, ix) {
  const e = msg.envelope || {};
  const de = String((e.from && e.from[0] && e.from[0].address) || '').toLowerCase();
  const h = msg.headers ? msg.headers.toString('utf8') : '';
  if (RE_DSN_DE.test(de) || /multipart\/report/i.test(h) || /delivery-status/i.test(h)) return true;  // rejet possible
  if (idsDe(`${e.inReplyTo || ''} ${h}`).some((x) => ix.ids.has(x))) return true;
  if (ix.adresses.has(de)) return true;
  const r = domaineCourt(de);
  return !!(r && ix.racines.has(r));
}

// Entrée renvoyée par lister_reponses.
function entree(a, r, idMsg, enregistre) {
  return {
    message_uid: idMsg, type: a.type, ...(a.indice ? { indice: a.indice } : {}),
    mail_id: r.mail_id, target_id: r.target_id, domaine: r.domaine, campagne: { id: r.campaign_id, nom: r.campagne },
    expediteur: a.expediteur, date: a.date, objet: a.objet, extrait: a.extrait, rapprochement: r.rapprochement,
    ...(a.type.startsWith('rejet') ? { adresse_en_echec: a.adresse !== a.expediteur ? a.adresse : r.destinataire, raison: a.raison } : {}),
    enregistre,
  };
}
const idMessage = (siteId, dossier, validite, uid) => `${siteId}:${dossier}:${validite}:${uid}`;
function lireIdMessage(x) {
  const p = String(x || '').split(':');
  if (p.length < 4) throw err(400, 'message_uid illisible : reprendre tel quel le message_uid donné par lister_reponses (site:dossier:validite:uid)');
  const uid = Number(p[p.length - 1]);
  const siteId = Number(p[0]);
  if (!Number.isInteger(uid) || uid <= 0 || !Number.isInteger(siteId)) throw err(400, 'message_uid illisible');
  return { siteId, dossier: p.slice(1, -2).join(':'), validite: p[p.length - 2], uid };
}

// État d'enregistrement en base (lecture seule) : que sait déjà le CRM de ce message ?
async function etatEnregistre(db, siteId, dossier, validite, uid, a, r) {
  const vu = (await db.pool.query('SELECT effet, traite_le FROM outreach_boite_messages WHERE site = $1 AND dossier = $2 AND uid_validity = $3 AND uid = $4', [siteId, dossier, validite, uid])).rows[0];
  if (vu) return `oui, relevé du ${new Date(vu.traite_le).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })} : ${vu.effet}`;
  if (a.type === 'reponse') return r.reponse_enregistree ? 'oui : réponse déjà enregistrée pour cette cible' : 'pas encore : marquée « repondu » au prochain relevé automatique (toutes les 15 min)';
  if (a.type === 'rejet') return r.injoignable_le || r.rejet_le ? 'oui : cible déjà marquée injoignable' : 'pas encore : cible marquée injoignable au prochain relevé automatique';
  return 'rien à enregistrer (pas une réponse)';
}

// ---- lister_reponses : LECTURE SEULE (boîte et base) -------------------------------------------------------
async function listerReponses(db, { site_id: s, depuis = null, limit = LIMITE_DEFAUT, curseur = null } = {}) {
  const siteId = Number(s);
  if (!Number.isInteger(siteId) || siteId <= 0) throw err(400, 'site_id requis');
  const a = accesOuErreur(siteId);
  const date = depuis ? new Date(depuis) : new Date(Date.now() - 7 * 86400000);
  if (Number.isNaN(date.getTime())) throw err(400, `depuis illisible (${depuis}) : date ISO 8601 attendue, ex. 2026-12-01`);
  const lim = Math.min(LIMITE_MAX, Math.max(1, Number(limit) || LIMITE_DEFAUT));
  const avant = curseur ? Number(curseur) : null;
  if (curseur && (!Number.isInteger(avant) || avant <= 0)) throw err(400, 'curseur illisible : reprendre la valeur suite.curseur de la réponse précédente');
  const ix = await index(db, siteId);
  const domaineSite = (site.config(siteId) || {}).domaine || null;
  return enLecture(a, async (imap, validite) => {
    const uids = ((await imap.search({ since: date }, { uid: true })) || []).filter((u) => !avant || u < avant).sort((x, y) => y - x);
    const out = { fetched_at: new Date().toISOString(), site_id: siteId, boite: a.adresse, dossier: a.dossier, depuis: date.toISOString(), reponses: [], examines: 0, non_rapproches: 0 };
    let i = 0;
    while (i < uids.length && out.reponses.length < lim && out.examines < BALAYAGE_MAX) {
      const lot = uids.slice(i, i + LOT);
      const entetes = [];
      for await (const m of imap.fetch(lot.join(','), { uid: true, envelope: true, headers: ['from', 'in-reply-to', 'references', 'content-type'] }, { uid: true })) entetes.push(m);
      entetes.sort((x, y) => y.uid - x.uid);
      for (const m of entetes) {
        if (out.reponses.length >= lim) break;
        out.examines++; i = Math.max(i, uids.indexOf(m.uid) + 1);
        if (!candidat(m, ix)) { out.non_rapproches++; continue; }
        const plein = await imap.fetchOne(String(m.uid), { uid: true, source: true }, { uid: true });
        const an = analyser(await simpleParser(plein.source));
        const r = await rapprocher(db, siteId, an, { domaineSite });
        if (!r) { out.non_rapproches++; continue; }
        out.reponses.push(entree(an, r, idMessage(siteId, a.dossier, validite, m.uid), await etatEnregistre(db, siteId, a.dossier, validite, m.uid, an, r)));
      }
      if (!entetes.length) i += LOT;
    }
    const reste = uids.slice(i);
    if (reste.length) out.suite = { curseur: String(uids[i - 1]), restants: reste.length, note: 'relancer lister_reponses avec ce curseur (mêmes site_id et depuis) pour les messages plus anciens' };
    return out;
  });
}

// ---- lire_message : LECTURE SEULE ------------------------------------------------------------------------------
const TEXTE_MAX = 60000;
async function lireMessage(db, { message_uid: id } = {}) {
  const m = lireIdMessage(id);
  const a = accesOuErreur(m.siteId);
  if (m.dossier !== a.dossier) throw err(400, `dossier ${m.dossier} : seule la boîte ${a.dossier} est lue`);
  return enLecture(a, async (imap, validite) => {
    if (validite !== m.validite) throw err(409, 'la boîte a été réindexée depuis (UIDVALIDITY changé) : relancer lister_reponses pour un message_uid à jour');
    const plein = await imap.fetchOne(String(m.uid), { uid: true, source: true }, { uid: true });
    if (!plein || !plein.source) throw err(404, `message ${id} introuvable (supprimé ou déplacé depuis ?)`);
    const p = await simpleParser(plein.source);
    const texte = (p.text ? String(p.text) : texteDe(p)).replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return {
      message_uid: id, de: p.from ? p.from.text : null, a: p.to ? p.to.text : null, date: p.date || null, objet: p.subject || '',
      message_id: p.messageId || null, in_reply_to: p.inReplyTo || null,
      format: p.text ? 'texte brut' : 'HTML converti en texte',
      texte: texte.slice(0, TEXTE_MAX), ...(texte.length > TEXTE_MAX ? { tronque: true, longueur: texte.length } : {}),
      pieces_jointes: (p.attachments || []).map((x) => ({ nom: x.filename || null, type: x.contentType, taille: x.size })),
    };
  });
}

// ---- relevé automatique : rapproche et APPLIQUE (base seulement ; la boîte reste en lecture seule) -----------
async function releverSite(db, siteId) {
  const a = acces(siteId);
  if (!a) return { site_id: siteId, configuree: false };
  const ix = await index(db, siteId);
  const domaineSite = (site.config(siteId) || {}).domaine || null;
  const out = { site_id: siteId, configuree: true, lus: 0, rapproches: 0, reponses: 0, rejets: 0, erreurs: [] };
  await enLecture(a, async (imap, validite) => {
    const etat = (await db.pool.query('SELECT * FROM outreach_boite_etat WHERE site = $1 AND dossier = $2', [siteId, a.dossier])).rows[0];
    const reprise = etat && etat.uid_validity === validite ? Number(etat.dernier_uid) : null;
    // Premier passage (ou boîte réindexée) : depuis le premier mail d'outreach envoyé par ce site.
    const debut = ix.premier ? new Date(new Date(ix.premier).getTime() - 86400000) : new Date(Date.now() - 86400000);
    const uids = ((await imap.search(reprise ? { uid: `${reprise + 1}:*` } : { since: debut }, { uid: true })) || []).filter((u) => !reprise || u > reprise).sort((x, y) => x - y);
    let max = reprise || 0;
    for (let i = 0; i < uids.length; i += LOT) {
      const lot = uids.slice(i, i + LOT);
      const entetes = [];
      for await (const m of imap.fetch(lot.join(','), { uid: true, envelope: true, headers: ['from', 'in-reply-to', 'references', 'content-type'] }, { uid: true })) entetes.push(m);
      // Aucune commande IMAP pendant une lecture en cours (imapflow se bloquerait) : messages pleins lus après.
      for (const m of entetes.sort((x, y) => x.uid - y.uid)) {
        out.lus++; max = Math.max(max, m.uid);
        if (!candidat(m, ix)) continue;
        try {
          const deja = (await db.pool.query('SELECT 1 FROM outreach_boite_messages WHERE site = $1 AND dossier = $2 AND uid_validity = $3 AND uid = $4', [siteId, a.dossier, validite, m.uid])).rows[0];
          if (deja) continue;
          const plein = await imap.fetchOne(String(m.uid), { uid: true, source: true }, { uid: true });
          const an = analyser(await simpleParser(plein.source));
          const r = await rapprocher(db, siteId, an, { domaineSite });
          if (!r) continue;
          out.rapproches++;
          let effet = 'signalé, rien modifié';
          if (an.type === 'reponse') { effet = await noterReponse(db, r, an); out.reponses++; }
          else if (an.type === 'rejet') { effet = await noterRejet(db, r, an); out.rejets++; }
          await db.pool.query(
            `INSERT INTO outreach_boite_messages (site, dossier, uid_validity, uid, message_id, recu_le, expediteur, objet, extrait, type, raison, mail_id, target_id, rapprochement, effet)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) ON CONFLICT DO NOTHING`,
            [siteId, a.dossier, validite, m.uid, an.message_id, an.date, an.expediteur, an.objet.slice(0, 300), an.extrait, an.type, an.raison || an.indice || null, r.mail_id, r.target_id, r.rapprochement, effet]);
        } catch (e) { out.erreurs.push(`message ${m.uid} : ${e.message}`); }
      }
    }
    await db.pool.query(
      `INSERT INTO outreach_boite_etat (site, dossier, uid_validity, dernier_uid, releve_le) VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (site, dossier) DO UPDATE SET uid_validity = $3,
         dernier_uid = GREATEST(CASE WHEN outreach_boite_etat.uid_validity = $3 THEN outreach_boite_etat.dernier_uid ELSE 0 END, $4), releve_le = NOW()`,
      [siteId, a.dossier, validite, max]);
  });
  return out;
}

let job = null;
function start(db) {
  const sites = sitesConfigures();
  if (!sites.length) { console.log('[Boîte outreach] aucune boîte réglée (OUTREACH_IMAP_HOST_<site> absent de .env) : réponses de netlinking à marquer à la main.'); return; }
  const cron = require('node-cron');
  let enCours = false;
  const tour = async () => {
    if (enCours) return; enCours = true;
    try {
      for (const s of sitesConfigures()) {
        try {
          const r = await releverSite(db, s);
          if (r.rapproches || r.erreurs.length) console.log(`[Boîte outreach ${s}] ${r.lus} lu(s), ${r.rapproches} rapproché(s) : ${r.reponses} réponse(s), ${r.rejets} rejet(s)${r.erreurs.length ? ` ; erreurs : ${r.erreurs.slice(0, 3).join(' | ')}` : ''}`);
        } catch (e) { console.error(`[Boîte outreach ${s}] relevé :`, e.message); }
      }
    } finally { enCours = false; }
  };
  if (job) job.stop();
  job = cron.schedule('*/15 * * * *', tour);
  setTimeout(tour, 2 * 60 * 1000);
  console.log(`[Boîte outreach] lecture seule des boîtes des sites ${sites.join(', ')} : premier relevé dans 2 min, puis toutes les 15 min.`);
}

module.exports = { acces, sitesConfigures, definirClient, analyser, rapprocher, idsDe, listerReponses, lireMessage, releverSite, start };
