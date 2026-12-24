// Netlinking : lecture des boîtes de réception des sites (services/outreachBoite.js). Rapprochement d'un message
// qui porte un In-Reply-To connu, d'un autre qui ne répond que sur l'adresse (et d'un troisième sur le domaine),
// d'un avis de non-remise ; marquage (réponse) et cible injoignable (rejet) ; lecture seule de la boîte.
// Faux serveur IMAP en mémoire : il refuse toute méthode d'écriture et note le mode d'ouverture. Aucun appel extérieur.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { simpleParser } = require('mailparser');
const { hasDb, withSchema } = require('./helpers/db');
const { DATABASE_SCHEMA, ensureOutreachTables } = require('../scripts/autoInitDatabase');
const B = require('../services/outreachBoite');
const S = require('../services/outreachService');

const JOUR = 86400000;
const ilYa = (j) => new Date(Date.now() - j * JOUR);
const rfc = (d) => d.toUTCString().replace('GMT', '+0000');
const brut = (entetes, corps) => `${Object.entries(entetes).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${corps}`;

const LONG = 'Bonjour Marc, merci pour votre message. Oui, nous publions volontiers des liens vers des ressources utiles à nos lecteurs. '.repeat(6);
const MESSAGES = [
  // 1. Réponse dans le fil : In-Reply-To = message_id du mail d'outreach (et citation à ne pas reprendre).
  { uid: 101, raw: brut({ From: 'Jean Dupont <redaction@critique-film.fr>', To: 'contact@jurojin.net', Subject: 'Re: Votre dossier sur les effets spéciaux', 'Message-ID': '<rep-101@critique-film.fr>', 'In-Reply-To': '<aaa-111@jurojin.net>', References: '<aaa-111@jurojin.net>', Date: rfc(ilYa(1)), 'MIME-Version': '1.0', 'Content-Type': 'text/plain; charset=utf-8' },
    `${LONG}\r\n\r\nLe 14/12/2026 à 09:00, Jurojin <contact@jurojin.net> a écrit :\r\n> Bonjour, en lisant critique-film.fr...`) },
  // 2. Nouveau message, sans en-tête de fil : rapproché par l'adresse de l'expéditeur.
  { uid: 102, raw: brut({ From: 'Blog Ciné <contact@blog-cine.fr>', To: 'contact@jurojin.net', Subject: 'Votre proposition de lien', 'Message-ID': '<rep-102@blog-cine.fr>', Date: rfc(ilYa(1)), 'Content-Type': 'text/plain; charset=utf-8' },
    'Bonjour, quel article proposez-vous exactement ?') },
  // 3. Avis de non-remise définitif (5.1.1), avec les en-têtes du mail d'origine.
  { uid: 103, raw: brut({ From: 'Mail Delivery System <MAILER-DAEMON@mx.ex2.com>', To: 'contact@jurojin.net', Subject: 'Undelivered Mail Returned to Sender', 'Message-ID': '<dsn-103@mx.ex2.com>', Date: rfc(ilYa(1)), 'MIME-Version': '1.0', 'Content-Type': 'multipart/report; report-type=delivery-status; boundary="B"' },
    '--B\r\nContent-Type: text/plain\r\n\r\nThis is the mail system. Your message could not be delivered.\r\n\r\n'
    + '--B\r\nContent-Type: message/delivery-status\r\n\r\nReporting-MTA: dns; mx.ex2.com\r\n\r\nFinal-Recipient: rfc822; info@mort.fr\r\nAction: failed\r\nStatus: 5.1.1\r\nDiagnostic-Code: smtp; 550 5.1.1 User unknown\r\n\r\n'
    + '--B\r\nContent-Type: text/rfc822-headers\r\n\r\nFrom: Jurojin <contact@jurojin.net>\r\nTo: info@mort.fr\r\nSubject: Une ressource pour mort.fr\r\nMessage-ID: <ccc-333@jurojin.net>\r\n\r\n--B--\r\n') },
  // 4. Sans rapport (lettre d'information) : jamais rendu, jamais téléchargé en entier.
  { uid: 104, raw: brut({ From: 'news@lettre-pub.com', To: 'contact@jurojin.net', Subject: 'Promo de Noël', 'Message-ID': '<n-104@lettre-pub.com>', Date: rfc(ilYa(1)) }, 'Achetez !') },
  // 5. Autre adresse du domaine de la cible : rapproché par le domaine.
  { uid: 105, raw: brut({ From: 'Paul <paul@autre-site.fr>', To: 'contact@jurojin.net', Subject: 'Lien', 'Message-ID': '<rep-105@autre-site.fr>', Date: rfc(ilYa(1)) }, 'Bonjour, c\'est d\'accord pour le lien.') },
];

