// Logo PixFeed du widget de chat, servi par le CRM (/widget/logo-pixfeed.png) : le widget ne dépend d'aucune image
// hébergée sur le WordPress. Copie faite une fois, à la première demande, dans backend/.cache/ (hors git) :
// depuis le fichier du site sur ce serveur (WIDGET_LOGO_FICHIER, sinon ~/pixfeed.net/wp-content/uploads/…), sinon
// téléchargé depuis WIDGET_LOGO_URL (le logo du menu de pixfeed.net). PNG vérifié (signature, 1 Mo au plus).
const fs = require('fs');
const os = require('os');
const path = require('path');

const CACHE = path.join(__dirname, '..', '.cache', 'widget-logo-pixfeed.png');
const SOURCE_URL = () => process.env.WIDGET_LOGO_URL || 'https://pixfeed.net/wp-content/uploads/2025/04/logo.png';
const SOURCE_FICHIER = () => process.env.WIDGET_LOGO_FICHIER || path.join(os.homedir(), 'pixfeed.net', 'wp-content', 'uploads', '2025', '04', 'logo.png');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const estPng = (b) => Buffer.isBuffer(b) && b.length > PNG.length && b.length <= 1024 * 1024 && b.subarray(0, 8).equals(PNG);

let enCours = null;
/** Chemin du logo en cache (copié au besoin) ; null s'il est introuvable. */
async function logo({ cache = CACHE, fichier = SOURCE_FICHIER(), url = SOURCE_URL(), get = null } = {}) {
  if (fs.existsSync(cache)) return cache;
  if (enCours) return enCours;
  enCours = (async () => {
    let b = null;
    try { const x = fs.readFileSync(fichier); if (estPng(x)) b = x; } catch { /* pas sur ce serveur */ }
    if (!b) {
      try {
        const r = await (get || ((u) => require('axios').get(u, { responseType: 'arraybuffer', timeout: 10000, maxContentLength: 1024 * 1024, validateStatus: () => true })))(url);
        const x = Buffer.from(r.data || []);
        if (r.status === 200 && estPng(x)) b = x;
      } catch { /* injoignable */ }
    }
    if (!b) return null;
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(cache, b);
    return cache;
  })().finally(() => { enCours = null; });
  return enCours;
}

module.exports = { logo, estPng, CACHE };
