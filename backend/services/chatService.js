// Messagerie du CRM, phase 1 : chat du site (widget chat.js) et boîte de réception.
//
// - Une conversation par visiteur du site (identifiant anonyme gardé par son navigateur) ; messages, notes internes
//   (jamais visibles du visiteur), réponses enregistrées, statut (ouverte : à moi de répondre ; en_attente : au
//   visiteur ; close).
// - Après le premier message, réponse automatique qui demande un email ou un téléphone ; avec un email, la
//   conversation est rattachée à la fiche prospect de cet email (créée sinon).
// - Visiteur parti (plus de signe du widget depuis 60 s) et réponse non lue après N minutes : elle lui est envoyée par
//   email, avec un lien qui rouvre la conversation (jeton dont seule l'empreinte est gardée).
// - Disponibilité : interrupteur (auto, disponible, indisponible) et plages horaires (heure de Paris).
// - Temps réel : bus d'événements en mémoire (un seul processus Node), servi en SSE et en attente longue.
// - Conservation limitée (12 mois par défaut), purge quotidienne ; suppression à la demande ; journal sans donnée
//   personnelle. Aucun service tiers, aucune API d'IA.
const crypto = require('crypto');
const { EventEmitter } = require('events');

const err = (status, message) => Object.assign(new Error(message), { status });
const TEXTE_MAX = 2000;
const PRESENCE_S = 60;                 // visiteur « parti » sans signe du widget depuis ce délai
const MESSAGES_PAR_MINUTE = 20;        // par visiteur
const CONVERSATIONS_PAR_HEURE = 5;     // nouvelles conversations par IP
const REPRISE_JOURS = 30;              // validité du lien « rouvrir la conversation »
const CANAUX = ['site', 'whatsapp', 'messenger', 'instagram'];
const STATUTS = ['ouverte', 'en_attente', 'close'];

// ---------- temps réel ----------
// Bus en mémoire, relayé entre processus par PostgreSQL (NOTIFY chat_evt) : un message écrit par un autre processus
// (script, connecteur, webhook) arrive aussi en direct au widget et au CRM. La notification ne porte que des
// identifiants ; le processus qui écoute relit le message en base.
const bus = new EventEmitter();
bus.setMaxListeners(0);
let version = 0;
const INSTANCE = crypto.randomBytes(6).toString('hex');
let poolNotif = null;
function emettre(evt) {
  version += 1;
  if (evt.visiteur_id && evt.message) bus.emit(`v:${evt.visiteur_id}`, evt);
  bus.emit('crm', { version, type: evt.type || 'maj', conversation_id: evt.conversation_id || null });
}
// evt.visiteur_id : événement pour le widget de ce visiteur ; toujours un signal pour le CRM (compteur, listes).
function signaler(evt = {}) {
  emettre(evt);
  if (poolNotif) {
    const charge = { o: INSTANCE, type: evt.type || 'maj', conversation_id: evt.conversation_id || null, visiteur_id: evt.message ? evt.visiteur_id : null, message_id: evt.message ? evt.message.id : null };
    poolNotif.query('SELECT pg_notify($1, $2)', ['chat_evt', JSON.stringify(charge)]).catch(() => {});
  }
}
/** Écoute des événements des autres processus (serveur du CRM). Se reconnecte seule après une coupure. */
async function ecouter(db) {
  let client;
  const relancer = () => { try { client && client.release(true); } catch { /* déjà rendu */ } client = null; setTimeout(() => ecouter(db).catch(() => {}), 5000); };
  try {
    client = await db.pool.connect();
    client.on('notification', async (n) => {
      let e; try { e = JSON.parse(n.payload); } catch { return; }
      if (!e || e.o === INSTANCE) return;
      let message = null;
      if (e.message_id && e.visiteur_id) {
        const m = (await db.pool.query("SELECT id, auteur, texte, cree_le FROM chat_messages WHERE id = $1 AND type = 'message'", [e.message_id]).catch(() => ({ rows: [] }))).rows[0];
        if (m) message = versPublic(m);
      }
      emettre({ type: e.type, conversation_id: e.conversation_id, visiteur_id: message ? e.visiteur_id : null, message });
    });
    client.on('error', relancer);
    await client.query('LISTEN chat_evt');
    return client;
  } catch (e) { relancer(); return null; }
}
const versionCourante = () => version;
/** Attente longue côté CRM : résout dès qu'un changement survient après `depuis`, sinon au bout du délai. */
function attendreCrm(depuis, delai = 25000) {
  if (Number(depuis) < version) return Promise.resolve({ version, change: true });
  return new Promise((ok) => {
    const fin = (e) => { clearTimeout(t); bus.off('crm', fin); ok({ version, change: !!e }); };
    const t = setTimeout(() => fin(null), delai);
    bus.on('crm', fin);
  });
}
/** Abonnement du widget : fn(evt) à chaque message visible pour ce visiteur. Renvoie la fonction de désabonnement. */
function abonner(visiteurId, fn) { bus.on(`v:${visiteurId}`, fn); return () => bus.off(`v:${visiteurId}`, fn); }