// Faux client IMAP (format ImapFlow) : lecture seulement ; toute autre méthode est refusée et notée.
function fauxImap(messages, journal) {
  const parses = new Map();
  const parse = async (m) => { if (!parses.has(m.uid)) parses.set(m.uid, await simpleParser(m.raw)); return parses.get(m.uid); };
  const autorise = {
    mailbox: { uidValidity: 777n, exists: messages.length },
    on() {},
    async connect() { journal.push('connect'); },
    async logout() { journal.push('logout'); },
    async getMailboxLock(dossier, o = {}) { journal.push(`lock ${dossier} readOnly=${!!o.readOnly}`); return { release() {} }; },
    async search(q) {
      const out = [];
      for (const m of messages) {
        if (q.since && (await parse(m)).date < q.since) continue;
        if (q.uid) { const min = Number(String(q.uid).split(':')[0]); if (m.uid < min) continue; }
        out.push(m.uid);
      }
      return out;
    },
    async* fetch(range, query) {
      journal.push(`fetch entetes ${range}`);
      assert.ok(!query.source, 'lecture par lots : en-têtes seulement');
      const uids = String(range).split(',').map(Number);
      for (const m of messages.filter((x) => uids.includes(x.uid))) {
        const p = await parse(m);
        const entetes = m.raw.split('\r\n\r\n')[0];
        yield { uid: m.uid, envelope: { from: [{ address: p.from.value[0].address }], inReplyTo: p.inReplyTo || null }, headers: Buffer.from(entetes) };
      }
    },
    async fetchOne(uid, query) {
      journal.push(`source ${uid}`);
      const m = messages.find((x) => x.uid === Number(uid));
      return m ? { uid: m.uid, source: Buffer.from(m.raw) } : false;
    },
  };
  return new Proxy(autorise, {
    get(t, k) {
      if (typeof k === 'symbol' || k in t) return t[k];
      journal.push(`INTERDIT ${String(k)}`);
      return () => { throw new Error(`méthode IMAP interdite : ${String(k)}`); };
    },
  });
}

async function createFromSchema(pool, name) {
  const cols = Object.entries(DATABASE_SCHEMA[name].columns).map(([c, d]) => `${c} ${d.replace(/REFERENCES users\(id\)/, '')}`).join(', ');
  await pool.query(`CREATE TABLE ${name} (${cols})`);
  for (const i of DATABASE_SCHEMA[name].indexes || []) await pool.query(i);
}

const ENV = {
  OUTREACH_IMAP_HOST_2: 'imap.essai.invalid', OUTREACH_IMAP_USER_2: 'contact@jurojin.net', OUTREACH_IMAP_PASSWORD_2: 'factice',
  OUTREACH_SMTP_HOST_2: 'smtp.essai.invalid', OUTREACH_SMTP_USER_2: 'contact@jurojin.net', OUTREACH_SMTP_PASSWORD_2: 'factice', OUTREACH_FROM_2: 'Jurojin <contact@jurojin.net>',
};

