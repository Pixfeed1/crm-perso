/* Essai du chat sur le serveur, de bout en bout, à travers LiteSpeed (adresse publique du CRM) :
     node scripts/essai-chat.js [https://crm.pixfeed.net]
   1. widget servi (chat.js, chargeable depuis pixfeed.net) ; 2. API publique et CORS ; 3. temps réel : la réponse du
   CRM arrive-t-elle tout de suite par le flux (SSE), ou le proxy la retient-il (le widget passe alors en attente
   longue, qui est aussi essayée) ? La conversation d'essai est supprimée à la fin. N'affiche aucun accès. */
require('dotenv').config();
const http = require('https');
const { Pool } = require('pg');
const C = require('../services/chatService');

const BASE = (process.argv[2] || 'https://crm.pixfeed.net').replace(/\/+$/, '');
const ORIGINE = 'https://pixfeed.net';
const pool = new Pool({ user: process.env.DB_USER || 'postgres', host: process.env.DB_HOST || 'localhost', database: process.env.DB_NAME || 'mcrm_dev', password: process.env.DB_PASSWORD || 'postgres', port: process.env.DB_PORT || 5432 });
const db = { pool };
const appel = async (chemin, o = {}) => {
  const r = await fetch(`${BASE}/api/public/chat${chemin}`, { ...o, headers: { 'Content-Type': 'application/json', Origin: ORIGINE } });
  return { status: r.status, cors: r.headers.get('access-control-allow-origin'), corps: await r.json().catch(() => ({})) };
};

(async () => {
  let conv = null;
  try {
    const w = await fetch(`${BASE}/widget/chat.js`);
    console.log(`1. Widget : HTTP ${w.status}, Cross-Origin-Resource-Policy = ${w.headers.get('cross-origin-resource-policy') || 'absent'} ${w.status === 200 && w.headers.get('cross-origin-resource-policy') === 'cross-origin' ? 'OK' : 'PROBLÈME'}`);
    const cfg = await appel('/config');
    console.log(`2. API publique : HTTP ${cfg.status}, CORS pour ${ORIGINE} : ${cfg.cors === ORIGINE ? 'OK' : `PROBLÈME (${cfg.cors})`}, disponible : ${cfg.corps.disponible ? 'oui' : 'non'}`);
    const vid = (await appel('/conversation', { method: 'POST', body: '{}' })).corps.visiteur_id;
    const m = await appel('/messages', { method: 'POST', body: JSON.stringify({ visiteur_id: vid, texte: 'Essai technique du chat (supprimé automatiquement)', source: 'essai-chat' }) });
    if (m.status !== 200) throw new Error(`envoi refusé : HTTP ${m.status} ${m.corps.message || ''}`);
    conv = (await C.conversationDuVisiteur(db, vid)).id;
    // 3. Flux SSE à travers le proxy.
    const sse = await new Promise((ok) => {
      const debut = Date.now();
      let pret = null, recu = null, tampon = '';
      const req = http.get(`${BASE}/api/public/chat/flux?visiteur_id=${vid}&apres=999999999`, { headers: { Origin: ORIGINE, Accept: 'text/event-stream' } }, (res) => {
        res.setEncoding('utf8');
        res.on('data', (x) => {
          tampon += x;
          if (pret === null && /event: pret/.test(tampon)) { pret = Date.now() - debut; setTimeout(() => C.repondre(db, conv, { texte: 'Réponse d\'essai' }).catch(() => {}), 300); }
          if (recu === null && /Réponse d'essai/.test(tampon)) { recu = Date.now() - debut; req.destroy(); ok({ pret, recu }); }
        });
      });
      req.on('error', () => {});
      setTimeout(() => { req.destroy(); ok({ pret, recu }); }, 15000);
    });
    if (sse.recu !== null) console.log(`3. Temps réel (SSE) : OK, flux ouvert en ${sse.pret} ms, réponse reçue ${sse.recu - sse.pret} ms après`);
    else {
      console.log(`3. Temps réel (SSE) : ${sse.pret === null ? 'flux jamais ouvert' : 'réponse retenue'} par le proxy → le widget passera en attente longue`);
      const debut = Date.now();
      const attente = appel(`/messages?visiteur_id=${vid}&apres=999999999&attendre=1`);
      setTimeout(() => C.repondre(db, conv, { texte: 'Seconde réponse' }).catch(() => {}), 500);
      const r = await attente;
      console.log(`   Attente longue : HTTP ${r.status} en ${Date.now() - debut} ms ${r.status === 200 && Date.now() - debut < 10000 ? 'OK' : 'PROBLÈME'}`);
    }
  } catch (e) { console.error('Erreur :', e.message); process.exitCode = 1; }
  finally {
    if (conv) { await C.supprimer(db, conv, { motif: 'essai technique' }).catch(() => {}); console.log('Conversation d\'essai supprimée.'); }
    await pool.end().catch(() => {}); process.exit(process.exitCode || 0);
  }
})();