// ---------- tables ----------
const prets = new WeakSet();
async function assurerTables(q) {
  poolNotif = q;
  if (prets.has(q)) return;
  await q.query(`
    CREATE TABLE IF NOT EXISTS chat_conversations (
      id SERIAL PRIMARY KEY,
      canal TEXT NOT NULL DEFAULT 'site',
      visiteur_id UUID,
      contact_externe TEXT,
      source TEXT, page_url TEXT,
      statut TEXT NOT NULL DEFAULT 'ouverte',
      nom TEXT, email TEXT, telephone TEXT,
      lead_id INTEGER,
      non_lus INTEGER NOT NULL DEFAULT 0,
      dernier_message_le TIMESTAMPTZ, dernier_apercu TEXT,
      visiteur_present_le TIMESTAMPTZ,
      reprise_hash TEXT, reprise_expire_le TIMESTAMPTZ,
      ip_hash TEXT,
      derniere_entree_client_le TIMESTAMPTZ,
      cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(), close_le TIMESTAMPTZ
    );
    CREATE UNIQUE INDEX IF NOT EXISTS chat_conv_visiteur ON chat_conversations (visiteur_id) WHERE canal = 'site';
    CREATE UNIQUE INDEX IF NOT EXISTS chat_conv_externe ON chat_conversations (canal, contact_externe) WHERE contact_externe IS NOT NULL;
    CREATE INDEX IF NOT EXISTS chat_conv_liste ON chat_conversations (statut, dernier_message_le DESC);
    CREATE INDEX IF NOT EXISTS chat_conv_reprise ON chat_conversations (reprise_hash) WHERE reprise_hash IS NOT NULL;
    CREATE TABLE IF NOT EXISTS chat_messages (
      id BIGSERIAL PRIMARY KEY,
      conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
      auteur TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'message',
      texte TEXT NOT NULL,
      livraison TEXT, externe_id TEXT,
      email_envoye_le TIMESTAMPTZ, lu_le TIMESTAMPTZ,
      cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS chat_messages_conv ON chat_messages (conversation_id, id);
    CREATE TABLE IF NOT EXISTS chat_reglages (cle TEXT PRIMARY KEY, valeur JSONB NOT NULL, maj_le TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS chat_reponses (id SERIAL PRIMARY KEY, titre TEXT NOT NULL, texte TEXT NOT NULL, ordre INTEGER DEFAULT 0, cree_le TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS chat_suppressions (id SERIAL PRIMARY KEY, motif TEXT NOT NULL, conversations INTEGER, messages INTEGER, le TIMESTAMPTZ DEFAULT NOW());`);
  prets.add(q);
}

// ---------- réglages ----------
const SEMAINE = ['lun', 'mar', 'mer', 'jeu', 'ven', 'sam', 'dim'];
const JOURNEE = [['09:00', '12:30'], ['14:00', '18:30']];
const DEFAUTS = {
  disponibilite: { mode: 'auto', plages: { lun: JOURNEE, mar: JOURNEE, mer: JOURNEE, jeu: JOURNEE, ven: JOURNEE, sam: [], dim: [] } },
  textes: {
    titre: "L'équipe PixFeed",
    accueil: 'Bonjour. Une question ? Écrivez-nous ici, sans compte ni rendez-vous.',
    dispo: 'En ligne, réponse en général dans les 5 minutes',
    hors_dispo: 'Nous vous répondons dès notre retour',
    demande_contact: 'Merci, votre message est bien arrivé. Laissez votre email ou votre téléphone : si vous quittez la page, la réponse vous y sera envoyée.',
  },
  canaux: { whatsapp: { actif: false, lien: '' }, messenger: { actif: false, lien: '' }, instagram: { actif: false, lien: '' } },
  origines: [],
  conservation_mois: 12,
  politique_url: 'https://pixfeed.net/politique-de-confidentialite/',
  email_visiteur_apres_min: 2,
  son: true,
};
async function lireReglages(db) {
  await assurerTables(db.pool);
  const { rows } = await db.pool.query('SELECT cle, valeur FROM chat_reglages');
  const r = JSON.parse(JSON.stringify(DEFAUTS));
  for (const { cle, valeur } of rows) {
    if (!(cle in r)) continue;
    r[cle] = r[cle] && typeof r[cle] === 'object' && !Array.isArray(r[cle]) && valeur && typeof valeur === 'object' && !Array.isArray(valeur) ? { ...r[cle], ...valeur } : valeur;
  }
  return r;
}
const heure = (h) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(h || ''));
const lien = (u) => { if (!u) return ''; try { const x = new URL(String(u)); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; } };
/** Réglages modifiés (clés connues seulement, valeurs contrôlées). */
async function ecrireReglages(db, partiel = {}) {
  const actuels = await lireReglages(db);
  const a = {};
  if (partiel.disponibilite) {
    const d = partiel.disponibilite;
    const mode = d.mode ?? actuels.disponibilite.mode;
    if (!['auto', 'disponible', 'indisponible'].includes(mode)) throw err(400, 'disponibilité : auto, disponible ou indisponible');
    const plages = d.plages ? Object.fromEntries(SEMAINE.map((j) => {
      const l = Array.isArray(d.plages[j]) ? d.plages[j] : [];
      for (const p of l) if (!Array.isArray(p) || !heure(p[0]) || !heure(p[1]) || p[0] >= p[1]) throw err(400, `plage horaire invalide le ${j} (HH:MM à HH:MM)`);
      return [j, l.map((p) => [p[0], p[1]])];
    })) : actuels.disponibilite.plages;
    a.disponibilite = { mode, plages };
  }
  if (partiel.textes) {
    a.textes = { ...actuels.textes };
    for (const k of Object.keys(DEFAUTS.textes)) if (typeof partiel.textes[k] === 'string') { const t = nettoyer(partiel.textes[k]).slice(0, 400); if (t) a.textes[k] = t; }
  }
  if (partiel.canaux) {
    a.canaux = { ...actuels.canaux };
    for (const k of Object.keys(DEFAUTS.canaux)) {
      const c = partiel.canaux[k];
      if (!c) continue;
      const l = lien(c.lien ?? actuels.canaux[k].lien);
      if (l === null) throw err(400, `${k} : lien invalide (https://…)`);
      a.canaux[k] = { actif: !!c.actif && !!l, lien: l };
    }
  }
  if (partiel.origines) {
    const o = [].concat(partiel.origines).map((x) => String(x).trim().replace(/\/+$/, '')).filter(Boolean);
    for (const x of o) if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(x)) throw err(400, `origine invalide : ${x} (https://domaine.fr)`);
    a.origines = [...new Set(o)];
  }
  if (partiel.conservation_mois !== undefined) {
    const n = Number(partiel.conservation_mois);
    if (!Number.isInteger(n) || n < 1 || n > 60) throw err(400, 'conservation : de 1 à 60 mois');
    a.conservation_mois = n;
  }
  if (partiel.politique_url !== undefined) { const l = lien(partiel.politique_url); if (!l) throw err(400, 'politique de confidentialité : lien https:// requis'); a.politique_url = l; }
  if (partiel.email_visiteur_apres_min !== undefined) {
    const n = Number(partiel.email_visiteur_apres_min);
    if (!Number.isInteger(n) || n < 1 || n > 120) throw err(400, 'délai avant email : de 1 à 120 minutes');
    a.email_visiteur_apres_min = n;
  }
  if (partiel.son !== undefined) a.son = !!partiel.son;
  for (const [cle, valeur] of Object.entries(a)) {
    await db.pool.query('INSERT INTO chat_reglages (cle, valeur) VALUES ($1, $2) ON CONFLICT (cle) DO UPDATE SET valeur = EXCLUDED.valeur, maj_le = NOW()', [cle, JSON.stringify(valeur)]);
  }
  origineCache = null;
  signaler({ type: 'reglages' });
  return lireReglages(db);
}

