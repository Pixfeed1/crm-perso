// API publique du widget de chat (pixfeed.net) — montée sous /api/public/chat AVANT le CORS général du CRM :
// CORS propre (origines du chat seulement, sans cookies), corps JSON de 16 ko au plus, limites par IP.
//   GET  /config                         disponibilité, textes, liens des autres canaux (aucun secret)
//   POST /conversation { visiteur_id?, reprise? }      ouvrir ou reprendre (lien « rouvrir » envoyé par email)
//   POST /messages { visiteur_id, texte, source, page_url, site_web }   message du visiteur (site_web : piège)
//   GET  /messages?visiteur_id&apres[&attendre=1]      nouveaux messages (attente longue : repli sans SSE)
//   GET  /flux?visiteur_id&apres                       temps réel (Server-Sent Events)
//   POST /contact { visiteur_id, contact }             email ou téléphone
//   POST /lu { visiteur_id, jusqua }                   réponses lues par le visiteur
const express = require('express');
const rateLimit = require('express-rate-limit');
const C = require('../services/chatService');

const router = express.Router();
router.use(async (req, res, next) => {
  const origine = req.headers.origin ? String(req.headers.origin).replace(/\/+$/, '') : null;
  if (origine) {
    const ok = (await C.originesAutorisees(req.app.locals.db).catch(() => [])).includes(origine);
    if (!ok) return res.status(403).json({ message: 'origine non autorisée' });
    res.setHeader('Access-Control-Allow-Origin', origine);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  res.setHeader('Cache-Control', 'no-store');
  return next();
});
router.use(express.json({ limit: '16kb' }));
const limite = (n, ms = 60000) => rateLimit({ windowMs: ms, limit: n, standardHeaders: 'draft-7', legacyHeaders: false, message: { message: 'trop de demandes : patientez un instant' } });
router.use(limite(240));

const ok = (fn) => async (req, res) => {
  try { res.json(await fn(req.app.locals.db, req.body || {}, req)); }
  catch (e) {
    if (!e.status || e.status >= 500) console.error('[Chat public]', e.message);
    res.status(e.status || 500).json({ message: e.status && e.status < 500 ? e.message : 'erreur, réessayez dans un instant' });
  }
};
router.get('/config', ok((db) => C.configPublique(db)));
router.post('/conversation', limite(30), ok((db, b) => C.ouvrir(db, { visiteur_id: b.visiteur_id, reprise: b.reprise || null })));
router.post('/messages', limite(20), ok((db, b, req) => C.envoyerVisiteur(db, { visiteur_id: b.visiteur_id, texte: b.texte, source: b.source, page_url: b.page_url, ip: req.ip, piege: b.site_web })));
router.get('/messages', ok((db, b, req) => (req.query.attendre === '1'
  ? C.attendrePublic(db, { visiteur_id: req.query.visiteur_id, apres: req.query.apres, delai: 25000 })
  : C.lirePublic(db, { visiteur_id: req.query.visiteur_id, apres: req.query.apres }))));
router.post('/contact', limite(10), ok((db, b) => C.contactVisiteur(db, { visiteur_id: b.visiteur_id, contact: b.contact })));
router.post('/lu', limite(60), ok((db, b) => C.marquerLuVisiteur(db, { visiteur_id: b.visiteur_id, jusqua: b.jusqua })));

// Temps réel : flux SSE (en-têtes anti-mise en tampon, remplissage initial pour les proxys, battement toutes les
// 20 s qui vaut signe de présence, fermeture au bout de 10 min : le navigateur se reconnecte).
router.get('/flux', async (req, res) => {
  const db = req.app.locals.db;
  const vid = String(req.query.visiteur_id || '');
  if (!/^[0-9a-f-]{36}$/i.test(vid)) return res.status(400).json({ message: 'visiteur inconnu' });
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(`:${' '.repeat(2048)}\n\nretry: 3000\n\n`);
  const envoyer = (nom, data) => { if (!res.writableEnded) res.write(`event: ${nom}\ndata: ${JSON.stringify(data)}\n\n`); };
  let stop = () => {};
  const coeur = setInterval(() => {
    if (!res.writableEnded) res.write(': coeur\n\n');
    C.conversationDuVisiteur(db, vid).then((c) => c && C.toucher(db, c.id)).catch(() => {});
  }, 20000);
  const fin = setTimeout(() => res.end(), 10 * 60 * 1000);
  req.on('close', () => { stop(); clearInterval(coeur); clearTimeout(fin); });
  try {
    stop = C.abonner(vid, (evt) => envoyer('messages', [evt.message]));
    envoyer('pret', {});
    const r = await C.lirePublic(db, { visiteur_id: vid, apres: req.query.apres });
    if (r.messages.length) envoyer('messages', r.messages);
  } catch (e) { console.error('[Chat public] flux :', e.message); res.end(); }
});

module.exports = router;
