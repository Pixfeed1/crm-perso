// backend/server.js
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const morgan = require('morgan');
const path = require('path');
const dotenv = require('dotenv');
const cookieParser = require('cookie-parser');
const fs = require('fs');

// Fichiers temporaires du CRM (réanalyses, envois de dépôts, PDF) dans son propre dossier, sur la grande partition,
// et non dans le petit /tmp partagé du serveur (4 Go : plein, il bloque tout avec ENOSPC). Hérité par les scripts
// lancés (analyseur Python…). Au démarrage, ce qui y traîne depuis plus d'un jour est supprimé (ce dossier seulement).
{
  const tmp = process.env.CRM_TMPDIR || path.join(__dirname, 'tmp');
  try {
    fs.mkdirSync(tmp, { recursive: true });
    process.env.TMPDIR = tmp;
    const limite = Date.now() - 24 * 3600 * 1000;
    for (const f of fs.readdirSync(tmp)) {
      const p = path.join(tmp, f);
      try { if (fs.statSync(p).mtimeMs < limite) fs.rmSync(p, { recursive: true, force: true }); } catch { /* déjà parti */ }
    }
  } catch (e) { console.warn('[tmp] dossier temporaire du CRM :', e.message); }
}

const db = require('./config/pgConfig'); // Changé pour utiliser PostgreSQL
const { autoInitDatabase } = require('./scripts/autoInitDatabase');
const scheduledEmailWorker = require('./services/scheduledEmailWorker');
const maintenanceReminderWorker = require('./services/maintenanceReminderWorker');
const veilleMissionsWorker = require('./services/veilleMissionsWorker');
const domainSignalWorker = require('./services/domainSignalWorker');

// Charger les variables d'environnement
dotenv.config();

// Initialiser l'application Express
const app = express();

// Derriere le reverse-proxy Apache (cPanel) : faire confiance au premier proxy
// pour recuperer l'IP reelle (X-Forwarded-For/Proto). Requis AVANT le rate-limit.
app.set('trust proxy', 1);

// Configuration du logger
const logFormat = process.env.NODE_ENV === 'development' ? 'dev' : 'combined';
const accessLogStream = fs.createWriteStream(
  path.join(__dirname, 'access.log'), 
  { flags: 'a' }
);

// Middleware global pour logger toutes les requêtes
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// Securite des en-tetes HTTP, dont la Content-Security-Policy.
// Chaque directive est le resultat d'un inventaire du front (aucune source ajoutee
// « au cas ou » : une CSP trop large ne protege de rien, une CSP trop etroite casse
// l'application en silence) :
//  - script-src 'self' seulement : le build n'a aucun script inline
//    (INLINE_RUNTIME_CHUNK=false) et aucune librairie n'utilise WebAssembly.
//  - style-src 'unsafe-inline' : indispensable a React, framer-motion et aux apercus
//    d'emails (styles en attributs). C'est la seule concession.
//  - connect-src : l'API est servie par ce meme serveur ('self') ; seule
//    l'autocompletion d'adresse interroge directement api-adresse.data.gouv.fr.
//  - img-src : logos et signatures heberges sur pixfeed.net / jurojin.net, apercus
//    en data:/blob:, rendus du Diffuseur servis par media.jurojin.net.
//  - frame-src : apercus d'emails en <iframe srcDoc> et PDF generes en blob:.
//  - object-src 'none', base-uri 'self', frame-ancestors 'self' : durcissements
//    sans effet sur l'application.
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      'default-src': ["'self'"],
      'script-src': ["'self'"],
      'style-src': ["'self'", "'unsafe-inline'"],
      'img-src': ["'self'", 'data:', 'blob:', 'https://pixfeed.net', 'https://jurojin.net', 'https://media.jurojin.net'],
      'font-src': ["'self'", 'data:'],
      'connect-src': ["'self'", 'https://api-adresse.data.gouv.fr'],
      'frame-src': ["'self'", 'blob:', 'data:'],
      'media-src': ["'self'", 'blob:', 'data:'],
      'manifest-src': ["'self'"],
      'worker-src': ["'self'", 'blob:'],
      'object-src': ["'none'"],
      'base-uri': ["'self'"],
      'form-action': ["'self'"],
      'frame-ancestors': ["'self'"],
      'upgrade-insecure-requests': []
    }
  }
}));