// Disponible maintenant ? Interrupteur, sinon plages horaires de Paris.
function disponible(reglages, maintenant = new Date()) {
  const d = reglages.disponibilite;
  if (d.mode === 'disponible') return true;
  if (d.mode === 'indisponible') return false;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(maintenant).map((p) => [p.type, p.value]));
  const jour = { Mon: 'lun', Tue: 'mar', Wed: 'mer', Thu: 'jeu', Fri: 'ven', Sat: 'sam', Sun: 'dim' }[parts.weekday];
  const hm = `${parts.hour}:${parts.minute}`;
  return (d.plages[jour] || []).some(([a, b]) => hm >= a && hm < b);
}

// Origines autorisées pour le widget : variable CHAT_ORIGINS (par défaut pixfeed.net) + réglages.
let origineCache = null;
async function originesAutorisees(db) {
  if (origineCache && origineCache.expire > Date.now()) return origineCache.liste;
  const env = (process.env.CHAT_ORIGINS || 'https://pixfeed.net,https://www.pixfeed.net').split(',').map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean);
  const r = await lireReglages(db).catch(() => DEFAUTS);
  const liste = [...new Set([...env, ...(r.origines || [])])];
  origineCache = { liste, expire: Date.now() + 60000 };
  return liste;
}

/** Ce que le widget affiche (aucun secret). */
async function configPublique(db, maintenant = new Date()) {
  const r = await lireReglages(db);
  const dispo = disponible(r, maintenant);
  return {
    titre: r.textes.titre, accueil: r.textes.accueil, disponible: dispo, entete: dispo ? r.textes.dispo : r.textes.hors_dispo,
    canaux: Object.entries(r.canaux).filter(([, c]) => c.actif && c.lien).map(([canal, c]) => ({ canal, lien: c.lien })),
    politique_url: r.politique_url, reservation: false,
  };
}

// ---------- outils ----------
// Texte brut : caractères de contrôle retirés (sauf retours à la ligne), espaces normalisés. Le HTML reste du texte :
// il n'est jamais interprété (affichage par textContent dans le widget, échappé par React dans le CRM, échappé dans
// les emails).
const CONTROLES = new RegExp('[' + String.fromCharCode(0) + '-' + String.fromCharCode(8) + String.fromCharCode(11, 12) + String.fromCharCode(14) + '-' + String.fromCharCode(31, 127) + ']', 'g');
function nettoyer(t) {
  return String(t ?? '').replace(/\r\n?/g, '\n').replace(CONTROLES, '').replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const empreinte = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
const empreinteIp = (ip) => (ip ? empreinte(`${process.env.CHAT_SEL_IP || process.env.JWT_SECRET || 'pixfeed'}|${ip}`) : null);
const urlPage = (u) => { const l = lien(u); return l && l.length <= 500 ? l : null; };
const source = (s) => nettoyer(s).replace(/[^\p{L}\p{N} ._:/-]/gu, '').slice(0, 80) || null;
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z]{2,}$/i;
/** Email ou téléphone laissé par le visiteur. */
function lireContact(v) {
  const t = nettoyer(v).slice(0, 200);
  if (EMAIL.test(t)) return { email: t.toLowerCase() };
  const tel = t.replace(/[\s.()-]/g, '');
  if (/^\+?\d{9,15}$/.test(tel)) return { telephone: tel };
  return null;
}
// Message tel que le widget le voit : jamais une note, jamais un identifiant interne inutile.
// auto : réponse automatique (la demande d'email, sa confirmation) ; le widget y raccroche le champ email au retour.
const versPublic = (m) => ({ id: Number(m.id), auteur: m.auteur === 'visiteur' ? 'visiteur' : 'pixfeed', texte: m.texte, cree_le: m.cree_le, ...(m.auteur === 'auto' ? { auto: true } : {}) });

