// Messagerie, phase 1 : chat du site et boîte de réception.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { hasDb, withSchema } = require('./helpers/db');
const C = require('../services/chatService');

test('texte brut, contact, disponibilité (heure de Paris)', () => {
  assert.equal(C.nettoyer('  <script>alert(1)</script>\r\nsalut\n\n\n\n\nfin  '), '<script>alert(1)</script>\nsalut\n\n\nfin', 'le HTML reste du texte, jamais retiré ni interprété');
  assert.equal(C.nettoyer(`a${String.fromCharCode(0)}b${String.fromCharCode(7)}c`), 'abc');
  assert.deepEqual(C.lireContact(' Jean.Dupont@Exemple.FR '), { email: 'jean.dupont@exemple.fr' });
  assert.deepEqual(C.lireContact('06 45.37-39 30'), { telephone: '0645373930' });
  assert.deepEqual(C.lireContact('+33 6 45 37 39 30'), { telephone: '+33645373930' });
  assert.equal(C.lireContact('bonjour'), null);
  const r = JSON.parse(JSON.stringify(C.DEFAUTS));
  assert.equal(C.disponible(r, new Date('2026-12-01T09:00:00Z')), true, 'mardi 10 h à Paris');
  assert.equal(C.disponible(r, new Date('2026-12-01T11:45:00Z')), false, 'mardi 12 h 45 : pause');
  assert.equal(C.disponible(r, new Date('2026-12-06T09:00:00Z')), false, 'dimanche');
  assert.equal(C.disponible(r, new Date('2026-07-07T07:30:00Z')), true, 'été : 9 h 30 à Paris = 7 h 30 UTC');
  r.disponibilite.mode = 'indisponible';
  assert.equal(C.disponible(r, new Date('2026-12-01T09:00:00Z')), false);
  r.disponibilite.mode = 'disponible';
  assert.equal(C.disponible(r, new Date('2026-12-06T23:00:00Z')), true);
});

async function base(pool) {
  await pool.query(`CREATE TABLE leads (id SERIAL PRIMARY KEY, name TEXT NOT NULL, company TEXT, type TEXT, status TEXT, source TEXT, notes TEXT, email TEXT, phone TEXT, relation_status TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)`);
  await C.assurerTables(pool);
}