// Chat du site (pixfeed.net) : script du widget chargé depuis un autre domaine (helmet le bloquerait par défaut) et
// API publique avec son propre CORS (origines du chat seulement, sans cookies), montés avant le CORS général.
app.get('/widget/chat.js', (req, res) => {
  // Revalidé à chaque chargement (réponse 304 si inchangé) : une correction du widget arrive tout de suite sur le site.
  res.set({ 'Cross-Origin-Resource-Policy': 'cross-origin', 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.sendFile(path.join(__dirname, 'public', 'widget', 'chat.js'));
});
app.get('/widget/logo-pixfeed.png', async (req, res) => {
  const f = await require('./services/widgetLogo').logo().catch(() => null);
  if (!f) return res.status(404).end();
  res.set({ 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'public, max-age=86400' });
  return res.sendFile(f);
});
app.use('/api/public/chat', require('./routes/chatPublicRoutes'));

// Middleware standard
// CORS : liste blanche explicite via ALLOWED_ORIGINS (origines separees par des
// virgules), sans aucun fallback permissif. Les credentials restent autorises.
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    // Pas d'en-tete Origin (same-origin, curl, health checks) ou origine listee : autorise
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Origine non autorisee par CORS'));
  },
  credentials: true
}));
app.use(cookieParser());

// Webhook Stripe (prélèvement maintenance) : monté AVANT express.json() car la
// vérification de signature exige le corps BRUT (express.raw dans ce routeur).
// Route publique serveur-à-serveur, sans authMiddleware.
app.use('/api/maintenance-billing', require('./routes/maintenanceBillingRoutes'));

// Brouillons WordPress préparés par Claude : envoi public par lien à usage unique (multipart, avant
// express.json) et routes réservées au serveur MCP (secret partagé). Voir routes/wpBrouillonRoutes.js.
app.use('/api/wp-depot', require('./routes/wpBrouillonRoutes').depot);
app.use('/api/wp-brouillon', require('./routes/wpBrouillonRoutes').mcp);

// Limite relevee : les pieces jointes des emails transitent en base64 dans le JSON
// (jusqu'a 15 Mo cote client, +33 % d'encodage). Avec la limite par defaut de 100 ko,
// tout envoi avec une PJ un peu lourde echouait en 413 sans message exploitable.
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: false, limit: '25mb' }));
app.use(morgan(logFormat, { stream: accessLogStream }));
app.use(morgan('dev'));

// Vérifier si JWT_SECRET est défini
if (!process.env.JWT_SECRET) {
  console.error("ERREUR CRITIQUE: JWT_SECRET n'est pas défini dans les variables d'environnement.");
  console.error("Ajoutez JWT_SECRET dans votre fichier .env");
  process.exit(1);
}

// Vérifier si les variables d'environnement PostgreSQL sont définies
if (!process.env.DB_USER || !process.env.DB_PASSWORD || !process.env.DB_HOST || !process.env.DB_NAME) {
  console.warn("ATTENTION: Certaines variables d'environnement PostgreSQL ne sont pas définies. Utilisation des valeurs par défaut.");
}

// Rendre la base de données accessible aux routes
app.locals.db = db;

// Journal central des emails : les services d'envoi n'ont pas accès à app.locals,
// on leur injecte la connexion ici pour qu'ils puissent enregistrer chaque envoi.
require('./services/emailLog').init(db.pool);

// Définir le port
const PORT = process.env.PORT || 5000;

// Définir explicitement les chemins des fichiers critiques
const publicPath = path.join(__dirname, 'public');
const frontendPath = path.join(__dirname, '../frontend');
const buildPath = path.join(frontendPath, 'build');
const indexPath = path.join(buildPath, 'index.html');

console.log('=== VÉRIFICATION DES CHEMINS ===');
console.log('Chemin public:', publicPath);
console.log('Chemin build frontend:', buildPath);
console.log('index.html existe:', fs.existsSync(indexPath), '(chemin:', indexPath, ')');
console.log('===============================');

// 1. Routes d'API - /api/*
// Routes publiques (AVANT authMiddleware)
app.use('/api/public', require('./routes/publicRoutes'));
app.use('/api/webhooks', require('./routes/webhookRoutes'));
app.use('/api/track', require('./routes/trackRoutes')); // pixel/redirection tracking emails

// Rate-limit cible sur les routes d'authentification sensibles (10 tentatives / 15 min / IP).
// Applique uniquement sur les POST concernes, pas en global.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Trop de tentatives. Veuillez reessayer dans 15 minutes.' }
});
app.post('/api/auth/login', authLimiter);
app.post('/api/auth/forgot-password', authLimiter);