async function conversationDuVisiteur(db, visiteurId) {
  if (!UUID.test(String(visiteurId || ''))) return null;
  return (await db.pool.query("SELECT * FROM chat_conversations WHERE canal = 'site' AND visiteur_id = $1", [visiteurId])).rows[0] || null;
}
async function messagesPublics(db, convId, apres = 0) {
  const { rows } = await db.pool.query("SELECT id, auteur, texte, cree_le FROM chat_messages WHERE conversation_id = $1 AND type = 'message' AND id > $2 ORDER BY id LIMIT 200", [convId, Number(apres) || 0]);
  return rows.map(versPublic);
}
// Présence : le widget s'est manifesté (au plus une écriture toutes les 15 s).
async function toucher(db, convId) {
  await db.pool.query("UPDATE chat_conversations SET visiteur_present_le = NOW() WHERE id = $1 AND (visiteur_present_le IS NULL OR visiteur_present_le < NOW() - INTERVAL '15 seconds')", [convId]);
}
const etatPublic = (c) => (c ? { contact_connu: !!(c.email || c.telephone), statut: c.statut } : null);

// ---------- côté visiteur ----------
/** Ouvre ou reprend : par le jeton du lien envoyé par email, sinon par l'identifiant du navigateur. */
async function ouvrir(db, { visiteur_id: vid = null, reprise = null } = {}) {
  await assurerTables(db.pool);
  let conv = null;
  if (reprise) {
    conv = (await db.pool.query("SELECT * FROM chat_conversations WHERE canal = 'site' AND reprise_hash = $1 AND reprise_expire_le > NOW()", [empreinte(reprise)])).rows[0] || null;
    if (!conv) throw err(404, 'lien expiré : écrivez-nous un nouveau message');
  } else conv = await conversationDuVisiteur(db, vid);
  const visiteurId = conv ? conv.visiteur_id : (UUID.test(String(vid || '')) ? vid : crypto.randomUUID());
  if (conv) await toucher(db, conv.id);
  return { visiteur_id: visiteurId, conversation: etatPublic(conv), messages: conv ? await messagesPublics(db, conv.id) : [] };
}

async function ajouterMessage(db, convId, { auteur, texte, type = 'message', livraison = null }) {
  poolNotif = db.pool;
  return (await db.pool.query('INSERT INTO chat_messages (conversation_id, auteur, type, texte, livraison) VALUES ($1, $2, $3, $4, $5) RETURNING *', [convId, auteur, type, texte, livraison])).rows[0];
}

/** Message du visiteur. piege : champ invisible rempli par un robot → accepté en apparence, rien gardé. */
async function envoyerVisiteur(db, { visiteur_id: vid, texte, source: src = null, page_url: page = null, ip = null, piege = null } = {}) {
  await assurerTables(db.pool);
  if (piege) return { visiteur_id: vid, message: { id: 0, auteur: 'visiteur', texte: nettoyer(texte).slice(0, TEXTE_MAX), cree_le: new Date().toISOString() }, ignore: true };
  if (!UUID.test(String(vid || ''))) throw err(400, 'visiteur inconnu : rechargez la page');
  const t = nettoyer(texte);
  if (!t) throw err(400, 'message vide');
  if (t.length > TEXTE_MAX) throw err(413, `message trop long (${TEXTE_MAX} caractères au plus)`);
  let conv = await conversationDuVisiteur(db, vid);
  if (!conv) {
    const ipHash = empreinteIp(ip);
    if (ipHash) {
      const n = (await db.pool.query("SELECT COUNT(*)::int AS n FROM chat_conversations WHERE ip_hash = $1 AND cree_le > NOW() - INTERVAL '1 hour'", [ipHash])).rows[0].n;
      if (n >= CONVERSATIONS_PAR_HEURE) throw err(429, 'trop de conversations ouvertes depuis votre connexion : réessayez dans une heure');
    }
    conv = (await db.pool.query(
      `INSERT INTO chat_conversations (canal, visiteur_id, source, page_url, ip_hash) VALUES ('site', $1, $2, $3, $4)
       ON CONFLICT (visiteur_id) WHERE canal = 'site' DO UPDATE SET source = chat_conversations.source RETURNING *`,
      [vid, source(src), urlPage(page), ipHash])).rows[0];
  } else {
    const n = (await db.pool.query("SELECT COUNT(*)::int AS n FROM chat_messages WHERE conversation_id = $1 AND auteur = 'visiteur' AND cree_le > NOW() - INTERVAL '1 minute'", [conv.id])).rows[0].n;
    if (n >= MESSAGES_PAR_MINUTE) throw err(429, 'trop de messages en une minute : patientez un instant');
  }
  const m = await ajouterMessage(db, conv.id, { auteur: 'visiteur', texte: t });
  await db.pool.query(
    `UPDATE chat_conversations SET statut = 'ouverte', close_le = NULL, non_lus = non_lus + 1, dernier_message_le = NOW(), dernier_apercu = $2, visiteur_present_le = NOW(),
       page_url = COALESCE($3, page_url), source = COALESCE(source, $4) WHERE id = $1`, [conv.id, t.slice(0, 120), urlPage(page), source(src)]);
  // Premier message sans contact connu : réponse automatique qui le demande (une fois).
  let auto = null;
  if (!conv.email && !conv.telephone) {
    const deja = (await db.pool.query("SELECT 1 FROM chat_messages WHERE conversation_id = $1 AND auteur = 'auto' LIMIT 1", [conv.id])).rows.length;
    if (!deja) {
      const r = await lireReglages(db);
      auto = await ajouterMessage(db, conv.id, { auteur: 'auto', texte: r.textes.demande_contact, livraison: 'site' });
    }
  }
  signaler({ type: 'message', conversation_id: conv.id });
  if (auto) signaler({ type: 'message', conversation_id: conv.id, visiteur_id: vid, message: versPublic(auto) });
  return { visiteur_id: vid, message: versPublic(m), auto: auto ? versPublic(auto) : null, demander_contact: !!auto };
}

