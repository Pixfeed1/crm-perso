// Messagerie en direct : une seule boucle d'attente longue partagée (barre du haut, onglet Messagerie). Le serveur
// répond dès qu'un message arrive (ou au bout de 25 s) ; chaque abonné reçoit { non_lus, conversations, version }.
import { messagerieAPI } from './api';

const abonnes = new Set();
let enCours = false;
let dernier = null;

async function boucle() {
  enCours = true;
  let version = 0;
  try { dernier = await messagerieAPI.compteur(); version = dernier.version; abonnes.forEach((f) => f(dernier)); } catch { /* réessai plus bas */ }
  while (abonnes.size) {
    try {
      const r = await messagerieAPI.attente(version);
      if (r.version !== version || !dernier || r.non_lus !== dernier.non_lus) { dernier = r; abonnes.forEach((f) => f(r)); }
      version = r.version;
    } catch (e) {
      if (e && e.status === 401) break;
      await new Promise((ok) => setTimeout(ok, 10000));
    }
  }
  enCours = false;
}

export function abonnerMessagerie(fn) {
  abonnes.add(fn);
  if (dernier) fn(dernier);
  if (!enCours) boucle();
  return () => abonnes.delete(fn);
}

// Petit son (sans fichier) à l'arrivée d'un message, si la page a déjà reçu un clic (règle des navigateurs).
export function sonNouveauMessage() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = 880; g.gain.value = 0.0001;
    o.connect(g); g.connect(ctx.destination); o.start();
    g.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35);
    o.stop(ctx.currentTime + 0.4); setTimeout(() => ctx.close(), 600);
  } catch { /* sans son */ }
}