app.use('/api/auth', require('./routes/authRoutes'));
app.use('/api/activities', require('./routes/activitiesRoutes'));
app.use('/api/emails', require('./routes/emailHistoryRoutes')); // historique global des envois
app.use('/api/leads', require('./routes/leadsRoutes'));
app.use('/api/leads', require('./routes/leadInteractionRoutes'));
app.use('/api/clients', require('./routes/clientsRoutes'));
app.use('/api/projects', require('./routes/projectsRoutes'));
app.use('/api/events', require('./routes/eventsRoutes'));
app.use('/api/goals', require('./routes/goalsRoutes'));
app.use('/api/objectif', require('./routes/objectifRoutes'));
app.use('/api/veille', require('./routes/veilleRoutes'));
app.use('/api/veille-reddit', require('./routes/veilleRedditRoutes')); // annonces Reddit (3D, PixFeed), tri sans IA, lecture seule
app.use('/api/sauvegardes', require('./routes/sauvegardeRoutes')); // copie chiffrée de la base sur Google Drive (Paramètres > Sauvegardes)
app.use('/api/charte', require('./routes/charteRoutes'));
app.use('/api/campagnes-connecteur', require('./routes/campagneConnecteurRoutes')); // campagnes de prospection pour le connecteur MCP (préparer, jamais valider ni envoyer) // charte de rédaction et identité des sites (versions, historique)
app.use('/api/seo/outreach', require('./routes/seoOutreachRoutes')); // netlinking multi-site (jurojin.net) : un seul endpoint d'envoi
app.use('/api/seo/backlinks', require('./routes/seoBacklinksRoutes')); // AVANT /api/seo (préfixe plus long)
// Connexion Google SEO en un clic : monte AVANT /api/seo (son callback est public,
// protege par un etat signe ; le routeur SEO exigerait un JWT que Google ne porte pas).
app.use('/api/seo/google', require('./routes/seoGoogleRoutes'));
app.use('/api/seo', require('./routes/seoRoutes'));
app.use('/api/revenues', require('./routes/revenuesRoutes'));
app.use('/api/reminders', require('./routes/reminderRoutes'));
app.use('/api/search', require('./routes/searchRoutes'));
app.use('/api/export', require('./routes/exportRoutes'));
app.use('/api/dashboard', require('./routes/dashboardRoutes'));
app.use('/api/sirene', require('./routes/sireneRoutes'));
app.use('/api/quotes', require('./routes/quoteRoutes'));
app.use('/api/invoices', require('./routes/invoiceRoutes'));
app.use('/api/payments', require('./routes/paymentRoutes'));
app.use('/api/settings', require('./routes/settingsRoutes'));
app.use('/api/tva-regimes', require('./routes/tvaRegimeRoutes'));
app.use('/api/payment-methods', require('./routes/paymentMethodRoutes'));
app.use('/api/upload', require('./routes/uploadRoutes'));
app.use('/api/prospection', require('./routes/prospectionRoutes'));
app.use('/api/calendar-sync', require('./routes/calendarSyncRoutes'));
app.use('/api/video-conference', require('./routes/videoConferenceRoutes'));
app.use('/api/review-requests', require('./routes/reviewRequestRoutes'));
app.use('/api/interventions', require('./routes/interventionRoutes'));
app.use('/api/interactions', require('./routes/interactionRoutes'));
app.use('/api/portefeuille/crawl', require('./routes/crawlRoutes'));
app.use('/api/portefeuille/signaux', require('./routes/domainSignalRoutes')); // nouveaux domaines .fr (AFNIC)
app.use('/api/portefeuille/marches', require('./routes/marchesRoutes')); // veille des marchés publics web (BOAMP)
app.use('/api/messagerie', require('./routes/messagerieRoutes')); // boîte de réception (chat du site)
app.use('/api/portefeuille/prestataires', require('./routes/prestataireRoutes')); // prestataires crédités en difficulté ou disparus (BODACC, SIRENE)
app.use('/api/affaires', require('./routes/affairesRoutes')); // affaires (lot 5) : plusieurs par entreprise
app.use('/api/campagnes', require('./routes/campaignRoutes')); // campagnes de prospection (préparer, relire, programmer)
app.use('/api/diffuseur', require('./routes/diffuseurRoutes')); // diffusion des créations 3D (préparation, validation, exports, dépôt Bluesky)
// Configurateur PC de jurojin.net : ses routes (/api/configurateur) sont branchées dans cet emplacement
// au démarrage, une fois la base prête (ses tâches lisent leurs tables dès le branchement).
const configurateurSlot = express.Router();
app.use(configurateurSlot);
app.use('/api/email-templates', require('./routes/emailTemplateRoutes'));
app.use('/api/email-signatures', require('./routes/emailSignatureRoutes'));
app.use('/api/maintenance-reports', require('./routes/maintenanceReportRoutes'));
app.use('/api/maintenance-contracts', require('./routes/maintenanceContractRoutes'));
app.use('/api/subscriptions', require('./routes/subscriptionRoutes'));
app.use('/api/scheduled-emails', require('./routes/scheduledEmailRoutes'));