/** Email ou téléphone laissé par le visiteur ; avec un email, rattachement à la fiche prospect. */
async function contactVisiteur(db, { visiteur_id: vid, contact } = {}) {
  poolNotif = db.pool;
  const conv = await conversationDuVisiteur(db, vid);
  if (!conv) throw err(404, 'écrivez d\'abord votre message');
  const c = lireContact(contact);
  if (!c) throw err(400, 'email ou téléphone non reconnu');
  await db.pool.query('UPDATE chat_conversations SET email = COALESCE($2, email), telephone = COALESCE($3, telephone) WHERE id = $1', [conv.id, c.email || null, c.telephone || null]);
  if (c.email) await lierFiche(db, conv.id).catch((e) => console.error('[Messagerie] fiche prospect :', e.message));
  const conf = await ajouterMessage(db, conv.id, { auteur: 'auto', texte: c.email ? `C'est noté : ${c.email}. Nous vous répondons ici, ou à cette adresse si vous êtes parti.` : `C'est noté : ${c.telephone}. Nous vous répondons ici, ou nous vous rappelons si vous êtes parti.`, livraison: 'site' });
  signaler({ type: 'contact', conversation_id: conv.id });
  signaler({ type: 'message', conversation_id: conv.id, visiteur_id: vid, message: versPublic(conf) });
  return { ok: true, message: versPublic(conf), conversation: etatPublic({ ...conv, ...c }) };
}

/** Nouveaux messages pour le widget (après l'identifiant `apres`) ; vaut signe de présence. */
async function lirePublic(db, { visiteur_id: vid, apres = 0 } = {}) {
  const conv = await conversationDuVisiteur(db, vid);
  if (!conv) return { messages: [], conversation: null };
  await toucher(db, conv.id);
  return { messages: await messagesPublics(db, conv.id, apres), conversation: etatPublic(conv) };
}
/** Attente longue du widget : répond dès qu'un message arrive, sinon au bout du délai (repli sans SSE). */
async function attendrePublic(db, { visiteur_id: vid, apres = 0, delai = 25000 } = {}) {
  const r = await lirePublic(db, { visiteur_id: vid, apres });
  if (r.messages.length || !UUID.test(String(vid || ''))) return r;
  await new Promise((ok) => { let stop = null; const t = setTimeout(() => { stop(); ok(); }, delai); stop = abonner(vid, () => { clearTimeout(t); stop(); ok(); }); });
  return lirePublic(db, { visiteur_id: vid, apres });
}
/** Le visiteur a lu mes réponses jusqu'à `jusqua` (plus d'email pour celles-là). */
async function marquerLuVisiteur(db, { visiteur_id: vid, jusqua } = {}) {
  poolNotif = db.pool;
  const conv = await conversationDuVisiteur(db, vid);
  if (!conv) return { lus: 0 };
  const r = await db.pool.query("UPDATE chat_messages SET lu_le = NOW() WHERE conversation_id = $1 AND auteur <> 'visiteur' AND id <= $2 AND lu_le IS NULL", [conv.id, Number(jusqua) || 0]);
  await toucher(db, conv.id);
  if (r.rowCount) signaler({ type: 'lu', conversation_id: conv.id });
  return { lus: r.rowCount };
}

