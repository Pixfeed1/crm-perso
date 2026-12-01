// Expéditeur des mails de netlinking, par site (jurojin.net : site 2). Tout vient de backend/.env :
//   OUTREACH_SMTP_HOST_<site>, OUTREACH_SMTP_PORT_<site> (465 par défaut), OUTREACH_SMTP_USER_<site>,
//   OUTREACH_SMTP_PASSWORD_<site>, OUTREACH_FROM_<site> (ex. « Jurojin <contact@jurojin.net> »),
//   OUTREACH_REPLY_TO_<site> (facultatif, sinon l'expéditeur), OUTREACH_PLAFOND_<site> (15 par jour par défaut),
//   OUTREACH_SIGNATURE_<site> (facultatif : chemin du HTML de signature, sinon config/signatures/site-<site>.html).
// Les identifiants ne sont jamais en base ni renvoyés. Un site sans ces réglages n'envoie rien par ce module, sauf
// pixfeed.net (site 15, ou OUTREACH_SITE_CRM) : sans réglage propre, il prend la boîte d'envoi du CRM (EMAIL_HOST,
// EMAIL_PORT, EMAIL_USER, EMAIL_PASSWORD, EMAIL_USE_SSL : celle des devis et des campagnes) et la signature choisie
// dans les Paramètres du CRM (sauf fichier config/signatures/site-15.html, prioritaire).
// Aucun suivi : ni redirection de clic, ni pixel, ni lien de désinscription vers le CRM ; Message-ID au nom
// du domaine de l'expéditeur. Rien dans le mail ne mène au CRM.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const nodemailer = require('nodemailer');

const env = (k, site) => (process.env[`${k}_${site}`] || '').trim();

const SITE_CRM = () => Number(process.env.OUTREACH_SITE_CRM || 15);
// pixfeed.net sans réglage propre : la boîte d'envoi du CRM (devis, campagnes), avec ses réglages TLS habituels.
function configCrm(s) {
  const host = (process.env.EMAIL_HOST || '').trim(), user = (process.env.EMAIL_USER || '').trim(), pass = process.env.EMAIL_PASSWORD || '';
  if (s !== SITE_CRM() || !host || !user || !pass) return null;
  const port = Number(process.env.EMAIL_PORT) || 587;
  const from = env('OUTREACH_FROM', s) || `Pixfeed <${(process.env.EMAIL_FROM || user).trim()}>`;
  const adresse = (/<([^>]+)>/.exec(from) || [null, from])[1].trim().toLowerCase();
  return {
    site_id: s, host, port, secure: process.env.EMAIL_USE_SSL === 'true' || port === 465, tlsSouple: true, user, pass, from, adresse, domaine: adresse.split('@')[1],
    reply_to: env('OUTREACH_REPLY_TO', s) || from, plafond: Math.max(1, Number(env('OUTREACH_PLAFOND', s) || 15)),
    fichierSignature: env('OUTREACH_SIGNATURE', s) || path.join(__dirname, '..', 'config', 'signatures', `site-${s}.html`),
    boiteCrm: true,
  };
}

function config(siteId) {
  const s = Number(siteId);
  const host = env('OUTREACH_SMTP_HOST', s), user = env('OUTREACH_SMTP_USER', s), pass = env('OUTREACH_SMTP_PASSWORD', s), from = env('OUTREACH_FROM', s);
  if (!host || !user || !pass || !from) return configCrm(s);
  const adresse = (/<([^>]+)>/.exec(from) || [null, from])[1].trim().toLowerCase();
  const port = Number(env('OUTREACH_SMTP_PORT', s) || 465);
  const fichierSignature = env('OUTREACH_SIGNATURE', s) || path.join(__dirname, '..', 'config', 'signatures', `site-${s}.html`);
  return {
    site_id: s, host, port, user, pass, from, adresse, domaine: adresse.split('@')[1],
    reply_to: env('OUTREACH_REPLY_TO', s) || from,
    plafond: Math.max(1, Number(env('OUTREACH_PLAFOND', s) || 15)),
    fichierSignature
  };
}

// Sites qui ont un expéditeur réglé (pour l'écran : quels sites passent par ce module).
function sitesConfigures() {
  const ids = new Set();
  for (const k of Object.keys(process.env)) { const m = /^OUTREACH_SMTP_HOST_(\d+)$/.exec(k); if (m) ids.add(Number(m[1])); }
  ids.add(SITE_CRM());
  return [...ids].filter((id) => config(id)).map((id) => { const c = config(id); return { site_id: id, expediteur: c.adresse, plafond: c.plafond, signature: fs.existsSync(c.fichierSignature) || !!c.boiteCrm, boite: c.boiteCrm ? 'boîte du CRM' : 'boîte du site' }; });
}

function signature(c) {
  try { const h = fs.readFileSync(c.fichierSignature, 'utf8').trim(); return h || null; } catch { return null; }
}
// Signature de l'envoi : fichier du site ; pour la boîte du CRM, sinon celle choisie dans les Paramètres du CRM.
async function signatureEnvoi(db, c) {
  const f = signature(c);
  if (f || !c.boiteCrm) return f;
  const r = await db.pool.query('SELECT email_signature FROM company_settings LIMIT 1').catch(() => ({ rows: [] }));
  const sig = r.rows[0] && r.rows[0].email_signature;
  return (sig && String(sig).trim()) || require('./emailService').getDefaultSignature().trim();
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const texteDe = (html) => String(html).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\n{3,}/g, '\n\n').trim();

// Message prêt à partir : corps (texte fourni à l'appel) + signature du site ; en réponse au fil si relance.
function composer(c, { destinataire, objet, corps, en_reponse_a = null, sig: sigDonnee }) {
  const sig = sigDonnee !== undefined ? sigDonnee : signature(c);
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#222;"><div style="white-space:pre-wrap;">${esc(corps)}</div>${sig ? `<div style="margin-top:18px;">${sig}</div>` : ''}</div>`;
  const messageId = `<${crypto.randomUUID()}@${c.domaine}>`;
  return {
    from: c.from, to: destinataire, replyTo: c.reply_to, subject: objet, html,
    text: `${corps}${sig ? `\n\n-- \n${texteDe(sig)}` : ''}`,
    messageId,
    ...(en_reponse_a ? { inReplyTo: en_reponse_a, references: [en_reponse_a] } : {})
  };
}

// Transport injectable pour les tests.
let transportTest = null;
function definirTransport(t) { transportTest = t; }

async function envoyer(c, message) {
  const t = transportTest || nodemailer.createTransport({ host: c.host, port: c.port, secure: c.secure ?? c.port === 465, auth: { user: c.user, pass: c.pass }, ...(c.tlsSouple ? { tls: { rejectUnauthorized: false } } : {}) });
  const info = await t.sendMail(message);
  return { message_id: info.messageId || message.messageId, accepte: info.accepted, refuse: info.rejected };
}

module.exports = { config, sitesConfigures, signature, signatureEnvoi, composer, envoyer, definirTransport };