test('parcours : premier message, demande de contact, fiche prospect, réponse, note, email au visiteur parti, reprise', { skip: !hasDb() && 'TEST_DATABASE_URL absent' }, async () => {
  await withSchema('chat_parcours', async ({ pool }) => {
    const db = { pool };
    await base(pool);
    // Ouverture sans historique : un identifiant est donné, aucune conversation créée.
    const o = await C.ouvrir(db, {});
    assert.match(o.visiteur_id, /^[0-9a-f-]{36}$/);
    assert.deepEqual([o.conversation, o.messages], [null, []]);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM chat_conversations')).rows[0].n, 0);
    const vid = o.visiteur_id;
    // Premier message : conversation ouverte, réponse automatique qui demande un contact (une seule fois).
    const m1 = await C.envoyerVisiteur(db, { visiteur_id: vid, texte: 'Bonjour, <b>combien</b> pour migrer ?', source: 'migration-prestashop', page_url: 'https://pixfeed.net/migration-prestashop/?utm=x', ip: '1.2.3.4' });
    assert.equal(m1.demander_contact, true);
    assert.match(m1.auto.texte, /Laissez votre email ou votre téléphone/);
    const m2 = await C.envoyerVisiteur(db, { visiteur_id: vid, texte: 'Et le délai ?', ip: '1.2.3.4' });
    assert.equal(m2.demander_contact, false);
    let l = await C.lister(db, {});
    assert.deepEqual([l.conversations.length, l.conversations[0].non_lus, l.conversations[0].statut, l.conversations[0].source, l.conversations[0].visiteur_present], [1, 2, 'ouverte', 'migration-prestashop', true]);
    assert.deepEqual(await C.compteur(db).then((x) => [x.non_lus, x.conversations]), [2, 1]);
    // Le robot (champ piège rempli) : accepté en apparence, rien gardé.
    const robot = await C.envoyerVisiteur(db, { visiteur_id: vid, texte: 'spam', piege: 'http://spam.example' });
    assert.equal(robot.ignore, true);
    assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM chat_messages WHERE texte = 'spam'")).rows[0].n, 0);
    // Contact : email → fiche prospect créée (source : chat + page) ; message de confirmation.
    const ct = await C.contactVisiteur(db, { visiteur_id: vid, contact: 'Marie@Boutique.fr' });
    assert.match(ct.message.texte, /^C'est noté : marie@boutique\.fr\./);
    const lead = (await pool.query('SELECT * FROM leads')).rows[0];
    assert.deepEqual([lead.email, lead.source, lead.relation_status], ['marie@boutique.fr', 'Chat : migration-prestashop', 'nouveau']);
    // Deuxième visiteur au même email : rattaché à la même fiche.
    const v2 = (await C.ouvrir(db, {})).visiteur_id;
    await C.envoyerVisiteur(db, { visiteur_id: v2, texte: 'Re-bonjour', ip: '5.6.7.8' });
    await C.contactVisiteur(db, { visiteur_id: v2, contact: 'marie@boutique.fr' });
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM leads')).rows[0].n, 1);
    // Côté CRM : le fil complet ; ouvrir marque lu.
    const conv = (await C.conversationDuVisiteur(db, vid)).id;
    let d = await C.detail(db, conv);
    assert.deepEqual(d.messages.map((m) => m.auteur), ['visiteur', 'auto', 'visiteur', 'auto']);
    assert.equal(d.conversation.lead_id, lead.id);
    assert.equal(d.conversation.ip_hash, undefined, 'empreinte de l\'IP jamais renvoyée');
    assert.equal((await C.compteur(db)).non_lus, 1, 'reste le message du 2e visiteur');
    // Note interne : jamais visible du visiteur ; réponse : visible, statut « en attente ».
    await C.repondre(db, conv, { texte: 'Client sérieux, boutique de 300 produits', note: true });
    const rep = await C.repondre(db, conv, { texte: 'Comptez une semaine.' });
    const vu = await C.lirePublic(db, { visiteur_id: vid, apres: m2.message.id });
    assert.deepEqual(vu.messages.map((m) => [m.auteur, m.texte]), [['pixfeed', "C'est noté : marie@boutique.fr. Nous vous répondons ici, ou à cette adresse si vous êtes parti."], ['pixfeed', 'Comptez une semaine.']]);
    assert.equal((await C.lister(db, { statut: 'en_attente' })).conversations.length, 1);
    // Visiteur parti, réponse non lue depuis plus de 2 min : envoyée par email, une seule fois, avec un lien de reprise.
    const mails = [];
    const envoyer = async (o2) => { mails.push(o2); };
    assert.deepEqual(await C.envoyerEmailsAbsents(db, { envoyer }), [], 'visiteur encore là');
    await pool.query("UPDATE chat_conversations SET visiteur_present_le = NOW() - INTERVAL '5 minutes'");
    assert.deepEqual(await C.envoyerEmailsAbsents(db, { envoyer }), [], 'réponse trop récente');
    await pool.query("UPDATE chat_messages SET cree_le = NOW() - INTERVAL '3 minutes' WHERE auteur = 'moi'");
    const e = await C.envoyerEmailsAbsents(db, { envoyer });
    assert.deepEqual(e, [{ conversation_id: conv, messages: 1 }]);
    assert.equal(mails[0].to, 'marie@boutique.fr');
    assert.match(mails[0].text, /Comptez une semaine\.[\s\S]*https:\/\/pixfeed\.net\/migration-prestashop\/\?utm=x&pfc=/);
    assert.doesNotMatch(mails[0].text, /Client sérieux/, 'jamais une note interne');
    assert.equal((await C.envoyerEmailsAbsents(db, { envoyer })).length, 0, 'une seule fois');
    // Le lien rouvre la conversation (même visiteur, historique) ; un jeton inconnu est refusé.
    const jeton = new URL(/https:\/\/\S+/.exec(mails[0].text)[0]).searchParams.get('pfc');
    const re = await C.ouvrir(db, { reprise: jeton });
    assert.deepEqual([re.visiteur_id, re.messages.length, re.conversation.contact_connu], [vid, 5, true], '2 du visiteur, 2 automatiques, 1 réponse ; pas la note');
    assert.deepEqual(re.messages.map((m) => [m.auteur, !!m.auto]), [['visiteur', false], ['pixfeed', true], ['visiteur', false], ['pixfeed', true], ['pixfeed', false]], 'réponses automatiques marquées (champ email raccroché à la demande au retour)');
    await assert.rejects(C.ouvrir(db, { reprise: 'faux' }), /lien expiré/);
    // Lu par le visiteur : plus d'email pour ce message.
    await C.repondre(db, conv, { texte: 'Autre précision.' });
    const dernier = (await C.lirePublic(db, { visiteur_id: vid })).messages.pop();
    await C.marquerLuVisiteur(db, { visiteur_id: vid, jusqua: dernier.id });
    await pool.query("UPDATE chat_messages SET cree_le = NOW() - INTERVAL '3 minutes' WHERE auteur = 'moi'");
    await pool.query("UPDATE chat_conversations SET visiteur_present_le = NOW() - INTERVAL '5 minutes'");
    assert.equal((await C.envoyerEmailsAbsents(db, { envoyer })).length, 0);
    d = await C.detail(db, conv);
    assert.deepEqual(d.messages.filter((m) => m.auteur === 'moi' && m.type === 'message').map((m) => [!!m.email_envoye_le, !!m.lu_le]), [[true, true], [false, true]]);
    // Téléphone seulement : « à rappeler », jamais d'email.
    const v3 = (await C.ouvrir(db, {})).visiteur_id;
    await C.envoyerVisiteur(db, { visiteur_id: v3, texte: 'Appelez-moi', ip: '9.9.9.9' });
    await C.contactVisiteur(db, { visiteur_id: v3, contact: '06 12 34 56 78' });
    assert.equal((await C.lister(db, {})).conversations.find((x) => x.telephone === '0612345678').a_rappeler, true);
    // Réponses enregistrées.
    const rr = await C.enregistrerReponse(db, { titre: 'Délai', texte: 'Une semaine en général.' });
    assert.deepEqual((await C.reponses(db)).map((x) => x.titre), ['Délai']);
    await C.supprimerReponse(db, rr.id);
    // Visiteur qui réécrit dans une conversation close : elle se rouvre.
    await C.changerStatut(db, conv, 'close');
    await C.envoyerVisiteur(db, { visiteur_id: vid, texte: 'Encore une question' });
    assert.equal((await C.detail(db, conv, { marquerLu: false })).conversation.statut, 'ouverte');
    assert.ok(rep.message.id);
  });
});

test('anti-abus, réglages, purge et suppression à la demande', { skip: !hasDb() && 'TEST_DATABASE_URL absent' }, async () => {
  await withSchema('chat_regles', async ({ pool }) => {
    const db = { pool };
    await base(pool);
    await assert.rejects(C.envoyerVisiteur(db, { visiteur_id: 'pas-un-uuid', texte: 'x' }), /visiteur inconnu/);
    const vid = (await C.ouvrir(db, {})).visiteur_id;
    await assert.rejects(C.envoyerVisiteur(db, { visiteur_id: vid, texte: '   ' }), /message vide/);
    await assert.rejects(C.envoyerVisiteur(db, { visiteur_id: vid, texte: 'a'.repeat(2001) }), (e) => e.status === 413);
    // 20 messages par minute et par visiteur.
    for (let i = 0; i < 20; i++) await C.envoyerVisiteur(db, { visiteur_id: vid, texte: `m${i}`, ip: '1.1.1.1' });
    await assert.rejects(C.envoyerVisiteur(db, { visiteur_id: vid, texte: 'm21', ip: '1.1.1.1' }), (e) => e.status === 429);
    // 5 nouvelles conversations par heure et par IP.
    for (let i = 0; i < 4; i++) await C.envoyerVisiteur(db, { visiteur_id: (await C.ouvrir(db, {})).visiteur_id, texte: 'x', ip: '1.1.1.1' });
    await assert.rejects(C.envoyerVisiteur(db, { visiteur_id: (await C.ouvrir(db, {})).visiteur_id, texte: 'x', ip: '1.1.1.1' }), /trop de conversations/);
    await C.envoyerVisiteur(db, { visiteur_id: (await C.ouvrir(db, {})).visiteur_id, texte: 'x', ip: '2.2.2.2' });
    // Réglages : contrôlés ; config publique sans canal inactif ni secret.
    await assert.rejects(C.ecrireReglages(db, { disponibilite: { plages: { lun: [['18:00', '09:00']] } } }), /plage horaire invalide/);
    await assert.rejects(C.ecrireReglages(db, { canaux: { whatsapp: { actif: true, lien: 'javascript:alert(1)' } } }), /lien invalide/);
    await assert.rejects(C.ecrireReglages(db, { origines: ['http://pixfeed.net'] }), /origine invalide/);
    await C.ecrireReglages(db, { disponibilite: { mode: 'indisponible' }, canaux: { whatsapp: { actif: true, lien: 'https://wa.me/33645373930' }, messenger: { actif: true, lien: '' } }, origines: ['https://boutique.pixfeed.net'] });
    const cfg = await C.configPublique(db);
    assert.deepEqual([cfg.disponible, cfg.entete, cfg.canaux], [false, 'Nous vous répondons dès notre retour', [{ canal: 'whatsapp', lien: 'https://wa.me/33645373930' }]]);
    assert.ok((await C.originesAutorisees(db)).includes('https://boutique.pixfeed.net'));
    assert.ok((await C.originesAutorisees(db)).includes('https://pixfeed.net'));
    // Purge : conversations sans message depuis la durée de conservation ; journal sans donnée personnelle.
    const vieux = (await C.conversationDuVisiteur(db, vid)).id;
    await pool.query("UPDATE chat_conversations SET dernier_message_le = NOW() - INTERVAL '13 months' WHERE id = $1", [vieux]);
    const p = await C.purger(db);
    assert.deepEqual([p.conversations, p.messages], [1, 21], '20 messages et la réponse automatique');
    assert.equal(await C.conversationDuVisiteur(db, vid), null);
    // Suppression à la demande.
    const autre = (await pool.query('SELECT id FROM chat_conversations LIMIT 1')).rows[0].id;
    assert.deepEqual(await C.supprimer(db, autre, { motif: 'demande du visiteur' }), { supprime: true, messages: 2 });
    assert.deepEqual((await pool.query('SELECT motif, conversations, messages FROM chat_suppressions ORDER BY id')).rows, [{ motif: 'purge (conservation)', conversations: 1, messages: 21 }, { motif: 'demande du visiteur', conversations: 1, messages: 2 }]);
  });
});

test('API publique : CORS du chat, piège, limites, temps réel (SSE et attente longue), CRM en direct', { skip: !hasDb() && 'TEST_DATABASE_URL absent' }, async () => {
  await withSchema('chat_api', async ({ pool }) => {
    const db = { pool };
    await base(pool);
    const app = express(); app.locals.db = db;
    app.use('/api/public/chat', require('../routes/chatPublicRoutes'));
    const srv = http.createServer(app); await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
    const url = `http://127.0.0.1:${srv.address().port}/api/public/chat`;
    const appel = (chemin, o = {}) => fetch(url + chemin, { ...o, headers: { 'Content-Type': 'application/json', Origin: 'https://pixfeed.net', ...(o.headers || {}) } });
    try {
      // CORS : pixfeed.net oui, un autre site non ; préflight ; jamais de cookies.
      let r = await appel('/config');
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('access-control-allow-origin'), 'https://pixfeed.net');
      assert.equal(r.headers.get('access-control-allow-credentials'), null);
      assert.equal((await appel('/config', { headers: { Origin: 'https://evil.example' } })).status, 403);
      r = await appel('/messages', { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'POST' } });
      assert.deepEqual([r.status, r.headers.get('access-control-allow-methods')], [204, 'GET, POST, OPTIONS']);
      // Corps trop gros refusé.
      assert.equal((await appel('/messages', { method: 'POST', body: JSON.stringify({ texte: 'x'.repeat(20000) }) })).status, 413);
      const vid = (await (await appel('/conversation', { method: 'POST', body: '{}' })).json()).visiteur_id;
      // SSE : « prêt », puis la réponse du CRM arrive en direct (et pas la note).
      const recus = [];
      const flux = await new Promise((ok) => {
        const req = http.get(`${url}/flux?visiteur_id=${vid}`, { headers: { Origin: 'https://pixfeed.net' } }, (res) => { res.setEncoding('utf8'); res.on('data', (x) => recus.push(x)); ok({ req, res }); });
      });
      assert.equal(flux.res.headers['content-type'], 'text/event-stream; charset=utf-8');
      assert.equal(flux.res.headers['x-accel-buffering'], 'no');
      r = await appel('/messages', { method: 'POST', body: JSON.stringify({ visiteur_id: vid, texte: 'Bonjour', source: 'migration-prestashop', page_url: 'https://pixfeed.net/migration-prestashop/' }) });
      const envoye = await r.json();
      assert.equal(envoye.demander_contact, true);
      const conv = (await C.conversationDuVisiteur(db, vid)).id;
      await C.repondre(db, conv, { texte: 'note privée', note: true });
      await C.repondre(db, conv, { texte: 'Bonjour, je regarde votre boutique.' });
      await new Promise((ok) => setTimeout(ok, 150));
      const flot = recus.join('');
      assert.match(flot, /event: pret/);
      assert.match(flot, /event: messages\ndata: \[\{"id":\d+,"auteur":"pixfeed","texte":"Merci, votre message est bien arrivé/);
      assert.match(flot, /"texte":"Bonjour, je regarde votre boutique\."/);
      assert.doesNotMatch(flot, /note privée/);
      flux.req.destroy();
      // Attente longue (repli) : répond dès que la réponse arrive.
      const debut = Date.now();
      const attente = appel(`/messages?visiteur_id=${vid}&apres=999999&attendre=1`);
      setTimeout(() => C.repondre(db, conv, { texte: 'Deuxième réponse' }), 200);
      const r2 = await (await attente).json();
      assert.ok(Date.now() - debut < 5000);
      assert.deepEqual(r2.messages, [], 'après 999999 : rien de plus récent');
      const r3 = await (await appel(`/messages?visiteur_id=${vid}&apres=${envoye.message.id}`)).json();
      assert.deepEqual(r3.messages.map((m) => m.texte), ['Merci, votre message est bien arrivé. Laissez votre email ou votre téléphone : si vous quittez la page, la réponse vous y sera envoyée.', 'Bonjour, je regarde votre boutique.', 'Deuxième réponse']);
      // Piège rempli : 200 sans rien garder ; contact invalide : 400 lisible.
      r = await appel('/messages', { method: 'POST', body: JSON.stringify({ visiteur_id: vid, texte: 'pub', site_web: 'x' }) });
      assert.equal(r.status, 200);
      assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM chat_messages WHERE texte = 'pub'")).rows[0].n, 0);
      r = await appel('/contact', { method: 'POST', body: JSON.stringify({ visiteur_id: vid, contact: 'n importe quoi' }) });
      assert.deepEqual([r.status, (await r.json()).message], [400, 'email ou téléphone non reconnu']);
      // CRM en direct : l'attente longue se termine au prochain message.
      const v0 = C.versionCourante();
      const crm = C.attendreCrm(v0, 5000);
      await appel('/messages', { method: 'POST', body: JSON.stringify({ visiteur_id: vid, texte: 'Merci' }) });
      assert.equal((await crm).change, true);
      // Limite par IP sur l'envoi (20 par minute).
      let refus = 0;
      for (let i = 0; i < 22; i++) { const x = await appel('/messages', { method: 'POST', body: JSON.stringify({ visiteur_id: vid, texte: `n${i}` }) }); if (x.status === 429) refus++; }
      assert.ok(refus >= 2);
    } finally { srv.close(); }
  });
});

test('temps réel entre processus : un message écrit ailleurs arrive au widget et au CRM (PostgreSQL NOTIFY)', { skip: !hasDb() && 'TEST_DATABASE_URL absent' }, async () => {
  await withSchema('chat_notify', async ({ pool }) => {
    const db = { pool };
    await base(pool);
    // Deux copies du module = deux processus (le serveur du CRM qui écoute, un script ou un connecteur qui écrit).
    const chemin = require.resolve('../services/chatService');
    delete require.cache[chemin];
    const serveur = require('../services/chatService');
    delete require.cache[chemin];
    const autre = require('../services/chatService');
    delete require.cache[chemin];
    const client = await serveur.ecouter(db);
    try {
      const vid = (await serveur.ouvrir(db, {})).visiteur_id;
      await serveur.envoyerVisiteur(db, { visiteur_id: vid, texte: 'Bonjour', ip: '1.1.1.1' });
      const conv = (await serveur.conversationDuVisiteur(db, vid)).id;
      const recu = new Promise((ok) => { const stop = serveur.abonner(vid, (e) => { if (e.message.texte === 'Réponse écrite ailleurs') { stop(); ok(e.message); } }); });
      const crm = serveur.attendreCrm(serveur.versionCourante(), 5000);
      await autre.repondre(db, conv, { texte: 'Réponse écrite ailleurs' });
      const m = await Promise.race([recu, new Promise((ok) => setTimeout(() => ok(null), 4000))]);
      assert.ok(m, 'message relayé au widget');
      assert.deepEqual([m.auteur, m.texte], ['pixfeed', 'Réponse écrite ailleurs']);
      assert.equal((await crm).change, true, 'CRM prévenu');
      // Une note n'est jamais relayée au widget.
      let fuite = false;
      const stop = serveur.abonner(vid, () => { fuite = true; });
      await autre.repondre(db, conv, { texte: 'note', note: true });
      await new Promise((ok) => setTimeout(ok, 500));
      stop();
      assert.equal(fuite, false);
    } finally { client && client.release(true); }
  });
});

test('logo du widget servi par le CRM : copie du fichier du site, sinon téléchargement, PNG vérifié', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const L = require('../services/widgetLogo');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logo-'));
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('donnees')]);
  // Fichier du WordPress sur le même serveur : copié, aucun téléchargement.
  fs.writeFileSync(path.join(dir, 'site.png'), png);
  let appels = 0;
  const get = async () => { appels++; return { status: 200, data: png }; };
  assert.equal(await L.logo({ cache: path.join(dir, 'cache1.png'), fichier: path.join(dir, 'site.png'), get }), path.join(dir, 'cache1.png'));
  assert.deepEqual([fs.readFileSync(path.join(dir, 'cache1.png')).equals(png), appels], [true, 0]);
  // Pas de fichier local : téléchargé une fois, puis servi depuis la copie.
  assert.equal(await L.logo({ cache: path.join(dir, 'cache2.png'), fichier: path.join(dir, 'absent.png'), get }), path.join(dir, 'cache2.png'));
  await L.logo({ cache: path.join(dir, 'cache2.png'), fichier: path.join(dir, 'absent.png'), get });
  assert.equal(appels, 1);
  // Autre chose qu'un PNG (page d'erreur, HTML) : refusé, rien de gardé.
  assert.equal(await L.logo({ cache: path.join(dir, 'cache3.png'), fichier: path.join(dir, 'absent.png'), get: async () => ({ status: 200, data: Buffer.from('<html>oups</html>') }) }), null);
  assert.equal(fs.existsSync(path.join(dir, 'cache3.png')), false);
});