// ---------- fiche prospect ----------
/** Conversation avec un email : rattachée à la fiche qui porte cet email, sinon une fiche est créée. */
async function lierFiche(db, convId) {
  poolNotif = db.pool;
  const c = (await db.pool.query('SELECT * FROM chat_conversations WHERE id = $1', [convId])).rows[0];
  if (!c || !c.email) throw err(400, 'aucun email connu pour cette conversation');
  if (c.lead_id && (await db.pool.query('SELECT 1 FROM leads WHERE id = $1', [c.lead_id])).rows.length) return { lead_id: c.lead_id, cree: false };
  const ex = (await db.pool.query('SELECT id, phone FROM leads WHERE LOWER(email) = LOWER($1) ORDER BY id LIMIT 1', [c.email])).rows[0];
  let id, cree = false;
  if (ex) {
    id = ex.id;
    if (!ex.phone && c.telephone) await db.pool.query('UPDATE leads SET phone = $2, updated_at = NOW() WHERE id = $1', [id, c.telephone]);
  } else {
    const notes = `Contact venu du chat du site${c.source ? ` (page ${c.source})` : ''}${c.page_url ? ` : ${c.page_url}` : ''}. Conversation dans l'onglet Messagerie.`;
    id = (await db.pool.query(
      `INSERT INTO leads (name, type, status, source, notes, email, phone, relation_status, created_at, updated_at)
       VALUES ($1, 'company', 'nouveau', $2, $3, $4, $5, 'nouveau', NOW(), NOW()) RETURNING id`,
      [c.nom || c.email, `Chat : ${c.source || 'site'}`, notes, c.email, c.telephone || null])).rows[0].id;
    cree = true;
  }
  await db.pool.query('UPDATE chat_conversations SET lead_id = $2 WHERE id = $1', [convId, id]);
  signaler({ type: 'fiche', conversation_id: convId });
  return { lead_id: id, cree };
}

// ---------- côté CRM ----------
const presentSql = `(c.visiteur_present_le IS NOT NULL AND c.visiteur_present_le > NOW() - INTERVAL '${PRESENCE_S} seconds')`;
async function lister(db, { canal = null, statut = null, q = null, limite = 200 } = {}) {
  await assurerTables(db.pool);
  if (canal && !CANAUX.includes(canal)) throw err(400, `canal : ${CANAUX.join(', ')}`);
  if (statut && !STATUTS.includes(statut)) throw err(400, `statut : ${STATUTS.join(', ')}`);
  const motif = q ? `%${String(q).slice(0, 80)}%` : null;
  const { rows } = await db.pool.query(
    `SELECT c.id, c.canal, c.source, c.statut, c.nom, c.email, c.telephone, c.lead_id, c.non_lus, c.dernier_message_le, c.dernier_apercu, c.cree_le,
            ${presentSql} AS visiteur_present, l.name AS lead_nom
       FROM chat_conversations c LEFT JOIN leads l ON l.id = c.lead_id
      WHERE ($1::text IS NULL OR c.canal = $1) AND ($2::text IS NULL OR c.statut = $2)
        AND ($3::text IS NULL OR c.email ILIKE $3 OR c.telephone ILIKE $3 OR c.nom ILIKE $3 OR c.source ILIKE $3 OR c.dernier_apercu ILIKE $3)
      ORDER BY c.dernier_message_le DESC NULLS LAST, c.id DESC LIMIT $4`, [canal, statut, motif, Math.min(500, Number(limite) || 200)]);
  const totaux = (await db.pool.query('SELECT statut, COUNT(*)::int AS n, SUM(non_lus)::int AS non_lus FROM chat_conversations GROUP BY statut')).rows;
  return { conversations: rows.map((c) => ({ ...c, a_rappeler: !!c.telephone && !c.email })), totaux: Object.fromEntries(totaux.map((t) => [t.statut, t.n])), version };
}
async function compteur(db) {
  await assurerTables(db.pool);
  const r = (await db.pool.query('SELECT COALESCE(SUM(non_lus), 0)::int AS non_lus, COUNT(*) FILTER (WHERE non_lus > 0)::int AS conversations FROM chat_conversations')).rows[0];
  return { non_lus: r.non_lus, conversations: r.conversations, version };
}
/** Fil complet (notes comprises) ; ouvrir la conversation marque les messages du visiteur comme lus. */
async function detail(db, id, { marquerLu = true } = {}) {
  await assurerTables(db.pool);
  const c = (await db.pool.query(`SELECT c.*, ${presentSql} AS visiteur_present, l.name AS lead_nom, l.relation_status AS lead_statut FROM chat_conversations c LEFT JOIN leads l ON l.id = c.lead_id WHERE c.id = $1`, [Number(id)])).rows[0];
  if (!c) throw err(404, 'conversation introuvable');
  if (marquerLu && c.non_lus) {
    await db.pool.query("UPDATE chat_messages SET lu_le = NOW() WHERE conversation_id = $1 AND auteur = 'visiteur' AND lu_le IS NULL", [c.id]);
    await db.pool.query('UPDATE chat_conversations SET non_lus = 0 WHERE id = $1', [c.id]);
    c.non_lus = 0;
    signaler({ type: 'lu', conversation_id: c.id });
  }
  const messages = (await db.pool.query('SELECT id, auteur, type, texte, livraison, email_envoye_le, lu_le, cree_le FROM chat_messages WHERE conversation_id = $1 ORDER BY id', [c.id])).rows.map((m) => ({ ...m, id: Number(m.id) }));
  const { reprise_hash: _r, ip_hash: _i, visiteur_id: _v, ...conv } = c;
  return { conversation: { ...conv, a_rappeler: !!c.telephone && !c.email }, messages };
}
/** Ma réponse (partie vers le widget, puis par email si le visiteur est parti) ou une note interne. */
async function repondre(db, id, { texte, note = false } = {}) {
  poolNotif = db.pool;
  const c = (await db.pool.query('SELECT * FROM chat_conversations WHERE id = $1', [Number(id)])).rows[0];
  if (!c) throw err(404, 'conversation introuvable');
  const t = nettoyer(texte);
  if (!t) throw err(400, 'message vide');
  if (t.length > TEXTE_MAX * 2) throw err(413, `message trop long (${TEXTE_MAX * 2} caractères au plus)`);
  if (!note && c.canal !== 'site') throw err(501, `canal ${c.canal} : réponse disponible en phase 2 ou 3`);
  const m = await ajouterMessage(db, c.id, { auteur: 'moi', type: note ? 'note' : 'message', texte: t, livraison: note ? null : 'site' });
  if (!note) {
    await db.pool.query(`UPDATE chat_conversations SET statut = 'en_attente', close_le = NULL, dernier_message_le = NOW(), dernier_apercu = $2 WHERE id = $1`, [c.id, `Vous : ${t.slice(0, 110)}`]);
    signaler({ type: 'message', conversation_id: c.id, visiteur_id: c.visiteur_id, message: versPublic(m) });
  } else signaler({ type: 'note', conversation_id: c.id });
  return { message: { ...m, id: Number(m.id) } };
}
async function changerStatut(db, id, statut) {
  poolNotif = db.pool;
  if (!STATUTS.includes(statut)) throw err(400, `statut : ${STATUTS.join(', ')}`);
  const r = await db.pool.query(`UPDATE chat_conversations SET statut = $2, close_le = CASE WHEN $2 = 'close' THEN NOW() ELSE NULL END WHERE id = $1 RETURNING id, statut`, [Number(id), statut]);
  if (!r.rowCount) throw err(404, 'conversation introuvable');
  signaler({ type: 'statut', conversation_id: Number(id) });
  return r.rows[0];
}
/** Suppression à la demande (conversation et messages) ; la fiche prospect n'est pas touchée. */
async function supprimer(db, id, { motif = 'demande du visiteur' } = {}) {
  poolNotif = db.pool;
  const n = (await db.pool.query('SELECT COUNT(*)::int AS n FROM chat_messages WHERE conversation_id = $1', [Number(id)])).rows[0].n;
  const r = await db.pool.query('DELETE FROM chat_conversations WHERE id = $1', [Number(id)]);
  if (!r.rowCount) throw err(404, 'conversation introuvable');
  await db.pool.query('INSERT INTO chat_suppressions (motif, conversations, messages) VALUES ($1, 1, $2)', [String(motif || 'demande du visiteur').slice(0, 80), n]);
  signaler({ type: 'suppression', conversation_id: Number(id) });
  return { supprime: true, messages: n };
}