// Lien court PUBLIC de paiement de maintenance (/pay/:token) : crée une session
// Stripe fraîche au clic et redirige vers Checkout. Monté AVANT le catch-all SPA.
app.use('/pay', require('./routes/maintenancePayRoutes'));

// Lien court via le sous-domaine pay.pixfeed.net : https://pay.pixfeed.net/{token}
// Ne matche QUE un token hexadécimal long (>=40 [a-f0-9]) directement à la racine,
// pour ne jamais entrer en conflit avec les routes du SPA (clients, maintenance, etc.).
// Monté AVANT le catch-all SPA. La logique est identique à /pay/:token.
const maintenanceContractController = require('./controllers/maintenanceContractController');
app.get(/^\/([a-f0-9]{40,})$/i, maintenanceContractController.payRedirect);

// Servir les fichiers uploadés en statique (protégés par auth si nécessaire)
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// 2. Servir les fichiers statiques du dossier public
app.use(express.static(publicPath));

// 3. Servir les fichiers statiques du build React
if (fs.existsSync(buildPath)) {
  console.log("[SERVER] Serving React frontend from:", buildPath);
  app.use(express.static(buildPath));
}

// 4. Redirection de la racine vers la page de login React
app.get('/', (req, res) => {
  console.log('[SERVER] Redirection de la racine vers /login');
  res.redirect('/login');
});

// 5. Toutes les autres routes sont gérées par React
app.get('*', (req, res) => {
  console.log(`[SERVER] Route: ${req.path}`);
  
  // Vérifier si la requête est pour un fichier statique ou API
  if (req.path.startsWith('/api/') || 
      req.path.startsWith('/static/') || 
      req.path.startsWith('/assets/')) {
    console.log('[SERVER] Ressource spécifique non trouvée:', req.path);
    return res.status(404).send('Ressource non trouvée: ' + req.path);
  }
  
  // Pour toutes les autres routes, servir l'application React
  if (fs.existsSync(indexPath)) {
    console.log(`[SERVER] Serving React app (index.html) pour route: ${req.path}`);
    res.sendFile(indexPath);
  } else {
    res.status(404).send(`
      <h1>Application React non trouvée</h1>
      <p>Le fichier index.html n'a pas été trouvé dans: ${indexPath}</p>
      <p>Exécutez "npm run build" dans le dossier frontend pour créer les fichiers nécessaires.</p>
    `);
  }
});

// Middleware de gestion des erreurs
app.use((err, req, res, next) => {
  console.error('Erreur serveur:', err);
  const statusCode = err.statusCode || 500;
  res.status(statusCode).json({
    status: 'error',
    statusCode,
    message: err.message || 'Erreur interne du serveur'
  });
});

// Fonction pour initialiser la base de données
async function initializeDatabase() {
  try {
    // Utiliser le système d'auto-initialisation qui vérifie et crée tout automatiquement
    await autoInitDatabase(db.pool);
  } catch (error) {
    console.log('');
    console.log('===========================================');
    console.log('⚠️  ERREUR D\'INITIALISATION DE LA BDD');
    console.log('===========================================');

    if (error.code === 'ECONNREFUSED') {
      console.error('❌ PostgreSQL n\'est pas accessible');
      console.error('   Port:', error.port || 5432);
      console.error('   Host:', error.address || 'localhost');
      console.error('');
      console.error('💡 SOLUTION:');
      console.error('   1. Vérifiez que PostgreSQL est installé');
      console.error('   2. Démarrez PostgreSQL :');
      console.error('      - Linux: sudo service postgresql start');
      console.error('      - Mac: brew services start postgresql');
      console.error('      - Windows: Démarrer le service PostgreSQL');
      console.error('   3. Vérifiez vos variables .env (DB_HOST, DB_PORT, etc.)');
    } else {
      console.error('❌ Erreur:', error.message);
      console.error('   Code:', error.code);
    }

    console.error('');
    console.error('⚠️  Le serveur va démarrer SANS base de données');
    console.error('   Les routes API ne fonctionneront pas correctement');
    console.log('===========================================');
    console.log('');
  }
}

