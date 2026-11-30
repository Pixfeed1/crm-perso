// Onglet Messagerie du CRM (session) — monté sous /api/messagerie.
//   GET  /                     conversations (canal, statut, q)       GET  /compteur   non lus
//   GET  /attente?version=N    attente longue : répond au prochain changement (25 s au plus)
//   GET  /reglages · PUT /reglages                                     disponibilité, textes, canaux, conservation…
//   GET  /reponses · POST /reponses · PUT /reponses/:id · DELETE /reponses/:id   réponses enregistrées
//   GET  /:id                  fil (notes comprises) ; marque les messages du visiteur comme lus
//   POST /:id/messages { texte, note }   réponse (vers le widget, puis par email si le visiteur est parti) ou note
//   POST /:id/statut { statut }          ouverte | en_attente | close
//   POST /:id/fiche                      rattacher à la fiche prospect de son email (créée sinon)
//   DELETE /:id { motif }                suppression à la demande (la fiche prospect reste)
const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const C = require('../services/chatService');

const router = express.Router();
router.use(authMiddleware);
const ok = (fn) => async (req, res) => {
  try { res.json(await fn(req.app.locals.db, req.body || {}, req)); }
  catch (e) {
    if (!e.status || e.status >= 500) console.error('[Messagerie]', e.message);
    res.status(e.status || 500).json({ message: e.message });
  }
};
router.get('/', ok((db, b, req) => C.lister(db, { canal: req.query.canal || null, statut: req.query.statut || null, q: req.query.q || null })));
router.get('/compteur', ok((db) => C.compteur(db)));
router.get('/attente', ok(async (db, b, req) => { await C.attendreCrm(Number(req.query.version) || 0, 25000); return C.compteur(db); }));
router.get('/reglages', ok(async (db) => { const r = await C.lireReglages(db); return { ...r, disponible_maintenant: C.disponible(r), origines_effectives: await C.originesAutorisees(db) }; }));
router.put('/reglages', ok(async (db, b) => { const r = await C.ecrireReglages(db, b); return { ...r, disponible_maintenant: C.disponible(r), origines_effectives: await C.originesAutorisees(db) }; }));
router.get('/reponses', ok((db) => C.reponses(db)));
router.post('/reponses', ok((db, b) => C.enregistrerReponse(db, { titre: b.titre, texte: b.texte, ordre: b.ordre })));
router.put('/reponses/:id', ok((db, b, req) => C.enregistrerReponse(db, { id: req.params.id, titre: b.titre, texte: b.texte, ordre: b.ordre })));
router.delete('/reponses/:id', ok((db, b, req) => C.supprimerReponse(db, req.params.id)));
router.get('/:id', ok((db, b, req) => C.detail(db, req.params.id)));
router.post('/:id/messages', ok((db, b, req) => C.repondre(db, req.params.id, { texte: b.texte, note: b.note === true })));
router.post('/:id/statut', ok((db, b, req) => C.changerStatut(db, req.params.id, b.statut)));
router.post('/:id/fiche', ok((db, b, req) => C.lierFiche(db, Number(req.params.id))));
router.delete('/:id', ok((db, b, req) => C.supprimer(db, req.params.id, { motif: b.motif || 'demande du visiteur' })));

module.exports = router;