// Réponses enregistrées.
async function reponses(db) { await assurerTables(db.pool); return (await db.pool.query('SELECT * FROM chat_reponses ORDER BY ordre, id')).rows; }
async function enregistrerReponse(db, { id = null, titre, texte, ordre = 0 } = {}) {
  await assurerTables(db.pool);
  const ti = nettoyer(titre).slice(0, 80), te = nettoyer(texte);
  if (!ti || !te) throw err(400, 'titre et texte requis');
  if (te.length > TEXTE_MAX) throw err(413, `texte trop long (${TEXTE_MAX} caractères au plus)`);
  const r = id
    ? await db.pool.query('UPDATE chat_reponses SET titre = $2, texte = $3, ordre = $4 WHERE id = $1 RETURNING *', [Number(id), ti, te, Number(ordre) || 0])
    : await db.pool.query('INSERT INTO chat_reponses (titre, texte, ordre) VALUES ($1, $2, $3) RETURNING *', [ti, te, Number(ordre) || 0]);
  if (!r.rowCount) throw err(404, 'réponse introuvable');
  return r.rows[0];
}
async function supprimerReponse(db, id) { const r = await db.pool.query('DELETE FROM chat_reponses WHERE id = $1', [Number(id)]); if (!r.rowCount) throw err(404, 'réponse introuvable'); return { supprime: true }; }

// ---------- tâches planifiées ----------
const echapper = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function lienReprise(pageUrl, jeton) {
  let u;
  try { u = new URL(pageUrl || 'https://pixfeed.net/'); } catch { u = new URL('https://pixfeed.net/'); }
  u.searchParams.set('pfc', jeton);
  u.hash = '';
  return u.href;
}
/**
 * Mes réponses non lues, visiteur parti : envoyées par email (une fois), avec un lien qui rouvre la conversation.
 * envoyer : fonction d'envoi ({ to, subject, text, html }), emailService par défaut.
 */
