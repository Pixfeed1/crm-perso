/* Signal « prestataire en difficulté ou disparu » : compteur et indices restants.
     node scripts/etat-prestataires.js              lecture seule
     node scripts/etat-prestataires.js --verifier   vérification complète d'abord (comme « Vérifier maintenant »)
     node scripts/etat-prestataires.js --identites  contrôle des identités « trouvées par le nom » (SIREN lu sur le site),
                                                    faux clients détachés, anciens portefeuilles relus
     node scripts/etat-prestataires.js --voir guiltek.fr,mooood.fr   détail de quelques prestataires (statut, citable, clients)
   N'affiche aucun accès. */
require('dotenv').config();
const { Pool } = require('pg');
const P = require('../services/prestataireService');

const pool = new Pool({ user: process.env.DB_USER || 'postgres', host: process.env.DB_HOST || 'localhost', database: process.env.DB_NAME || 'mcrm_dev', password: process.env.DB_PASSWORD || 'postgres', port: process.env.DB_PORT || 5432 });
const db = { pool };
const fmt = (d) => (d ? new Date(d).toLocaleDateString('fr-FR') : '');

const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
(async () => {
  if (process.argv.includes('--identites')) {
    const B = require('../services/prestatairesBodacc');
    const r = await B.controlerIdentites(db, {}, { limite: 500, portefeuilles: 100 });
    console.log(`Identités contrôlées : ${r.controles.length} (${r.confirmes.length} confirmée(s), ${r.a_verifier.length} à vérifier, ${r.homonymes.length} homonyme(s))`);
    for (const c of r.controles) console.log(`  ${c.domaine} : ${{ confirme: 'CONFIRMÉ (SIREN lu sur le site)', confirme_registre: `CONFIRMÉ PAR LE REGISTRE (${c.registre ? `${c.registre.adresse} ; ${c.registre.dirigeant}` : ''})`, a_verifier: `À VÉRIFIER (SIREN absent, confiance ${c.confiance}/100)`, rejete: c.motif ? `REJETÉ (${c.motif})` : 'HOMONYME (autre SIREN lu)' }[c.statut]}${c.indices.length ? ` · ${c.indices.join(', ')}` : ''}`);
    console.log(`Faux clients (grands domaines, institutions, plateformes) détachés : ${r.faux_clients_detaches}`);
    console.log(`Portefeuilles relus avec les nouvelles règles : ${r.portefeuilles_revus.length}`);
    for (const p of r.portefeuilles_revus) console.log(`  ${p.domaine} : ${p.erreur || `${p.retenus.length} client(s) retenu(s), ${p.detaches} détaché(s)${p.ecartes.length ? ` · écartés : ${p.ecartes.slice(0, 12).map((e) => `${e.domaine} (${e.raison})`).join(', ')}` : ''}`}`);
    console.log('');
  }
  if (arg('--voir')) {
    for (const d of arg('--voir').split(',').map((x) => x.trim()).filter(Boolean)) {
      try {
        const p = await P.detail(db, d);
        console.log(`${p.domaine} · ${p.statut}${p.motif ? ` (${p.motif})` : ''} · gravité ${p.gravite} · identité ${p.identite.statut}${p.identite.confiance !== null && p.identite.confiance !== undefined ? ` (${p.identite.confiance}/100)` : ''} · citable ${p.identite.statut === 'confirme' && p.gravite >= 2 ? 'oui' : 'non'} · ${p.clients.length} site(s) client(s)`);
        for (const c of p.clients) console.log(`    ${c.domain} : ${c.trouve_par}${c.preuve ? ` (${c.preuve})` : ''}`);
      } catch (e) { console.log(`${d} : ${e.message}`); }
    }
    console.log('');
  }
  if (process.argv.includes('--verifier')) {
    const inv = await P.inventaire(db);
    console.log(`Inventaire : ${inv.prestataires} prestataire(s), ${inv.nouveaux} nouveau(x), ${inv.retires.length} faux prestataire(s) retiré(s)${inv.retires.length ? ` (${inv.retires.join(', ')})` : ''}`);
    const debut = new Date();
    let n = 0;
    const surAvancee = (x) => { n += 1; console.log(`${String(n).padStart(4)}. ${x.domaine} : ${x.statut}${x.erreur ? ` (${x.erreur})` : ''}`); };
    for (;;) { const r = await P.verifier(db, { limite: 100, pas_depuis: debut, surAvancee }); if (r.verifies < 100) break; }
    console.log(`Vérification terminée : ${n} prestataire(s).`);
  }
  const loc = await require('../services/bodaccLocal').etat(db);
  console.log(`BODACC gardé dans le CRM : ${loc.sirens_suivis} SIREN suivi(s), ${loc.annonces_gardees} annonce(s), ${loc.jours_releves} jour(s) relevé(s)${loc.dernier_jour_releve ? ` (dernier : ${fmt(loc.dernier_jour_releve)})` : ''}`);
  const l = await P.lister(db, { gravite_min: 0, limite: 5000 });
  const t = l.totaux;
  console.log(`\n${t.procedure || 0} en procédure · ${t.ferme || 0} fermés · ${t.abandon || 0} indices · ${t.actif || 0} sans problème · ${t.a_verifier || 0} à vérifier`);
  const indices = l.prestataires.filter((p) => p.statut === 'abandon');
  console.log(`\nIndices restants (${indices.length}) :`);
  for (const p of indices) {
    console.log(`- ${p.domaine}${p.nom ? ` (${p.nom})` : ''} · ${p.nb_clients} site(s) client(s)`);
    for (const x of p.preuves || []) console.log(`    ${x.niveau === 0 ? 'faible' : 'indice'} : ${x.nature} (${x.source || 'vérification du site'} du ${fmt(x.date)})`);
  }
  const groupes = {
    'En procédure': (p) => p.statut === 'procedure',
    'Fermés': (p) => p.statut === 'ferme',
    'À vérifier (fermés selon les registres, site actif)': (p) => p.statut === 'a_verifier' && p.identite.statut === 'confirme' && p.verifie_le,
    'Site trouvé par le nom, SIREN absent du site (BODACC, non confirmé : à trancher)': (p) => p.identite.statut === 'a_verifier' && p.identite_statut === 'a_verifier',
    'Confirmés par le registre ou à la main (portefeuille lu, jamais cités)': (p) => ['confirme_registre', 'confirme_manuel'].includes(p.identite_statut),
    'Rejetés automatiquement (site étranger, rien du registre ; annulable dans l\'onglet)': (p) => p.identite_statut === 'rejete' && p.identite.par === 'auto',
  };
  for (const [titre, f] of Object.entries(groupes)) {
    const liste = l.prestataires.filter(f);
    if (liste.length) console.log(`\n${titre} (${liste.length}) : ${liste.map((p) => `${p.domaine} (${p.nb_clients})`).join(', ')}`);
  }
  const erreurs = l.prestataires.filter((p) => /(BODACC|annuaire des entreprises) :/.test(p.erreur || ''));
  if (erreurs.length) console.log(`\nDernière vérification en échec (BODACC ou annuaire), rattrapage automatique en cours ou à venir : ${erreurs.length}`);
})().catch((e) => { console.error('Erreur :', e.message); process.exitCode = 1; })
  // Fin nette : des connexions HTTP gardées ouvertes (keep-alive) ne doivent pas retenir le script.
  .finally(async () => { await pool.end().catch(() => {}); process.exit(process.exitCode || 0); });