test('texte « disponible » : nouvelle valeur par défaut, ancienne valeur enregistrée remplacée, texte personnalisé gardé', { skip: !hasDb() && 'TEST_DATABASE_URL absent' }, async () => {
  await withSchema('chat_textes', async ({ pool }) => {
    const db = { pool };
    await base(pool);
    await C.ecrireReglages(db, { disponibilite: { mode: 'disponible' } });
    assert.equal((await C.configPublique(db)).entete, 'En ligne, réponse en général dans les 5 minutes');
    await pool.query(`INSERT INTO chat_reglages (cle, valeur) VALUES ('textes', $1)`, [JSON.stringify({ ...C.DEFAUTS.textes, dispo: "En ligne, réponse en général dans l'heure" })]);
    assert.equal(await C.migrerTextes(db), 1);
    assert.equal((await C.configPublique(db)).entete, 'En ligne, réponse en général dans les 5 minutes');
    await C.ecrireReglages(db, { textes: { dispo: 'Je réponds vite' } });
    assert.equal(await C.migrerTextes(db), 0);
    assert.equal((await C.configPublique(db)).entete, 'Je réponds vite');
    await C.ecrireReglages(db, { disponibilite: { mode: 'indisponible' } });
    assert.equal((await C.configPublique(db)).entete, 'Nous vous répondons dès notre retour');
  });
});