async function envoyerEmailsAbsents(db, { envoyer = null } = {}) {
  await assurerTables(db.pool);
  const r = await lireReglages(db);
  const { rows } = await db.pool.query(
    `SELECT c.* FROM chat_conversations c
      WHERE c.canal = 'site' AND c.email IS NOT NULL AND NOT ${presentSql}
        AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.conversation_id = c.id AND m.auteur = 'moi' AND m.type = 'message' AND m.lu_le IS NULL
                     AND m.email_envoye_le IS NULL AND m.cree_le < NOW() - make_interval(mins => $1))`, [r.email_visiteur_apres_min]);
  const envoi = envoyer || ((o) => require('./emailService').sendEmail(o));
  const out = [];
  for (const c of rows) {
    const msgs = (await db.pool.query("SELECT id, texte FROM chat_messages WHERE conversation_id = $1 AND auteur = 'moi' AND type = 'message' AND lu_le IS NULL AND email_envoye_le IS NULL ORDER BY id", [c.id])).rows;
    if (!msgs.length) continue;
    const jeton = crypto.randomBytes(24).toString('base64url');
    const url = lienReprise(c.page_url, jeton);
    const corps = msgs.map((m) => m.texte).join('\n\n');
    const text = `Bonjour,\n\nVous nous avez écrit sur pixfeed.net. Voici notre réponse :\n\n${corps}\n\nPour nous répondre, rouvrez la conversation : ${url}\n(ou répondez simplement à cet email)\n\n${r.textes.titre}`;
    const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#0f172a;max-width:560px">
<p>Bonjour,</p><p>Vous nous avez écrit sur pixfeed.net. Voici notre réponse :</p>
<div style="background:#f5f0e8;border-radius:12px;padding:14px 16px;white-space:pre-line">${echapper(corps)}</div>
<p style="margin:22px 0"><a href="${echapper(url)}" style="background:#8e44ad;color:#fff;text-decoration:none;padding:11px 20px;border-radius:60px;font-weight:600">Rouvrir la conversation</a></p>
<p style="color:#64748b;font-size:13px">Vous pouvez aussi répondre simplement à cet email.</p><p>${echapper(r.textes.titre)}</p></div>`;
    try {
      await envoi({ to: c.email, subject: 'Réponse à votre message sur pixfeed.net', text, html });
      await db.pool.query(`UPDATE chat_conversations SET reprise_hash = $2, reprise_expire_le = NOW() + INTERVAL '${REPRISE_JOURS} days' WHERE id = $1`, [c.id, empreinte(jeton)]);
      await db.pool.query("UPDATE chat_messages SET email_envoye_le = NOW(), livraison = 'site+email' WHERE id = ANY($1::bigint[])", [msgs.map((m) => m.id)]);
      signaler({ type: 'email', conversation_id: c.id });
      out.push({ conversation_id: c.id, messages: msgs.length });
    } catch (e) {
      console.error('[Messagerie] email au visiteur :', e.message);
      await db.pool.query("UPDATE chat_messages SET livraison = 'site (email en échec)' WHERE id = ANY($1::bigint[])", [msgs.map((m) => m.id)]);
      out.push({ conversation_id: c.id, erreur: e.message });
    }
  }
  return out;
}
/** Purge : conversations sans message depuis la durée de conservation ; journal sans donnée personnelle. */
async function purger(db) {
  await assurerTables(db.pool);
  const r = await lireReglages(db);
  const { rows } = await db.pool.query(
    `WITH vieilles AS (SELECT id FROM chat_conversations WHERE COALESCE(dernier_message_le, cree_le) < NOW() - make_interval(months => $1)),
          n AS (SELECT COUNT(*)::int AS messages FROM chat_messages WHERE conversation_id IN (SELECT id FROM vieilles)),
          d AS (DELETE FROM chat_conversations WHERE id IN (SELECT id FROM vieilles) RETURNING id)
     SELECT (SELECT COUNT(*)::int FROM d) AS conversations, (SELECT messages FROM n) AS messages`, [r.conservation_mois]);
  const { conversations, messages } = rows[0];
  if (conversations) {
    await db.pool.query("INSERT INTO chat_suppressions (motif, conversations, messages) VALUES ('purge (conservation)', $1, $2)", [conversations, messages]);
    signaler({ type: 'suppression' });
  }
  return { conversations, messages, conservation_mois: r.conservation_mois };
}

// Texte « disponible » encore à l'ancienne valeur par défaut (enregistré tel quel depuis les Réglages) : nouvelle
// valeur. Un texte personnalisé n'est jamais touché.
async function migrerTextes(db) {
  await assurerTables(db.pool);
  const r = await db.pool.query(`UPDATE chat_reglages SET valeur = jsonb_set(valeur, '{dispo}', to_jsonb($1::text)), maj_le = NOW()
      WHERE cle = 'textes' AND valeur->>'dispo' = $2`, [DEFAUTS.textes.dispo, "En ligne, réponse en général dans l'heure"]);
  return r.rowCount;
}
function start(db) {
  const cron = require('node-cron');
  assurerTables(db.pool).then(() => migrerTextes(db)).catch((e) => console.error('[Messagerie] tables :', e.message));
  ecouter(db).catch((e) => console.error('[Messagerie] écoute :', e.message));
  cron.schedule('* * * * *', () => envoyerEmailsAbsents(db).catch((e) => console.error('[Messagerie] emails :', e.message)), { timezone: 'Europe/Paris' });
  cron.schedule('12 4 * * *', () => purger(db).then((r) => { if (r.conversations) console.log(`[Messagerie] purge : ${r.conversations} conversation(s), ${r.messages} message(s)`); }).catch((e) => console.error('[Messagerie] purge :', e.message)), { timezone: 'Europe/Paris' });
}

module.exports = {
  assurerTables, lireReglages, ecrireReglages, disponible, configPublique, originesAutorisees, nettoyer, lireContact,
  ouvrir, envoyerVisiteur, contactVisiteur, lirePublic, attendrePublic, marquerLuVisiteur, conversationDuVisiteur, toucher,
  lierFiche, lister, compteur, detail, repondre, changerStatut, supprimer, reponses, enregistrerReponse, supprimerReponse,
  envoyerEmailsAbsents, purger, start, ecouter, migrerTextes, attendreCrm, abonner, versionCourante, messagesPublics, TEXTE_MAX, DEFAUTS,
};