// Démarrer le serveur après l'initialisation de la base de données
async function startServer() {
  // Initialiser la base de données
  await initializeDatabase();

  // Initialiser et démarrer le worker d'emails programmés
  scheduledEmailWorker.initialize(app.locals.db);
  scheduledEmailWorker.start();

  // Initialiser et démarrer le worker de rappel maintenance
  maintenanceReminderWorker.initialize(app.locals.db);
  maintenanceReminderWorker.start(); // Tous les jours à 9h00
  // Liste « à supprimer » : préparée le 1er du mois, jamais appliquée sans validation.
  require('./services/purgeService').start(app.locals.db);
  // Boîte d'envoi : réponses et rebonds relevés toutes les 15 min (si IMAP_* est réglé dans .env).
  require('./services/boiteService').start(app.locals.db);
  require('./services/sauvegardeDrive').start(app.locals.db);
  require('./services/outreachService').start(app.locals.db);       // netlinking : envois programmés, toutes les 5 min
  require('./services/outreachBoite').start(app.locals.db);         // netlinking : boîtes de réception des sites (lecture seule), toutes les 15 min
  require('./services/veilleReddit').start(app.locals.db);         // veille Reddit toutes les 10 min, bilan le lundi
  require('./services/marchesService').start(app.locals.db);        // marchés publics web : relevé du BOAMP à 7 h 47 et 13 h 47
  require('./services/prestataireService').start(app.locals.db);
  require('./services/chatService').start(app.locals.db);           // messagerie : réponse par email au visiteur parti (chaque minute), purge (4 h 12)
  require('./services/prestatairesBodacc').start(app.locals.db);    // agences web au BODACC chaque jour (6 h 37), leurs clients d'après leurs références   // prestataires crédités : vérification BODACC / SIRENE chaque lundi   // copie chiffrée sur Drive la nuit, test de relecture le dimanche
  // Prélèvements : les fiches restées « en attente » sont relues chez Stripe (webhook manqué)
  require('./services/maintenanceBillingService').startSyncEnAttente(app.locals.db);

  // Initialiser et démarrer le worker de veille missions (heure depuis veille_criteres)
  // start() est async : on l'attend et on logue toute erreur (pas d'échec silencieux).
  veilleMissionsWorker.initialize(app.locals.db);
  await veilleMissionsWorker.start().catch((e) => console.error('[Veille] Échec démarrage worker:', e.message));

  // Signaux de domaine : contrôles à échéance des .fr suivis (06:15)
  domainSignalWorker.initialize(app.locals.db);
  domainSignalWorker.start();

  // Configurateur PC : routes derrière l'authentification du CRM, tâches nuit / lundi / mois (Europe/Paris),
  // alertes et propositions envoyées par email à CONFIGURATEUR_MAIL_VALIDATION.
  try {
    require('./modules/configurateur').brancher(configurateurSlot, {
      db: db.pool,
      envoyerMail: ({ to, subject, text, html }) => require('./services/emailService').sendEmail({ to, subject, text, html, source: 'configurateur' }),
      authentifier: require('./middleware/authMiddleware')
    });
  } catch (e) {
    console.error('[Configurateur] Échec du branchement :', e.message);
  }

  // Démarrer le serveur HTTP
  const server = app.listen(PORT, () => {
    console.log('===========================================');
    console.log(`Serveur démarré sur le port ${PORT} en mode ${process.env.NODE_ENV}`);
    console.log(`Base de données: PostgreSQL sur ${process.env.DB_HOST || 'localhost'}`);
    console.log(`Version: ${new Date().toISOString()}`);

    if (!fs.existsSync(indexPath)) {
      console.log('');
      console.log('⚠️ AVERTISSEMENT: index.html non trouvé!');
      console.log('L\'application React ne pourra pas être servie correctement.');
      console.log('Exécutez "npm run build" dans le dossier frontend.');
      console.log('');
    }

    console.log('===========================================');
  });

  return server;
}

// Lancer le serveur
let server;
startServer().then(s => {
  server = s;
}).catch(error => {
  console.error('❌ Erreur fatale lors du démarrage du serveur:', error);
  process.exit(1);
});

// Gestion de la fermeture propre de la base de données et du serveur
process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

function gracefulShutdown() {
  console.log('Arrêt gracieux du serveur...');

  // Arrêter les workers
  scheduledEmailWorker.stop();
  maintenanceReminderWorker.stop();
  veilleMissionsWorker.stop();
  domainSignalWorker.stop();

  server.close(() => {
    console.log('Serveur HTTP fermé.');
    db.close((err) => {
      if (err) {
        console.error('Erreur lors de la fermeture de la base de données :', err.message);
      } else {
        console.log('Connexion à la base de données fermée');
      }
      process.exit(0);
    });
  });
  
  // Si le serveur ne se ferme pas dans les 10s, forcer la fermeture
  setTimeout(() => {
    console.error('Fermeture forcée du processus après délai d\'attente');
    process.exit(1);
  }, 10000);
}