async function avecBoite(fn) {
  const avant = {};
  for (const [k, v] of Object.entries(ENV)) { avant[k] = process.env[k]; process.env[k] = v; }
  const sig = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sig-')), 'site-2.html');
  fs.writeFileSync(sig, '<p>Jurojin</p>');
  avant.OUTREACH_SIGNATURE_2 = process.env.OUTREACH_SIGNATURE_2; process.env.OUTREACH_SIGNATURE_2 = sig;
  const journal = [];
  B.definirClient(() => fauxImap(MESSAGES, journal));
  try {
    await withSchema('outreachboite', async ({ pool }) => {
      const db = { pool };
      for (const t of ['seo_niches', 'seo_link_targets']) await createFromSchema(pool, t);
      await pool.query('CREATE TABLE email_optout (email TEXT PRIMARY KEY, source TEXT, created_at TIMESTAMPTZ DEFAULT NOW())');
      await pool.query(`CREATE TABLE prospect_refus (id SERIAL PRIMARY KEY, lead_id INTEGER, domaine TEXT, canal VARCHAR(10), motif TEXT, source TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), retire_le TIMESTAMPTZ, retire_motif TEXT)`);
      const c = await pool.connect(); try { await ensureOutreachTables(c); } finally { c.release(); }
      await pool.query("INSERT INTO seo_niches (id, name, site_cible, site_id) VALUES (1, 'Critiques ciné', 'jurojin.net', 2)");
      const cible = async (d, mail) => (await pool.query("INSERT INTO seo_link_targets (niche_id, domain, statut, contact_email) VALUES (1, $1, 'contacte', $2) RETURNING id", [d, mail])).rows[0].id;
      const ids = { critique: await cible('critique-film.fr', 'redaction@critique-film.fr'), blog: await cible('blog-cine.fr', 'contact@blog-cine.fr'),
        mort: await cible('mort.fr', 'info@mort.fr'), autre: await cible('autre-site.fr', 'webmaster@autre-site.fr') };
      const mail = async (t, d, a, mid, extra = {}) => (await pool.query(
        `INSERT INTO outreach_mails (site, campaign_id, target_id, domaine, destinataire, objet, corps, statut, envoye_le, message_id, relance_prevue_le, envoyer_le, relance_de)
         VALUES (2, 1, $1, $2, $3, 'Une ressource', 'Bonjour…', $4, $5, $6, $7, $8, $9) RETURNING id`,
        [t, d, a, extra.statut || 'envoye', extra.statut === 'programme' ? null : ilYa(10), mid, extra.statut === 'programme' ? null : ilYa(0), extra.envoyer_le || null, extra.relance_de || null])).rows[0].id;
      const mails = {
        critique: await mail(ids.critique, 'critique-film.fr', 'redaction@critique-film.fr', '<aaa-111@jurojin.net>'),
        blog: await mail(ids.blog, 'blog-cine.fr', 'contact@blog-cine.fr', '<bbb-222@jurojin.net>'),
        mort: await mail(ids.mort, 'mort.fr', 'info@mort.fr', '<ccc-333@jurojin.net>'),
        autre: await mail(ids.autre, 'autre-site.fr', 'webmaster@autre-site.fr', '<ddd-444@jurojin.net>'),
      };
      mails.relanceProgrammee = await mail(ids.critique, 'critique-film.fr', 'redaction@critique-film.fr', null, { statut: 'programme', envoyer_le: new Date(Date.now() + JOUR), relance_de: mails.critique });
      await fn({ db, pool, ids, mails, journal });
    });
  } finally {
    B.definirClient(null);
    for (const [k, v] of Object.entries(avant)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const instantane = async (pool) => JSON.stringify({
  mails: (await pool.query('SELECT * FROM outreach_mails ORDER BY id')).rows,
  cibles: (await pool.query('SELECT * FROM seo_link_targets ORDER BY id')).rows,
});

test('analyse : réponse dans le fil, réponse sans fil, avis de non-remise (pas une réponse)', async () => {
  const [fil, adresse, rejet] = await Promise.all(MESSAGES.slice(0, 3).map((m) => simpleParser(m.raw).then(B.analyser)));
  assert.equal(fil.type, 'reponse');
  assert.deepEqual(fil.in_reply_to, ['aaa-111@jurojin.net']);
  assert.ok(fil.extrait.length <= 500);
  assert.doesNotMatch(fil.extrait, /a écrit/);
  assert.equal(adresse.type, 'reponse');
  assert.deepEqual(adresse.in_reply_to, []);
  assert.equal(adresse.expediteur, 'contact@blog-cine.fr');
  assert.equal(rejet.type, 'rejet');
  assert.equal(rejet.adresse, 'info@mort.fr');
  assert.match(rejet.raison, /5\.1\.1/);
  assert.ok(rejet.ids_rapport.includes('ccc-333@jurojin.net'));
});

test('lister_reponses : rapprochement (In-Reply-To, adresse, domaine, rejet), pagination, rien écrit ni dans la boîte ni en base', { skip: !hasDb() }, async () => {
  await avecBoite(async ({ db, pool, ids, mails, journal }) => {
    const avant = await instantane(pool);
    const r = await B.listerReponses(db, { site_id: 2, depuis: ilYa(3).toISOString(), limit: 10 });
    assert.equal(r.reponses.length, 4);
    assert.equal(r.non_rapproches, 1);                                     // la lettre d'information
    const par = Object.fromEntries(r.reponses.map((x) => [x.domaine, x]));

    const fil = par['critique-film.fr'];
    assert.equal(fil.rapprochement, 'in-reply-to');
    assert.equal(fil.mail_id, mails.critique);
    assert.equal(fil.target_id, ids.critique);
    assert.deepEqual(fil.campagne, { id: 1, nom: 'Critiques ciné' });
    assert.equal(fil.expediteur, 'redaction@critique-film.fr');
    assert.equal(fil.objet, 'Re: Votre dossier sur les effets spéciaux');
    assert.ok(fil.date instanceof Date);
    assert.ok(fil.extrait.length > 100 && fil.extrait.length <= 500);
    assert.match(fil.message_uid, /^2:INBOX:777:101$/);
    assert.match(fil.enregistre, /pas encore/);

    assert.equal(par['blog-cine.fr'].rapprochement, 'adresse');
    assert.equal(par['blog-cine.fr'].mail_id, mails.blog);
    assert.equal(par['autre-site.fr'].rapprochement, 'domaine');
    assert.equal(par['autre-site.fr'].mail_id, mails.autre);

    const rejet = par['mort.fr'];
    assert.equal(rejet.type, 'rejet');
    assert.equal(rejet.rapprochement, 'rapport de non-remise');
    assert.equal(rejet.mail_id, mails.mort);
    assert.equal(rejet.adresse_en_echec, 'info@mort.fr');

    // Pagination : 2 par page, curseur, puis le reste ; aucune entrée en double.
    const p1 = await B.listerReponses(db, { site_id: 2, depuis: ilYa(3).toISOString(), limit: 2 });
    assert.equal(p1.reponses.length, 2);
    assert.ok(p1.suite && p1.suite.curseur);
    const p2 = await B.listerReponses(db, { site_id: 2, depuis: ilYa(3).toISOString(), limit: 50, curseur: p1.suite.curseur });
    assert.equal(p2.reponses.length, 2);
    assert.equal(p2.suite, undefined);
    assert.deepEqual([...p1.reponses, ...p2.reponses].map((x) => x.message_uid).sort(), r.reponses.map((x) => x.message_uid).sort());
    await assert.rejects(B.listerReponses(db, { site_id: 2, depuis: 'hier' }), (e) => e.status === 400);
    await assert.rejects(B.listerReponses(db, { site_id: 9 }), (e) => e.status === 400 && /OUTREACH_IMAP_HOST_9/.test(e.message));

    // Lecture seule : rien de modifié en base ; boîte ouverte en lecture seule, aucune méthode d'écriture.
    assert.equal(await instantane(pool), avant);
    assert.ok(journal.filter((x) => x.startsWith('lock')).every((x) => x.endsWith('readOnly=true')));
    assert.deepEqual(journal.filter((x) => x.startsWith('INTERDIT')), []);
    assert.ok(!journal.includes('source 104'), 'message sans rapport : jamais téléchargé en entier');
  });
});

test('relevé automatique : réponses marquées « repondu » sans nature, rejet = cible injoignable (pas repondu), relances arrêtées', { skip: !hasDb() }, async () => {
  await avecBoite(async ({ db, pool, ids, mails, journal }) => {
    const r = await B.releverSite(db, 2);
    assert.equal(r.lus, 5);
    assert.equal(r.rapproches, 4);
    assert.equal(r.reponses, 3);
    assert.equal(r.rejets, 1);
    assert.deepEqual(r.erreurs, []);
    const m = async (id) => (await pool.query('SELECT * FROM outreach_mails WHERE id = $1', [id])).rows[0];

    // In-Reply-To connu : repondu, date du message, nature vide, relance arrêtée, relance programmée annulée.
    const a = await m(mails.critique);
    assert.equal(a.statut, 'repondu');
    assert.equal(a.reponse_nature, null);
    assert.equal(new Date(a.reponse_le).toUTCString(), new Date(MESSAGES[0].raw.match(/Date: (.*)\r\n/)[1]).toUTCString());
    assert.equal(a.relance_prevue_le, null);
    const prog = await m(mails.relanceProgrammee);
    assert.equal(prog.statut, 'annule');
    assert.match(prog.erreur, /réponse lue/);
    // Adresse seule : repondu aussi.
    assert.equal((await m(mails.blog)).statut, 'repondu');

    // Avis de non-remise : PAS repondu ; mail rejeté, cible injoignable avec le motif, relance arrêtée.
    const c = await m(mails.mort);
    assert.equal(c.statut, 'envoye');
    assert.equal(c.reponse_le, null);
    assert.equal(c.relance_prevue_le, null);
    assert.match(c.rejet_motif, /5\.1\.1/);
    const t = (await pool.query('SELECT statut, injoignable_le, injoignable_motif FROM seo_link_targets WHERE id = $1', [ids.mort])).rows[0];
    assert.equal(t.statut, 'contacte');
    assert.ok(t.injoignable_le);
    assert.match(t.injoignable_motif, /non-remise définitive.*5\.1\.1.*info@mort\.fr/);

    // Plus aucune relance due ; un nouvel envoi à l'adresse rejetée est refusé.
    assert.equal((await S.lister(db, { site: 2, relances_dues: true })).total, 0);
    await assert.rejects(S.envoyerMail(db, { site_id: 2, target_id: ids.mort, destinataire: 'info@mort.fr', objet: 'Relance', corps: 'Bonjour', relance_de: mails.mort, simulation: true }),
      (e) => e.status === 409 && /injoignable/.test(e.message));

    // Deuxième relevé : rien de neuf, rien traité deux fois.
    const r2 = await B.releverSite(db, 2);
    assert.equal(r2.lus, 0);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM outreach_boite_messages')).rows[0].n, 4);
    // lister_reponses voit désormais l'enregistrement.
    const l = await B.listerReponses(db, { site_id: 2, depuis: ilYa(3).toISOString() });
    assert.ok(l.reponses.every((x) => /^oui/.test(x.enregistre)), JSON.stringify(l.reponses.map((x) => x.enregistre)));

    // Qualification ensuite : marquer_reponse garde la date lue dans la boîte.
    const q = await S.marquerReponse(db, { target_id: ids.critique, nature: 'positif' });
    assert.equal(q.mail.id, mails.critique);
    assert.equal(q.mail.reponse_nature, 'positif');
    assert.equal(new Date(q.mail.reponse_le).getTime(), new Date(a.reponse_le).getTime());

    // lire_message : corps complet, citation comprise.
    const msg = await B.lireMessage(db, { message_uid: '2:INBOX:777:101' });
    assert.equal(msg.format, 'texte brut');
    assert.match(msg.texte, /a écrit/);
    assert.ok(msg.texte.length > 500);
    await assert.rejects(B.lireMessage(db, { message_uid: '2:INBOX:776:101' }), (e) => e.status === 409);

    assert.ok(journal.filter((x) => x.startsWith('lock')).every((x) => x.endsWith('readOnly=true')));
    assert.deepEqual(journal.filter((x) => x.startsWith('INTERDIT')), []);
  });
});
