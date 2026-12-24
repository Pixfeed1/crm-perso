// mcp_seo/server.js
// Serveur MCP SEO — connecteur LECTURE SEULE des données SEO du CRM pour Claude.
// SÉCURITÉ : Bearer statique (timing-safe), rate limiting, logs d'accès, écoute locale
// (TLS assuré par le reverse proxy nginx). Service systemd autonome, hors process CRM.
import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { pool } from './db.js';

// Liste tolérante : accepte aussi une chaîne (« a,b » ou '["a","b"]'), pour un client qui aurait gardé
// une ancienne fiche de l'outil et enverrait le paramètre en texte.
const liste = (item) => z.preprocess((v) => {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (t.startsWith('[')) { try { return JSON.parse(t); } catch { /* texte simple */ } }
  return t ? t.split(',').map((x) => x.trim()).filter(Boolean) : [];
}, item);
import * as tools from './tools.js';
import * as bing from './bing.js';
import { getLivePage } from './live.js';
import { getContenuBrut } from './contenu.js';
import { getPageDossier } from './dossier.js';
import { checkUrls, MAX_URLS } from './checks.js';
import { getSiteResources } from './ressources.js';
import { getCharte, versionCharte } from './charte.js';
import { campagnes } from './campagnes.js';
import { demanderDepot, prepareDraft, repointerLiens, poserEtiquettes, modifierMedia, poserLien, modifierSeo, provenanceGa4, envoyerMailOutreach, annulerOutreach, verifierDejaContacte, listerOutreach, marquerReponse, listerReponses, lireMessage, ajouterCibles, creerNiche, modifierCharte } from './brouillon.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const TOKEN = process.env.MCP_SEO_TOKEN || '';
const PORT = parseInt(process.env.MCP_SEO_PORT || '8790', 10);
const RATE_MAX = parseInt(process.env.MCP_SEO_RATE_MAX || '60', 10); // requêtes / minute / IP
const LOG_FILE = process.env.MCP_SEO_LOG || path.join(__dirname, 'access.log');

if (TOKEN.length < 40) {
  console.error('[MCP] MCP_SEO_TOKEN manquant ou trop court (>= 40 caractères requis). Arrêt.');
  process.exit(1);
}

// --- Journalisation des accès (qui/quoi/quand) ---
function log(ip, msg, status) {
  const line = `${new Date().toISOString()}\t${ip}\t${status}\t${msg}\n`;
  try { fs.appendFile(LOG_FILE, line, () => {}); } catch (e) { /* best effort */ }
}

// --- Auth Bearer en comparaison à temps constant ---
function authOk(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return false;
  const provided = Buffer.from(m[1]);
  const expected = Buffer.from(TOKEN);
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

// --- Rate limiting basique en mémoire (fenêtre fixe d'1 minute / IP) ---
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const slot = Math.floor(now / 60000);
  const key = `${ip}:${slot}`;
  const n = (hits.get(key) || 0) + 1;
  hits.set(key, n);
  if (hits.size > 5000) { for (const k of hits.keys()) if (!k.endsWith(`:${slot}`)) hits.delete(k); }
  return n > RATE_MAX;
}

// --- Construction d'un serveur MCP (un par requête en mode stateless) ---
function buildServer() {
  const server = new McpServer({ name: 'crm-seo', version: '1.0.0' });
  const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });

  server.tool(
    'get_opportunities',
    "Pages prioritaires (potentiel SEO sous-exploité) : fort intérêt Google mais maillage faible (pages vivantes seulement). Renvoie url (adresse finale, telle que le site la sert), titre, score, impressions/clics/position, et suggestions de liens internes.",
    { site_id: z.number().int(), min_impressions: z.number().int().optional() },
    async ({ site_id, min_impressions }) => ok(await tools.getOpportunities(pool, site_id, min_impressions ?? 20))
  );

  server.tool(
    'get_page_content',
    "Contenu et métadonnées d'une page : titre, meta description, catégorie, type, focus keyword, nombre de mots et extrait de texte (pour le maillage sémantique).",
    { site_id: z.number().int(), url: z.string() },
    async ({ site_id, url }) => ok(await tools.getPageContent(pool, site_id, url))
  );

  server.tool(
    'list_link_targets',
    "Pages-cibles candidates pour le maillage interne (glossaire et autres CPT de contenu) : titre, url, slug, catégorie. Filtrable par catégorie.",
    { site_id: z.number().int(), category: z.string().optional() },
    async ({ site_id, category }) => ok(await tools.listLinkTargets(pool, site_id, category ?? null))
  );

  server.tool(
    'get_page_keywords',
    "Requêtes Google Search Console d'une page : mot-clé, position (pondérée), impressions, clics, CTR, plus la dispersion (min, max, écart-type, jours avec impressions) et representative=false quand la position est un rang dans un bloc (écart-type nul et < 100 impressions). search_type : web (défaut), image, discover.",
    { site_id: z.number().int(), url: z.string(), days: z.number().int().optional(), search_type: z.enum(['web','image','video','news','discover']).optional() },
    async ({ site_id, url, days, search_type }) => ok(await tools.getPageKeywords(pool, site_id, url, days ?? 28, search_type ?? 'web'))
  );

  server.tool(
    'list_sites',
    "Liste les sites suivis dans le CRM : site_id, domaine, nombre de pages, dates de dernier crawl et de dernière synchro Search Console. À appeler EN PREMIER pour connaître le site_id à passer aux autres outils.",
    {},
    async () => ok(await tools.listSites(pool))
  );

  server.tool(
    'get_site_overview',
    "Vue d'ensemble du site : pages vivantes par santé (orphelines/affamées/réservoirs/saines), liens internes, non indexées, impressions/clics GSC 28j, quasi-victoires (positions 11-20), dates de dernier crawl et synchro. Pages supprimées (404/410) et redirigées comptées à part (pages_supprimees, pages_redirigees), hors santé ; liens_vers_pages_mortes : liens internes qui pointent encore vers elles (depuis, ancre, vers, etat, redirige_vers), à corriger.",
    { site_id: z.number().int() },
    async ({ site_id }) => ok(await tools.getSiteOverview(pool, site_id))
  );
  server.tool(
    'recrawler_page',
    "Recrawle UNE page tout de suite, sans attendre le crawl de nuit : juste après un lien posé, un article remplacé ou une suppression. Le worker SEO relit son code HTTP final (supprimée 404/410, redirigée, avec sa cible), son contenu et ses liens sortants, puis recalcule le PageRank et la santé du site. Attend le résultat jusqu'à 60 s (attendre, 0 à 120) : etat, http_status, url (adresse finale), redirige_vers, sante, liens_entrants, liens_sortants. Sans résultat à temps : job_id, à relire avec recrawler_page { job_id }. Refusé si une autre tâche SEO tourne sur le site (le crawl de nuit par exemple). Page inconnue du crawl : ajoutée au crawl de nuit.",
    { site_id: z.number().int().optional(), url: z.string().optional(), job_id: z.number().int().optional(), attendre: z.number().int().optional() },
    async (a) => compactJson(await campagnes('seo-recrawler-page', a, 150 * 1000))
  );

  server.tool(
    'get_audit',
    "Audit technique agrégé : état du sitemap (URLs, 404) et compteurs de problèmes on-page (meta description absente/trop longue, title trop long, H1 absent/multiple, noindex, canonical vers autre URL, mixed content, erreurs HTTP, contenu court, images sans alt).",
    { site_id: z.number().int() },
    async ({ site_id }) => ok(await tools.getAudit(pool, site_id))
  );

  server.tool(
    'get_cannibalisation',
    "Cannibalisation de mots-clés : requêtes Google où PLUSIEURS pages du site captent des impressions (positions et CTR dilués). Par requête : pages concurrentes avec impressions/clics/position. Choisir UNE page cible par requête.",
    { site_id: z.number().int(), days: z.number().int().optional(), min_impressions: z.number().int().optional() },
    async ({ site_id, days, min_impressions }) => ok(await tools.getCannibalisation(pool, site_id, days ?? 28, min_impressions ?? 10))
  );

  // ---- Indexation Google (URL Inspection) ----
  server.tool(
    'get_indexation_summary',
    "Verdict d'indexation Google du site : combien de pages indexées, en échec, neutres, et la répartition par état de couverture (« Explorée, actuellement non indexée », « Introuvable (404) »…). Indique aussi combien de pages n'ont jamais été inspectées. Source : API URL Inspection, décalage possible de quelques jours.",
    { site_id: z.number().int() },
    async ({ site_id }) => ok(await tools.getIndexationSummary(pool, site_id))
  );
  server.tool(
    'get_google_404s',
    "Les 404 vues par Google, AVEC leur origine (referring_urls = les pages qui pointent vers l'URL cassée, donc l'article à corriger). Ces URLs ne sont ni dans le sitemap ni dans le crawl : ce sont d'anciennes adresses mémorisées par Google ou des liens internes cassés. `encore_au_crawl` dit si l'URL existe encore côté site.",
    { site_id: z.number().int(), limit: z.number().int().optional() },
    async ({ site_id, limit }) => ok(await tools.getGoogle404s(pool, site_id, limit ?? 100))
  );
  server.tool(
    'get_canonical_mismatches',
    "Pages où Google a retenu une canonique DIFFÉRENTE de celle déclarée : signe de contenu dupliqué ou de pages trop proches. Google affiche alors l'autre page à la place de celle visée.",
    { site_id: z.number().int(), limit: z.number().int().optional() },
    async ({ site_id, limit }) => ok(await tools.getCanonicalMismatches(pool, site_id, limit ?? 100))
  );
  server.tool(
    'get_stale_crawls',
    "Pages que Google n'a plus explorées depuis N jours (90 par défaut) : il s'en désintéresse. Croisé avec le value_score pour repérer les pages importantes abandonnées.",
    { site_id: z.number().int(), days: z.number().int().optional(), limit: z.number().int().optional() },
    async ({ site_id, days, limit }) => ok(await tools.getStaleCrawls(pool, site_id, days ?? 90, limit ?? 100))
  );
  server.tool(
    'get_indexation_changes',
    "Historique des bascules d'indexation sur N jours : pages devenues indexées, pages désindexées. C'est ce qui permet de mesurer l'effet réel d'une refonte éditoriale ou d'une correction technique.",
    { site_id: z.number().int(), days: z.number().int().optional(), limit: z.number().int().optional() },
    async ({ site_id, days, limit }) => ok(await tools.getIndexationChanges(pool, site_id, days ?? 30, limit ?? 200))
  );

  // ---- Sitemap, redirections, cannibalisation editoriale ----
  server.tool(
    'check_sitemap',
    "Dit si une URL précise figure au sitemap, dans quel sous-sitemap, et avec quel lastmod. Évite le curl manuel.",
    { site_id: z.number().int(), url: z.string() },
    async ({ site_id, url }) => ok(await tools.checkSitemap(pool, site_id, url))
  );
  server.tool(
    'get_sitemap_gaps',
    "Écarts entre le sitemap et la réalité : pages publiées ABSENTES du sitemap (hors noindex — Google risque de les manquer), et URLs déclarées au sitemap JAMAIS vues au crawl (URL fantôme ou page orpheline).",
    { site_id: z.number().int(), limit: z.number().int().optional() },
    async ({ site_id, limit }) => ok(await tools.getSitemapGaps(pool, site_id, limit ?? 200))
  );
  server.tool(
    'get_redirects',
    "Chaînes de redirection du site. Signale en priorité les 301 vers l'ACCUEIL — Google les traite comme des soft 404, le contenu attendu ayant disparu — puis les chaînes de plus d'un saut, qui diluent le signal.",
    { site_id: z.number().int(), limit: z.number().int().optional() },
    async ({ site_id, limit }) => ok(await tools.getRedirects(pool, site_id, limit ?? 200))
  );
  server.tool(
    'get_focus_keyword_conflicts',
    "Contenus qui visent le MÊME focus keyword Yoast. Complète get_cannibalisation : celui-ci part des requêtes GSC et ne voit que ce qui a déjà des impressions, alors qu'ici on part de l'intention éditoriale, ce qui détecte le conflit avant qu'il ne coûte des positions.",
    { site_id: z.number().int() },
    async ({ site_id }) => ok(await tools.getFocusKeywordConflicts(pool, site_id))
  );

  server.tool(
    'get_pagespeed',
    "Core Web Vitals / PageSpeed des pages mesurées (accueil + pages les plus vues) : score Lighthouse mobile/desktop, LCP/CLS/TBT labo, LCP/INP/CLS terrain CrUX (utilisateurs réels, ce que Google utilise pour classer), opportunités d'optimisation avec gain estimé. Pour prioriser les corrections de vitesse.",
    { site_id: z.number().int(), limit: z.number().int().optional() },
    async ({ site_id, limit }) => ok(await tools.getPageSpeed(pool, site_id, limit ?? 50))
  );

  server.tool(
    'get_traffic',
    "Trafic Google Analytics 4 du site (sessions, utilisateurs, pages vues, taux d'engagement, part organique), par canal d'acquisition et par page, avec les clics et la position Search Console en regard. Pour savoir ce que les visiteurs FONT une fois arrivés : une page classée à faible engagement est un problème de contenu.\nBloc « provenance » (GA4 en direct) : visiteurs (visites engagées = vrais visiteurs, sessions brutes, robots probables), par_jour (visites engagées et sessions par canal) ; d'où vient le trafic : source / support (sessions, utilisateurs, taux et durée moyenne d'engagement), sites référents et pages d'arrivée, pages référentes, pays, appareils, navigateurs du canal Direct, noms d'hôte (trafic parasite signalé).\ncanal (Direct, Organic Search, Referral, Organic Social, Email, Unassigned…) : détaille un seul canal. Lecture seule.",
    { site_id: z.number().int(), days: z.number().int().optional(), limit: z.number().int().optional(), canal: z.string().optional() },
    async ({ site_id, days, limit, canal }) => {
      const prov = await provenanceGa4(site_id, days ?? 28, canal, Math.min(limit ?? 25, 100));
      if (canal) return compactJson({ fetched_at: new Date().toISOString(), site_id, ...prov });
      return compactJson({ fetched_at: new Date().toISOString(), ...(await tools.getTraffic(pool, site_id, days ?? 28, limit ?? 50)), provenance: prov });
    }
  );

  server.tool(
    'get_authority',
    "Autorité du domaine et liens entrants : score Open PageRank (0-10, équivalent gratuit de l'Authority Score), rang mondial, domaines référents, liens entrants connus de Bing (par domaine source, avec ancres et pages cibles), liens gagnés/perdus sur 30 jours, tendance. Pour juger le netlinking et repérer des liens perdus à récupérer.",
    { site_id: z.number().int(), days: z.number().int().optional(), limit: z.number().int().optional() },
    async ({ site_id, days, limit }) => ok(await tools.getAuthority(pool, site_id, days ?? 30, limit ?? 50))
  );

  server.tool(
    'get_position_context',
    "D'où vient la position d'une page : impressions par type de recherche (web / image / discover), par pays, appareil et apparence dans les résultats (carrousel, AMP, vidéo…), plus la dispersion de chaque mot-clé (min, max, écart-type, jours). À appeler AVANT d'interpréter une position : écart-type nul + peu d'impressions = rang dans un bloc imbriqué, pas dans la page de résultats.",
    { site_id: z.number().int(), url: z.string(), days: z.number().int().optional() },
    async ({ site_id, url, days }) => ok(await tools.getPositionContext(pool, site_id, url, days ?? 28))
  );

  server.tool(
    'get_ctr_anomalies',
    "Pages bien positionnées mais peu cliquées (CTR très sous la moyenne attendue pour leur position) : title/meta description à réécrire. Triées par clics potentiels récupérables, avec les défauts on-page connus (meta absente/courte/longue, title long).",
    { site_id: z.number().int(), days: z.number().int().optional(), min_impressions: z.number().int().optional() },
    async ({ site_id, days, min_impressions }) => ok(await tools.getCtrAnomalies(pool, site_id, days ?? 28, min_impressions ?? 30))
  );

  server.tool(
    'search_pages',
    "Recherche des pages du site par mot-clé/sujet (match sur URL, titre, focus keyword et tags) : renvoie url (adresse finale, barre comprise), titre, type, catégorie, santé, liens entrants, jus interne et métriques GSC (impressions/clics/position). À utiliser pour trouver le contenu existant sur un sujet SANS deviner les slugs. Une page supprimée ou redirigée apparaît en fin de liste avec etat (supprimee | redirigee), http_status et redirige_vers, sans santé.",
    { site_id: z.number().int(), q: z.string(), limit: z.number().int().optional() },
    async ({ site_id, q, limit }) => ok(await tools.searchPages(pool, site_id, q, limit ?? 20))
  );

  server.tool(
    'get_keyword_volume',
    "Volume de recherche d'un mot-clé (impressions Bing sur 3 mois glissants, via l'API Bing Webmaster Tools). known=false = mot-clé inconnu de Bing (volume quasi nul). Pour calibrer la demande AVANT d'écrire un contenu.",
    { q: z.string(), country: z.string().optional(), language: z.string().optional() },
    async ({ q, country, language }) => ok(await bing.getKeywordVolume(q, country ?? 'fr', language ?? 'fr-FR'))
  );

  server.tool(
    'get_related_keywords',
    "Mots-clés associés à une requête avec leurs volumes (impressions Bing 3 mois) : révèle les variantes et sujets adjacents auxquels on n'a pas pensé. Triés par volume décroissant.",
    { q: z.string(), country: z.string().optional(), language: z.string().optional(), limit: z.number().int().optional() },
    async ({ q, country, language, limit }) => ok(await bing.getRelatedKeywords(q, country ?? 'fr', language ?? 'fr-FR', limit ?? 25))
  );

  server.tool(
    'get_backlink_counts',
    "Backlinks EXTERNES vus par Bing : nombre de liens entrants par page du site (quelles pages attirent des liens). site_url = la propriété validée dans Bing Webmaster Tools (ex. https://jurojin.net/). Gratuit là où Ahrefs facture.",
    { site_url: z.string(), limit: z.number().int().optional() },
    async ({ site_url, limit }) => ok(await bing.getBacklinkCounts(site_url, limit ?? 50))
  );

  server.tool(
    'get_page_backlinks',
    "Backlinks EXTERNES d'une page précise vus par Bing : les URLs sources qui pointent vers elle (avec leur titre). Complète get_page_links (liens INTERNES) avec la vue externe.",
    { site_url: z.string(), url: z.string(), limit: z.number().int().optional() },
    async ({ site_url, url, limit }) => ok(await bing.getPageBacklinks(site_url, url, limit ?? 100))
  );

  server.tool(
    'get_page_links',
    "Liens internes d'une page : entrants (qui pointe vers elle, avec ancres et jus des donneurs) et sortants (vers quelles pages elle pointe). Essentiel pour raisonner le maillage d'une page précise.",
    { site_id: z.number().int(), url: z.string() },
    async ({ site_id, url }) => ok(await tools.getPageLinks(pool, site_id, url))
  );

  server.tool(
    'list_link_campaigns',
    "Campagnes de backlinks (netlinking) : niches avec leur site (site_id, site), leurs compteurs (cibles découvertes, contactées, liens obtenus) et l'état de la découverte. site_id filtre sur un site. À appeler EN PREMIER pour obtenir l'id de campagne. Une campagne se crée par son nom avec ajouter_cibles(niche_nom) ou envoyer_mail_outreach(niche_nom).",
    { site_id: z.number().int().optional() },
    async ({ site_id }) => ok(await tools.listLinkCampaigns(pool, site_id ?? null))
  );

  server.tool(
    'get_link_targets',
    "Cibles backlinks d'une campagne. Par cible : score 0-100 avec score_criteres (nb de critères mesurés sur 3 ; < 3 = score partiel, détail dans score_detail), autorité (Open PageRank), trafic réel (CrUX), pertinence (liens vers les hubs, uniquement découverte par graphe), plateforme détectée et règle de rel appliquée (platform_rule_note), dofollow (TRUE = au moins un emplacement laisse passer un lien dofollow, NULL = jamais vérifié) avec la liste des emplacements vérifiés (article, sources, blogroll, commentaire, forum_message… avec rel et URL de lecture), porte d'entrée (porte_type email/formulaire/compte/reseau/commentaire, porte_url, porte_note), concurrent (décision humaine) / concurrent_probable (détection auto, motif dans concurrent_motif), statut. Les concurrents sont EXCLUS par défaut (inclure_concurrents=true pour les voir). Triées par score.",
    { campaign_id: z.number().int(), statut: z.string().optional(), limit: z.number().int().optional(), inclure_concurrents: z.boolean().optional() },
    async ({ campaign_id, statut, limit, inclure_concurrents }) => ok(await tools.getLinkTargets(pool, campaign_id, statut ?? null, limit ?? 50, inclure_concurrents ?? false))
  );

  server.tool(
    'list_link_platform_rules',
    "Règles de rel par plateforme, tranchées sur le terrain et appliquées automatiquement à la vérification (Forumactif/Forumotion, Invision, FluxBB, Shaarli, commentaires WordPress…) : emplacement concerné, rel constaté, dofollow ou non, motif.",
    {},
    async () => ok(await tools.listLinkPlatformRules(pool))
  );

  server.tool(
    'record_link_rel',
    "ÉCRITURE. Enregistre une lecture du rel faite dans le DOM d'une cible, PAR EMPLACEMENT (le rel varie dans un même site : corps d'article, bloc sources, blogroll, commentaires, messages de forum). Donne l'URL exacte où la lecture a été faite et le rel tel que lu ('' si aucun attribut). Un rel non concluant (« à vérifier », « ? », texte libre) est refusé et rien n'est enregistré. Le dofollow de la cible est recalculé (au moins un emplacement dofollow). À appeler dès qu'une vérification manuelle est faite, pour ne jamais la refaire.",
    { campaign_id: z.number().int(), domain: z.string(), emplacement: z.enum(['article','sources','blogroll','commentaire','forum_message','partenaires','profil','pied','autre']), rel: z.string(), url: z.string().optional(), note: z.string().optional() },
    async ({ campaign_id, domain, emplacement, rel, url, note }) => ok(await tools.recordLinkRel(pool, campaign_id, domain, emplacement, rel, url ?? null, note ?? null))
  );

  server.tool(
    'update_link_target',
    "ÉCRITURE limitée. Renseigne sur une cible : la porte d'entrée (porte_type email/formulaire/compte/reseau/commentaire/aucune, porte_url, porte_note = contrainte à connaître : champ obligatoire, reCAPTCHA, limite…), le marquage concurrent (concurrent true/false + concurrent_motif) et les notes. Statut : une seule transition permise, la réouverture d'une cible écartée à tort (statut « ecarte » -> « nouveau », avec raison obligatoire, ex. détection de langue erronée) ; la raison d'écart est vidée, la réouverture datée (reactive_le, reactive_raison) et la vérification automatique ne la réécarte plus. Toute autre transition est refusée sans rien modifier (un « contacte », un refus ou un lien obtenu ne sont jamais écrasés). Ne touche pas aux envois : une cible rouverte se contacte ensuite normalement.",
    { campaign_id: z.number().int(), domain: z.string(), porte_type: z.string().optional(), porte_url: z.string().optional(), porte_note: z.string().optional(), concurrent: z.boolean().optional(), concurrent_motif: z.string().optional(), notes: z.string().optional(), statut: z.string().optional(), raison: z.string().optional() },
    async ({ campaign_id, domain, ...fields }) => ok(await tools.updateLinkTarget(pool, campaign_id, domain, fields))
  );

  server.tool(
    'get_link_outreach_status',
    "État de l'outreach d'une campagne backlinks : emails de demande de lien envoyés (depuis le Gmail perso), ouvertures/clics trackés, réponses, et nombre de relances dues.",
    { campaign_id: z.number().int() },
    async ({ campaign_id }) => ok(await tools.getLinkOutreachStatus(pool, campaign_id))
  );

  server.tool(
    'get_live_page',
    "Lit une page EN DIRECT (lecture seule) : fiche WordPress et champs Yoast, contenu brut structuré (titres, paragraphes, liens, images, shortcodes),\npage publique hors cache (code, redirections, title, meta, canonique, robots, H1, Articles similaires) et liens internes entrants. Chaque bloc indique sa source.",
    { site_id: z.number().int(), url: z.string() },
    // JSON compact (sans indentation) : la sortie est déjà dense
    async ({ site_id, url }) => ({ content: [{ type: 'text', text: JSON.stringify(await getLivePage(pool, site_id, url)) }] })
  );

  const compactJson = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

  server.tool(
    'get_contenu_brut',
    "LECTURE SEULE. La page telle que WordPress la STOCKE (API REST, context=edit), au caractère près : id, type, statut, slug, date de modification (GMT),\ntitle.raw, excerpt.raw et content.raw (commentaires de blocs Gutenberg, codes courts et HTML compris, sans rendu ni nettoyage), longueur, nombre de blocs, codes courts\net empreinte sha256 de content.raw (à reprendre dans base_sha256 de prepare_draft pour remplacer des passages). Par url, ou par id (type facultatif).\nContenu long : découpage en morceaux (debut, longueur en caractères ; morceau.suite indique le suivant). Tous types, tous sites. Aucune écriture.",
    { site_id: z.number().int(), url: z.string().optional(), id: z.number().int().optional(), type: z.string().optional(), debut: z.number().int().min(0).optional(), longueur: z.number().int().min(1).optional() },
    async ({ site_id, url, id, type, debut, longueur }) => compactJson(await getContenuBrut(pool, site_id, { url, id, type, debut, longueur }))
  );

  server.tool(
    'get_page_dossier',
    "Tout ce que le CRM sait d'une page, chaque bloc daté et sourcé : indexation et sitemap, Search Console (totaux, requêtes, pays), volumes Bing,\ncannibalisation (requêtes et phrase-clé), liens entrants du crawl, backlinks (ancre, dofollow), redirections. Données du CRM, pas de lecture du site.",
    { site_id: z.number().int(), url: z.string(), days: z.number().int().optional() },
    async ({ site_id, url, days }) => compactJson(await getPageDossier(pool, site_id, url, days ?? 90))
  );

  server.tool(
    'check_urls',
    `Vérifie en direct jusqu'à ${MAX_URLS} adresses, internes ou externes : code HTTP, adresse finale après redirections, title.\nPour les internes en plus : id, type et statut WordPress, canonique, noindex, état d'indexation connu du CRM avec sa date.`,
    { site_id: z.number().int(), urls: liste(z.array(z.string()).max(MAX_URLS)) },
    async ({ site_id, urls }) => compactJson(await checkUrls(pool, site_id, urls))
  );

  server.tool(
    'get_site_resources',
    "Ce qu'il faut connaître d'un site pour écrire, par sections : categories, glossaire, shortcodes, icones ([spec] : table du thème, sprite ; icones=[…] vérifie des noms), redaction (types et champs, noms des blocs, compositions, fichiers acceptés), identite (voix du site : identité, registre, charte de rédaction commune et exemples, avec identite_version à reporter dans le manifeste ; toujours jointe à redaction).\nÉtiquettes seulement sur demande (sections=[\"etiquettes\"] ou etiquettes_recherche=\"nom\") ; blocs=[\"core/image\", …] donne les attributs de ces blocs.",
    { site_id: z.number().int(), sections: liste(z.array(z.enum(['categories', 'etiquettes', 'glossaire', 'shortcodes', 'icones', 'redaction', 'identite']))).optional(),
      etiquettes_recherche: z.string().optional(), blocs: liste(z.array(z.string()).max(50)).optional(), icones: liste(z.array(z.string()).max(50)).optional() },
    async ({ site_id, sections, etiquettes_recherche, blocs, icones }) => compactJson(await getSiteResources(pool, site_id, { sections, etiquettes_recherche, blocs: blocs ?? [], icones: icones ?? [] }))
  );


  server.tool(
    'demander_depot',
    "ÉCRITURE préparatoire : réserve un dossier de dépôt sur le serveur et renvoie un lien d'envoi à usage unique (30 min) avec la commande pour y envoyer,\nen zip, le dossier qui contient manifeste-wp.json (contenu en blocs + fichiers). Rappelle identite_version, la version en cours de la charte du site, à reporter dans le manifeste. Ensuite : prepare_draft(depot).",
    { site_id: z.number().int() },
    async ({ site_id }) => {
      const d = await demanderDepot(site_id);
      const v = await versionCharte(pool, site_id);
      return compactJson({ ...d, identite_version: v, charte: v ? `charte de rédaction du site en v${v} : \"identite_version\": ${v} dans manifeste-wp.json (get_charte pour la relire)` : 'aucune charte de rédaction pour ce site' });
    }
  );

  // ---- campagnes de prospection par email (onglet Campagnes du CRM) ----
  // Lire et préparer : tout. Valider une ligne, programmer l'envoi, relancer une campagne en pause, supprimer :
  // Marc, dans l'interface. Les gros travaux tournent sur le serveur du CRM (clé API du CRM), pas dans Claude.ai.
  const RESERVE_MARC = "Valider une ligne, programmer ou relancer l'envoi, supprimer une campagne : réservé à Marc, dans l'interface du CRM (aucun envoi sans sa validation).";
  server.tool(
    'lister_campagnes',
    `Lecture seule. Campagnes de prospection par email du CRM : id, nom, statut (brouillon, en_cours, pause, terminee, arretee), mode, cadence, nombre de lignes par statut. ${RESERVE_MARC}`,
    {},
    async () => compactJson(await campagnes('lister'))
  );
  server.tool(
    'lire_campagne',
    "Lecture seule. Une campagne en entier : réglages (mode, expéditeur, cadence, modèle, signature, relance, test A/B), lignes par statut, statistiques (réponses, rendez-vous, contrats, clics), entonnoir, résultats du test A/B, puis les lignes (prospect, adresse, statut et raison, mode, objet, début du texte ; textes=true pour les textes entiers). Filtre statut (pret, a_verifier, valide, exclu, programme, envoye, repondu, rebond, oppose, echec, arrete), pagination limite / apres.",
    { id: z.number().int(), statut: liste(z.array(z.string())).optional(), textes: z.boolean().optional(), limite: z.number().int().optional(), apres: z.number().int().optional() },
    async (a) => compactJson(await campagnes('lire', a))
  );
  server.tool(
    'lire_ligne_campagne',
    "Lecture seule. Une ligne de campagne : prospect, adresse, statut et raison, mode, objet et texte complets, preuve relevée sur le site (signal, valeur, adresse, date), identité utilisée pour la salutation.",
    { id: z.number().int(), ligne: z.number().int() },
    async (a) => compactJson(await campagnes('ligne', a))
  );
  server.tool(
    'chercher_prospects',
    "Lecture seule. Portefeuille de prospects : recherche (nom, entreprise, email, site), filtres relation (nouveau, a_contacter, contacte, en_discussion, devis_envoye, gagne, perdu, pas_business), ville ou département, plateforme, score_min ; pagination limite / apres. Signale désinscrit, refus de prospection et campagne en cours. Fiche complète : lire_prospect.",
    { recherche: z.string().optional(), relation: z.string().optional(), ville: z.string().optional(), plateforme: z.string().optional(), score_min: z.number().int().optional(), limite: z.number().int().optional(), apres: z.number().int().optional() },
    async (a) => compactJson(await campagnes('prospects', a))
  );
  server.tool(
    'lister_crawls_prospection',
    "Lecture seule. Crawls de prospection (sites détectés) : sans job_id, la liste ; avec job_id, ses résultats (domaine, plateforme, type, email, ville, score, déjà prospect), à ajouter par result_ids.",
    { job_id: z.number().int().optional(), limite: z.number().int().optional(), apres: z.number().int().optional() },
    async (a) => compactJson(await campagnes('crawls', a))
  );
  server.tool(
    'creer_campagne',
    `ÉCRITURE (CRM seulement, rien envoyé) : crée une campagne en brouillon. mode : preuve (constat relevé sur le site), maintenance, modele (template_id du menu), claude. Cadence : par_jour, heure_debut, heure_fin, espacement_min, jours_ouvres ; relance_jours, relance_canal ; signature_id. ${RESERVE_MARC}`,
    { nom: z.string(), mode: z.enum(['preuve', 'maintenance', 'modele', 'claude']).optional(), template_id: z.number().int().optional(), signature_id: z.number().int().optional(), par_jour: z.number().int().optional(), heure_debut: z.number().int().optional(), heure_fin: z.number().int().optional(), espacement_min: z.number().int().optional(), jours_ouvres: z.boolean().optional(), relance_jours: z.number().int().optional(), relance_canal: z.string().optional() },
    async (a) => compactJson(await campagnes('creer', a))
  );
  server.tool(
    'modifier_campagne',
    `ÉCRITURE (CRM seulement, rien envoyé) : réglages d'une campagne, comme dans l'interface (nom, mode, modèle, signature, cadence, relance). ${RESERVE_MARC}`,
    { id: z.number().int(), nom: z.string().optional(), mode: z.enum(['preuve', 'maintenance', 'modele', 'claude']).optional(), template_id: z.number().int().optional(), signature_id: z.number().int().optional(), par_jour: z.number().int().optional(), heure_debut: z.number().int().optional(), heure_fin: z.number().int().optional(), espacement_min: z.number().int().optional(), jours_ouvres: z.boolean().optional(), relance_jours: z.number().int().optional(), relance_canal: z.string().optional() },
    async (a) => compactJson(await campagnes('modifier', a))
  );
  server.tool(
    'ajouter_a_campagne',
    "ÉCRITURE (CRM seulement, rien envoyé) : ajoute des prospects (lead_ids) ou des sites d'un crawl (job_id + result_ids). Mêmes contrôles que l'interface : désinscrits, refus de prospection, déjà sollicités récemment, sans adresse : lignes exclues avec leur raison ; emails rédigés sur le serveur, puis réanalyse des sites lancée en arrière-plan.",
    { id: z.number().int(), lead_ids: liste(z.array(z.number().int())).optional(), job_id: z.number().int().optional(), result_ids: liste(z.array(z.number().int())).optional() },
    async (a) => compactJson(await campagnes('ajouter', a, 10 * 60 * 1000))
  );
  server.tool(
    'modifier_ligne_campagne',
    `ÉCRITURE (CRM seulement, rien envoyé) : une ligne. objet / texte (formulations interdites refusées), regenerer (preuve, maintenance, modele, claude : réécrit sur le serveur, ~0,003 € par ligne en mode claude), statut (pret, a_verifier, exclu, et après envoi repondu, rebond, oppose : une opposition bloque l'adresse et pose un refus de prospection) avec raison. Un texte changé sur une ligne validée la repasse « prêt ». statut=valide refusé : ${RESERVE_MARC}`,
    { id: z.number().int(), ligne: z.number().int(), objet: z.string().optional(), texte: z.string().optional(), regenerer: z.enum(['preuve', 'maintenance', 'modele', 'claude']).optional(), statut: z.enum(['pret', 'a_verifier', 'exclu', 'repondu', 'rebond', 'oppose']).optional(), raison: z.string().optional(), entreprise: z.boolean().optional() },
    async (a) => compactJson(await campagnes('modifier-ligne', a, 5 * 60 * 1000))
  );
  server.tool(
    'regenerer_lignes_campagne',
    "ÉCRITURE (CRM seulement, rien envoyé) : réécrit d'un coup les lignes d'une campagne dans un mode (preuve, maintenance, modele, claude), SUR LE SERVEUR du CRM avec sa clé API : seul un résumé revient (lignes réécrites, échecs). Par défaut les lignes prêtes et à vérifier ; statuts=[\"valide\"] ou ligne_ids pour cibler (200 au plus). Une ligne validée réécrite repasse « prêt ».",
    { id: z.number().int(), mode: z.enum(['preuve', 'maintenance', 'modele', 'claude']), ligne_ids: liste(z.array(z.number().int())).optional(), statuts: liste(z.array(z.enum(['pret', 'a_verifier', 'valide']))).optional() },
    async (a) => compactJson(await campagnes('regenerer', a, 30 * 60 * 1000))
  );
  server.tool(
    'reanalyser_campagne',
    "ÉCRITURE (CRM seulement, rien envoyé) : réanalyse sur le serveur (mesures du jour, SIRENE, score, email régénéré, ligne reclassée). Avec ligne : cette ligne, résultat renvoyé ; sans : toute la campagne en arrière-plan (lire_campagne ensuite).",
    { id: z.number().int(), ligne: z.number().int().optional() },
    async (a) => compactJson(await campagnes('reanalyser', a, 5 * 60 * 1000))
  );
  server.tool(
    'reprendre_lignes_campagne',
    "ÉCRITURE (CRM seulement, rien envoyé) : reprend des lignes exclues sans adresse, en échec ou arrêtées, sans nouveau crawl. Avec ligne (et adresse si on l'a trouvée) : cette ligne ; sans : en lot, quoi = sans_email ou echecs.",
    { id: z.number().int(), ligne: z.number().int().optional(), adresse: z.string().optional(), quoi: z.enum(['sans_email', 'echecs']).optional() },
    async (a) => compactJson(await campagnes('reprendre', a))
  );
  server.tool(
    'regler_test_ab',
    "ÉCRITURE (CRM seulement) : test A/B de la question finale d'une campagne. Sans ab : les formulations proposées, et les prix de la version « p_forfait » (correction du défaut constaté à prix fixe HT, puis trois mois de suivi sans frais ; défauts sans prix fixe hors test). ab = { preuve: cle, maintenance: cle } pour lancer, null pour arrêter ; réglable tant que rien n'est parti ni programmé.",
    { id: z.number().int(), ab: z.union([z.record(z.string()), z.null()]).optional() },
    async (a) => compactJson(await campagnes('test-ab', a))
  );
  server.tool(
    'piloter_campagne',
    `ÉCRITURE : pause (les envois en attente restent en attente) ou arreter (annule définitivement les envois programmés : confirmer=true obligatoire). ${RESERVE_MARC}`,
    { id: z.number().int(), action: z.enum(['pause', 'arreter']), confirmer: z.boolean().optional() },
    async (a) => compactJson(await campagnes('piloter', a))
  );
  server.tool(
    'boite_campagnes',
    "Boîte de réception des campagnes : action=lister (réponses, rebonds, refus à confirmer), relever (lit la boîte maintenant), confirmer un refus à confirmer (message, decision : tout = refus de toute sollicitation, email = ne plus écrire). Écarter un refus (pas_refus) reste à Marc, dans l'interface.",
    { action: z.enum(['lister', 'relever', 'confirmer']), message: z.number().int().optional(), decision: z.enum(['tout', 'email']).optional() },
    async (a) => compactJson(await campagnes('boite', a, 5 * 60 * 1000))
  );

  server.tool(
    'lister_prestataires_signal',
    "Lecture seule. Signal « prestataire en difficulté ou disparu » : agences et freelances crédités en pied de page des sites crawlés, vérifiés chaque semaine (procédure collective ou radiation au BODACC, entreprise cessée dans SIRENE, site du prestataire à l'abandon = simple indice). Sans domaine : la liste triée par gravité (3 procédure, 2 fermé, 1 indice), avec la preuve datée et le nombre de sites clients. Avec domaine : le détail, les preuves et les sites clients (fiche, email, désinscrit). identite : statut confirme (SIREN lu sur le site du prestataire), a_verifier (site trouvé par le nom, SIREN absent ; confiance 0-70 d'après ville ou code postal, TLD, langue : sert à trier, ne confirme jamais) ou rejete (autre SIREN lu : homonyme) ; a_verifier et rejete sont hors liste par défaut (gravite_min=0 ou statut pour les voir) et n'ont jamais de portefeuille. Chaque site client indique trouve_par (page_references : cité dans une vraie page de références de l'agence ; credit_en_retour : le site client crédite l'agence, preuve = phrase lue) ; grands domaines et propres sites de l'agence exclus. citable_dans_un_email : seulement si l'identité est confirmée et le fait daté (niveau 2 ou 3).",
    { domaine: z.string().optional(), gravite_min: z.number().int().optional(), statut: z.enum(['procedure', 'ferme', 'abandon', 'actif', 'a_verifier', 'homonyme']).optional() },
    async (a) => compactJson(await campagnes('prestataires', a))
  );
  server.tool(
    'lister_agences_bodacc',
    "Lecture seule. Agences et prestataires web repérés DIRECTEMENT au BODACC chaque matin (procédure collective, radiation ; codes NAF du web), même s'ils n'apparaissent sur aucun site crawlé : nom, ville, activité, dirigeant, événement et date, tribunal, liquidateur ou mandataire quand l'annonce le donne (piste de rachat de clientèle), site retrouvé (et comment), identite du site (statut confirme = SIREN de l'annonce lu sur le site, fait citable ; confirme_registre = adresse du siège et dirigeant du registre lus sur le site ; confirme_manuel = décision manuelle ; a_verifier = trouvé par le nom, rien de sûr, confiance 0-70 ; rejete = autre SIREN lu, ou rejet automatique ou manuel, avec motif) et nombre de sites clients retenus (page de références ou crédit en retour ; jamais pour un site non confirmé). statut : sans_site, a_verifier, homonyme, site_trouve, clients_trouves. Un site a_verifier se tranche avec trancher_site_agence.",
    { statut: z.enum(['sans_site', 'a_verifier', 'homonyme', 'site_trouve', 'clients_trouves']).optional(), limite: z.number().int().optional() },
    async (a) => compactJson(await campagnes('agences-bodacc', a))
  );
  server.tool(
    'trancher_site_agence',
    "ÉCRITURE (CRM seulement, rien envoyé ; simulation=true par défaut = aperçu). Décision sur le site d'une agence repérée au BODACC et trouvée par son nom (identite.statut a_verifier, ou rejete automatiquement) : avant de trancher, ouvrir le site et chercher le SIREN, l'adresse du siège, le nom du dirigeant, l'activité. decision=confirme : c'est bien son site → son portefeuille est lu (clients cités dans ses références ou qui le créditent) ; le fait BODACC n'est jamais cité dans un email (pas de SIREN lu). decision=rejete : homonyme → clients détachés, hors liste. motif obligatoire pour écrire (ce qui a été vu). Refusé si le SIREN est déjà lu sur le site. La décision est gardée et jamais recontrôlée automatiquement.",
    { siren: z.string().optional(), domaine: z.string().optional(), decision: z.enum(['confirme', 'rejete']), motif: z.string().optional(), simulation: z.boolean().optional() },
    async (a) => compactJson(await campagnes('trancher-site-agence', a, 10 * 60 * 1000))
  );
  server.tool(
    'prospects_depuis_prestataire',
    "ÉCRITURE (CRM seulement, rien envoyé) : les sites clients d'un prestataire signalé deviennent des prospects (fiches créées si besoin, avec la preuve dans les notes) ; renvoie les lead_ids. Avec id (campagne) : ils sont aussi ajoutés à cette campagne, avec les contrôles habituels ; l'email par la preuve y prend l'angle « prestataire » quand le fait est citable. La validation et l'envoi restent à Marc.",
    { domaine: z.string(), id: z.number().int().optional() },
    async (a) => compactJson(await campagnes(a.id ? 'prestataire-campagne' : 'prestataire-prospects', a, 10 * 60 * 1000))
  );
  // ---- veille Reddit (lecture seule sur Reddit : aucun outil ne peut y poster, commenter ni envoyer) ----
  server.tool(
    'lister_annonces_reddit',
    "Lecture seule. Annonces Reddit repérées toutes les 10 minutes par la veille du CRM (3D pour l'activité d'artiste, PixFeed pour le web), triées sans IA. Par défaut : statut nouveau, 48 dernières heures, 30 au plus. statut (nouveau, vu, repondu, ecarte, ecarte_auto, ou tous), etiquette (3D, PixFeed), depuis_heures, mot_cle, inclure_ecartees (ajoute les écartées automatiquement, avec leur raison). Toutes les colonnes, texte complet compris : budget (texte, montant minimum, devise), commentaires, auteur, lien. Marc répond lui-même sur Reddit.",
    { statut: z.enum(['nouveau', 'vu', 'repondu', 'ecarte', 'ecarte_auto', 'tous']).optional(), etiquette: z.enum(['3D', 'PixFeed']).optional(), depuis_heures: z.number().int().optional(), mot_cle: z.string().optional(), inclure_ecartees: z.boolean().optional(), limite: z.number().int().optional() },
    async (a) => compactJson(await campagnes('reddit-annonces', a))
  );
  server.tool(
    'marquer_annonce_reddit',
    "ÉCRITURE (CRM seulement, rien n'est écrit sur Reddit) : statut d'une annonce Reddit : vu, repondu (Marc a répondu sur Reddit) ou ecarte ; note optionnelle (angle de réponse, prix envisagé…).",
    { id: z.number().int(), statut: z.enum(['vu', 'repondu', 'ecarte']), note: z.string().optional() },
    async (a) => compactJson(await campagnes('reddit-marquer', a))
  );
  server.tool(
    'regles_veille_reddit',
    "Lecture seule. Réglages de la veille Reddit : sources (forums et recherches, étiquette, état, dernière erreur), termes de type gardés et rejetés, exclusions, mots-clés par étiquette, dernier passage et état de panne. Pour proposer des ajustements ; les modifier reste dans le CRM.",
    {},
    async () => compactJson(await campagnes('reddit-regles', {}))
  );

  // ---- portefeuille : crawl, prospects, clients, signaux (aucun appel à l'API Claude : tout tourne sur le serveur) ----
  server.tool(
    'lancer_crawl',
    "ÉCRITURE (CRM seulement) : lance un crawl de prospection, comme le bouton du CRM (un seul à la fois ; crawl Common Crawl le plus récent ; domaines déjà connus exclus). techno : ecommerce, woocommerce, prestashop, spip, drupal, cms. nb_sites : 1 à 5000. Suivi avec etat_crawl ; plusieurs minutes à quelques heures selon le nombre de sites.",
    { techno: z.enum(['ecommerce', 'woocommerce', 'prestashop', 'spip', 'drupal', 'cms']), nb_sites: z.number().int().min(1).max(5000) },
    async (a) => compactJson(await campagnes('crawl-lancer', a))
  );
  server.tool(
    'etat_crawl',
    "Lecture seule. Avancement d'un crawl (sans job_id : le dernier) : statut, phase (recherche dans Common Crawl, puis détection site par site), avancement, message d'erreur, nombre de résultats et de prospects déjà créés. Résultats : lister_crawls_prospection avec job_id.",
    { job_id: z.number().int().optional() },
    async (a) => compactJson(await campagnes('crawl-etat', a))
  );
  server.tool(
    'lire_resultat_crawl',
    "Lecture seule. Un site crawlé en détail : adresse, plateforme et version, type de site, contact, identité (raison sociale, SIREN et source), prestataire crédité, score, date d'analyse, PREUVES (défauts constatés, citables) et INDICES (non citables), fiche prospect déjà créée ou non.",
    { id: z.number().int() },
    async (a) => compactJson(await campagnes('crawl-resultat', a))
  );
  server.tool(
    'convertir_en_prospect',
    "ÉCRITURE (CRM seulement, rien envoyé) : comme « Convertir en lead » : des résultats de crawl deviennent des fiches prospects, avec les mêmes contrôles (agence concurrente, domaine parqué, antirobot, email déjà présent : ignorés, avec la raison). pas_business=true : fiches créées mais classées « pas de business » (note conseillée). Renvoie les lead_ids.",
    { result_ids: liste(z.array(z.number().int())), pas_business: z.boolean().optional(), note: z.string().optional() },
    async (a) => compactJson(await campagnes('crawl-convertir', a))
  );
  server.tool(
    'reanalyser_site',
    "ÉCRITURE (CRM seulement) : « Réanalyser le site » : le crawler repasse sur le site maintenant (HTTPS, certificat, plateforme, défauts, mentions…), refait l'identité SIREN et le score. lead_id pour une fiche prospect (score et angles de la fiche mis à jour), ou result_id pour un résultat de crawl pas encore converti. Une à deux minutes.",
    { lead_id: z.number().int().optional(), result_id: z.number().int().optional() },
    async (a) => compactJson(await campagnes('reanalyser-site', a, 5 * 60 * 1000))
  );
  server.tool(
    'lire_prospect',
    "Lecture seule. Fiche prospect complète : coordonnées, relation, score, notes, analyse du site (preuves, indices, identité, prestataire), contacts, 20 derniers échanges, affaires, campagnes, refus de prospection.",
    { id: z.number().int() },
    async (a) => compactJson(await campagnes('prospect-lire', a))
  );
  server.tool(
    'lister_clients',
    "Lecture seule. Portefeuille clients : recherche (nom, email, téléphone), filtre relation, pagination limite / apres ; contrats de maintenance actifs, reste à payer, dernier échange. Fiche complète : lire_client.",
    { recherche: z.string().optional(), relation: z.string().optional(), limite: z.number().int().optional(), apres: z.number().int().optional() },
    async (a) => compactJson(await campagnes('clients-lister', a))
  );
  server.tool(
    'lister_abonnements',
    "Lecture seule. Abonnements (onglet Finances) et contrats de maintenance, tous ou d'un client (client_id) : montant, périodicité, premier prélèvement, formule, jour de prélèvement, statut, état du prélèvement Stripe (billing_status) ; « verrou » quand un prélèvement Stripe est en cours.",
    { client_id: z.number().int().optional() },
    async (a) => compactJson(await campagnes('abonnements-lister', a))
  );
  server.tool(
    'gerer_abonnement',
    "ÉCRITURE (CRM seulement ; simulation=true par défaut = aperçu avant → après, rien écrit ; simulation=false pour enregistrer). Abonnement de l'onglet Finances : action=creer (client_id, label, amount_eur requis ; interval month|year, interval_count, first_billing_date AAAA-MM-JJ, conditions cond_intro / cond_included / cond_excluded / cond_modalites), action=modifier (id + champs à changer), action=supprimer (id). Aucune action Stripe : jamais de lien de paiement, de prélèvement ni d'email (ça reste dans Finances). Prélèvement Stripe en cours : montant, périodicité et premier prélèvement verrouillés, suppression refusée (résilier d'abord dans Finances). client_id : lister_clients.",
    { action: z.enum(['creer', 'modifier', 'supprimer']), id: z.number().int().optional(), client_id: z.number().int().optional(), label: z.string().optional(), amount_eur: z.number().optional(), interval: z.enum(['month', 'year']).optional(), interval_count: z.number().int().optional(), first_billing_date: z.string().optional(), cond_intro: z.string().optional(), cond_included: z.string().optional(), cond_excluded: z.string().optional(), cond_modalites: z.string().optional(), simulation: z.boolean().optional() },
    async (a) => compactJson(await campagnes('abonnement-gerer', a))
  );
  server.tool(
    'gerer_contrat_maintenance',
    "ÉCRITURE (CRM seulement ; simulation=true par défaut = aperçu avant → après, rien écrit ; simulation=false pour enregistrer). Contrat de maintenance (onglet Maintenance) : action=creer (site_name requis ; client_id, site_url, contract_start_date AAAA-MM-JJ, plan Essentiel|Professionnel|Sur mesure, monthly_amount, billing_day 1-28, report_frequency mensuel|trimestriel|aucun, status active|paused|cancelled, hosting_provider, admin_url, wordpress_version, php_version, notes) ou action=modifier (id + champs à changer). Pas de suppression ici. Aucune action Stripe (le mandat SEPA s'envoie depuis l'onglet Maintenance). Prélèvement Stripe en cours : montant et jour de prélèvement verrouillés, annulation refusée (résilier d'abord).",
    { action: z.enum(['creer', 'modifier']), id: z.number().int().optional(), client_id: z.number().int().optional(), site_name: z.string().optional(), site_url: z.string().optional(), contract_start_date: z.string().optional(), plan: z.enum(['Essentiel', 'Professionnel', 'Sur mesure']).optional(), monthly_amount: z.number().optional(), billing_day: z.number().int().optional(), report_frequency: z.enum(['mensuel', 'trimestriel', 'aucun']).optional(), status: z.enum(['active', 'paused', 'cancelled']).optional(), hosting_provider: z.string().optional(), admin_url: z.string().optional(), wordpress_version: z.string().optional(), php_version: z.string().optional(), notes: z.string().optional(), simulation: z.boolean().optional() },
    async (a) => compactJson(await campagnes('contrat-maintenance-gerer', a))
  );
  server.tool(
    'lire_client',
    "Lecture seule. Fiche client complète : coordonnées, relation, notes, 20 derniers échanges, contrats de maintenance, abonnements, factures (statut, reste à payer, échéance), devis, projets, affaires.",
    { id: z.number().int() },
    async (a) => compactJson(await campagnes('client-lire', a))
  );
  server.tool(
    'noter_echange',
    "ÉCRITURE (journal du CRM seulement : AUCUN message n'est envoyé) : note un échange sur une fiche prospect (contact_type=lead) ou client (contact_type=client), comme le bouton « Noter un échange » : type (appel, email, sms, rdv, note), notes, joint (joint, pas_reponse, message), relation_status (nouveau, a_contacter, contacte, en_discussion, devis_envoye, gagne, perdu, pas_business), relance_le (AAAA-MM-JJ) et relance_canal (appel, email, sms, linkedin, autre). Une relance est refusée si le prospect a un refus de prospection sur ce canal.",
    { contact_type: z.enum(['lead', 'client']), contact_id: z.number().int(), type: z.enum(['appel', 'email', 'sms', 'rdv', 'note']).optional(), notes: z.string().optional(), joint: z.enum(['joint', 'pas_reponse', 'message']).optional(), resultat: z.string().optional(), relation_status: z.enum(['nouveau', 'a_contacter', 'contacte', 'en_discussion', 'devis_envoye', 'gagne', 'perdu', 'pas_business']).optional(), relance_le: z.string().optional(), relance_canal: z.enum(['appel', 'email', 'sms', 'linkedin', 'autre']).optional() },
    async (a) => compactJson(await campagnes('interagir', { ...a, reached: a.joint }))
  );
  server.tool(
    'lister_signaux_domaines',
    "Lecture seule. Signaux > Nouveaux domaines (AFNIC) : domaines récemment enregistrés, qualifiés (métier, entreprise, SIREN, dirigeant, ville, site en ligne ou non, plateforme, contact, score d'intention). statut : nouveau, a_surveiller, qualifie, promu, rejete ; compteurs par statut.",
    { statut: z.enum(['nouveau', 'a_surveiller', 'qualifie', 'promu', 'rejete']).optional(), limite: z.number().int().optional() },
    async (a) => compactJson(await campagnes('signaux-domaines', a))
  );
  server.tool(
    'promouvoir_signaux',
    "ÉCRITURE (CRM seulement, rien envoyé) : comme « Promouvoir en prospect » dans Signaux > Nouveaux domaines : les signaux choisis deviennent des fiches prospects. pas_business=true : fiches classées « pas de business » (note conseillée).",
    { ids: liste(z.array(z.number().int())), pas_business: z.boolean().optional(), note: z.string().optional() },
    async (a) => compactJson(await campagnes('signaux-promouvoir', a))
  );
  server.tool(
    'lister_marches_publics',
    "Lecture seule. Veille des marchés publics web du BOAMP, relevée deux fois par jour : création et refonte de sites, e-commerce, maintenance et hébergement, référencement et marketing numérique, applications web, accessibilité, design web. Par défaut : les marchés pertinents encore ouverts, par date limite. theme pour un seul thème (maintenance pour les voir à part), statut pour le suivi, cible=hors_cible (montant au-delà du maximum réglé) ou tous, departement. idweb : une annonce en détail (descripteurs, CPV, raisons du classement, lien BOAMP). Répondre à un marché reste une décision de Marc : rien n'est déposé.",
    { theme: z.enum(['site', 'ecommerce', 'maintenance', 'referencement', 'appli', 'accessibilite', 'design']).optional(), statut: z.enum(['nouveau', 'a_etudier', 'je_reponds', 'repondu', 'gagne', 'perdu', 'ecarte']).optional(), cible: z.enum(['pertinent', 'hors_cible', 'tous']).optional(), ouverts: z.boolean().optional(), departement: z.string().optional(), idweb: z.string().optional() },
    async (a) => compactJson(await campagnes('marches', a))
  );
  server.tool(
    'suivre_marche_public',
    "ÉCRITURE (CRM seulement, rien n'est déposé ni envoyé) : statut de suivi d'un marché public (a_etudier, je_reponds, repondu, gagne, perdu, ecarte) et/ou note (pièces à préparer, questions à poser à l'acheteur, prix envisagé…). Le dépôt d'une offre reste à Marc, sur la plateforme de l'acheteur.",
    { idweb: z.string(), statut: z.enum(['nouveau', 'a_etudier', 'je_reponds', 'repondu', 'gagne', 'perdu', 'ecarte']).optional(), note: z.string().optional() },
    async (a) => compactJson(await campagnes('marche-suivre', a))
  );
  server.tool(
    'verifier_prestataire',
    "Revérifie maintenant un prestataire du signal (BODACC, SIRENE, son site) et renvoie son nouveau statut (statut_avant pour comparer), ses preuves datées, citable_dans_un_email et le nombre de sites clients. Une panne du site ne compte qu'après deux vérifications de suite en échec. Ne crée ni fiche ni prospect, n'envoie rien.",
    { domaine: z.string() },
    async (a) => compactJson(await campagnes('prestataire-verifier', a, 3 * 60 * 1000))
  );
  server.tool(
    'fiche_prestataire',
    "ÉCRITURE (CRM seulement, rien envoyé) : crée la fiche du prestataire lui-même (piste : reprise de son portefeuille ; approche en message privé, jamais en public), avec ses preuves, son contact et ses sites clients dans les notes. Renvoie lead_id ; deja=true si elle existait.",
    { domaine: z.string() },
    async (a) => compactJson(await campagnes('prestataire-fiche', a))
  );
  server.tool(
    'ignorer_prestataire',
    "ÉCRITURE (CRM seulement) : écarte un prestataire de la liste du signal (faux prestataire, déjà traité, hors cible…), raison obligatoire, gardée dans le CRM ; il n'est plus vérifié chaque semaine. retablir=true le remet dans la liste. Réversible, rien n'est supprimé.",
    { domaine: z.string(), raison: z.string().optional(), retablir: z.boolean().optional() },
    async (a) => compactJson(await campagnes('prestataire-ignorer', a))
  );

  // ---- charte de rédaction et identité du site (base du CRM : seule version qui fait foi) ----
  server.tool(
    'get_charte',
    "Lecture seule. La charte de rédaction et l'identité d'un site, telles qu'en base du CRM : identite_version (version en cours, exigée par prepare_draft dans le manifeste), registre (tutoiement / vouvoiement), texte d'identité, charte commune aux deux sites par sections (5, 7, 9, 11, 12… : chaque règle a un repère « cle » pour modifier_charte), exemples, et réglages des contrôles automatiques (liste noire, intertitres imagés, connecteurs, comparaisons, symétries, ligne datée, seuils, effets propres au site, noms de l'autre site).\nversion=n pour relire une ancienne version ; historique=true ajoute la liste des versions (date, auteur, motif, changements avec l'ancien texte).",
    { site_id: z.number().int(), version: z.number().int().optional(), historique: z.boolean().optional() },
    async ({ site_id, version, historique }) => compactJson(await getCharte(pool, site_id, { version: version ?? null, historique: historique ?? false }))
  );
  server.tool(
    'modifier_charte',
    "ÉCRITURE (CRM seulement) : modifie la charte de rédaction ou l'identité d'un site quand Marc donne une consigne. Aucune validation dans l'interface : la nouvelle version vaut dès le dépôt suivant. simulation=true par défaut (aperçu avant → après, rien écrit) ; simulation=false pour enregistrer.\nChaque écriture crée une version (date, auteur, motif, ancien texte gardé) ; la charte commune (règles, exemples, listes, seuils) est partagée : la modifier fait monter la version des DEUX sites. revenir_a_version=n annule : nouvelle version qui reprend la version n (au lieu d'operations).\noperations (dans l'ordre, toutes ou aucune) :\n- { objet: \"regle\", action: ajouter | modifier | retirer, cle: \"12.21\", texte, section_titre? } (repères : get_charte)\n- { objet: \"exemple\", action: ajouter | modifier | retirer, id?: \"e1\", site_id?, texte }\n- { objet: \"identite\", action: modifier, texte } ; { objet: \"registre\", action: modifier, valeur: tutoiement | vouvoiement }\n- { objet: \"liste\", liste: liste_noire | intertitres_images | connecteurs | comparaisons_fin | symetries | mots_vides | ia_motifs | autre_site | mots_signales, action: ajouter | modifier | retirer, valeur, nouvelle_valeur?, texte_simple?: true (expression telle quelle, sans expression régulière) }\n- { objet: \"seuil\", cle, action: modifier, valeur: nombre } ; { objet: \"effet\", cle, action: modifier, valeur: bloquant | avertissement | inactif } ; { objet: \"motif\", cle: \"date_isolee\", action: modifier, valeur }\nmotif : la consigne en une phrase (gardé dans l'historique).",
    { site_id: z.number().int(),
      operations: z.array(z.object({
        objet: z.enum(['regle', 'exemple', 'identite', 'registre', 'liste', 'seuil', 'effet', 'motif']),
        action: z.enum(['ajouter', 'modifier', 'retirer']),
        cle: z.string().optional(), id: z.string().optional(), site_id: z.number().int().optional(),
        liste: z.enum(['liste_noire', 'intertitres_images', 'connecteurs', 'comparaisons_fin', 'symetries', 'mots_vides', 'ia_motifs', 'autre_site', 'mots_signales']).optional(),
        texte: z.string().optional(), valeur: z.union([z.string(), z.number()]).optional(), nouvelle_valeur: z.string().optional(),
        texte_simple: z.boolean().optional(), section: z.string().optional(), section_titre: z.string().optional(),
      })).max(100).optional(),
      revenir_a_version: z.number().int().optional(), motif: z.string().optional(), simulation: z.boolean().optional() },
    async (a) => compactJson(await modifierCharte({ ...a, simulation: a.simulation ?? true }))
  );

  server.tool(
    'prepare_draft',
    "Prépare un brouillon WordPress complet depuis un dépôt (jamais publié). Réécrire un brouillon non publié en mode nouveau : même slug (brouillon créé par le CRM), ou \"brouillon_id\": <id> dans le manifeste (tout brouillon, jamais un contenu publié). CHARTE OBLIGATOIRE : \"identite_version\" (manifeste-wp.json ou paramètre) doit être la version en cours de la charte du site (get_charte) ; sinon le dépôt est refusé, simulation comprise, et la réponse contient la charte complète (champ charte).\nCONTRÔLES DE STYLE (charte en base, sans IA : liste noire, paragraphes d'une phrase, rythme, ligne datée, intertitres imagés, marqueurs et sources récités, phrases-annonces, blancs avant la ponctuation, section 12, interdits de la section 11.5) : rapport « style » ; en simulation, affichés (« bloquera à l'écriture ») ; en écriture, bloquants ; repassés après les corrections de la relecture. Mise à jour par remplacements : seules les parties écrites bloquent, l'ancien texte est listé. Après écriture : blancs avant la ponctuation dans l'aperçu rendu.\nLa relecture reçoit la charte et l'identité du site (en base) et rend « style » (tics cités, avant → après, jamais appliqués) et « voix » (par partie, phrases citées, jamais réécrites ; À REPRENDRE ne bloque pas). Chaque rapport commence par « entete » : Identité <site> v<n> · Contrôles style : OK | ÉCHEC (n) · Voix : OK | À REPRENDRE · Faits : COMPLET | INCOMPLET.\nD'abord une RELECTURE COMPLÈTE par un Claude indépendant : faits vérifiés sur le web (corrigés avec source, ou retirés s'ils sont introuvables), langue, cohérence ; style et structure seulement signalés ; rapport « relecture » (avant → après, sources).\nPuis les contrôles (blocs, shortcodes, taxonomies, alt, marqueurs {{media:…}}, Yoast 60/135, slug, fichiers), médias sans doublon, brouillon ou copie de travail en mise à jour.\nMise à jour sans renvoyer tout le contenu : mode mise_a_jour + \"base_sha256\" (empreinte lue par get_contenu_brut) + \"remplacements\": [{ \"avant\": \"…\", \"apres\": \"…\", \"occurrences\": 1 }] : appliqués dans l'ordre sur le content.raw actuel ; refus si la page a changé, si un « avant » n'apparaît pas exactement le nombre de fois annoncé, ou si un bloc ou un code court se retrouve déséquilibré ; la simulation montre un extrait avant / après de chaque remplacement.\nFilms, séries, animes : \"plateformes\": { \"Disney+\": \"https://…\" } dans le manifeste remplace ensemble les cases serie_plateforme et les adresses du bloc « Où regarder » ({} décoche tout ; noms = cases existantes, voir get_site_resources ; chaque adresse est vérifiée).\nsimulation=true par défaut (aucune écriture) ; la relecture n'est faite qu'une fois par contenu (la simulation et l'écriture partagent ses corrections) ; relecture=false pour s'en passer explicitement ; un second appel reprend le même brouillon.",
    { depot: z.number().int(), simulation: z.boolean().optional(), creer_etiquettes: z.boolean().optional(), relecture: z.boolean().optional(), identite_version: z.number().int().optional() },
    async ({ depot, simulation, creer_etiquettes, relecture, identite_version }) => compactJson(await prepareDraft(depot, simulation ?? true, creer_etiquettes ?? false, relecture ?? true, identite_version ?? null))
  );

  server.tool(
    'repointer_liens',
    "Remplace une adresse du site par une autre dans le contenu brut de TOUS les contenus publiés (tous types), sous toutes ses formes (absolue, relative, avec ou sans barre finale).\nancres = { adresse_de_page: nouveau_texte } change aussi le texte du lien sur ces pages. Rapport page par page (avant/après autour de chaque lien), métadonnées et réglages qui la contiennent (signalés, jamais modifiés), effet sur la date de modification affichée.\nsimulation=true par défaut (rien écrit) ; jamais de publication ni de suppression.",
    { site_id: z.number().int(), ancienne_url: z.string(), nouvelle_url: z.string(), ancres: z.record(z.string()).optional(), simulation: z.boolean().optional() },
    async ({ site_id, ancienne_url, nouvelle_url, ancres, simulation }) => compactJson(await repointerLiens(site_id, ancienne_url, nouvelle_url, ancres ?? {}, simulation ?? true))
  );

  // ---- netlinking (jurojin.net…) : mêmes routes que l'onglet SEO, toutes les règles côté CRM ----
  server.tool(
    'envoyer_mail_outreach',
    "ÉCRITURE (envoi d'un mail) : demande de lien à UNE cible, depuis l'expéditeur du site (jurojin.net : contact@jurojin.net, signature ajoutée par le CRM, aucun suivi de clic).\nCible : target_id, OU domaine seul (fiche reprise si le domaine est déjà dans une niche du site, sinon créée à l'envoi réel dans la niche niche_nom du site — nom sans casse ni accents, niche inconnue refusée sauf creer_si_absente=true —, à défaut « Hors campagne » ; rien créé en simulation ; une fiche existante n'est pas déplacée). Mêmes contrôles dans les deux cas, ils portent sur le domaine complet (sous-domaine compris, « www. » ignoré ; un autre sous-domaine du même domaine racine déjà contacté est signalé dans avertissements, sans bloquer) et sur l'adresse.\nUn destinataire, un objet et un corps écrits pour cette cible (pas de champ de fusion). Refus si le domaine a déjà reçu un mail (tous sites et campagnes, ancien envoi compris : date, objet, statut renvoyés),\nsauf relance (relance_de = id du mail précédent ; 2 relances au plus, 7 jours après le dernier mail, jamais après une réponse) ; refus si opposition, plafond du jour atteint ou délai depuis le dernier envoi\npas écoulé (prochain envoi possible renvoyé). simulation=true par défaut : contrôles et aperçu, rien envoyé. Après envoi : relance prévue à J+10, cible « contacte ».\nenvoyer_le (ISO 8601 avec fuseau, ex. 2026-11-24T09:30:00+01:00, dans le futur, 60 jours au plus) : PROGRAMMÉ au lieu d'envoyé ; mêmes contrôles maintenant et de nouveau à l'expédition (domaine contacté depuis, opposition… : annulé avec la raison) ; la cadence (délai entre deux envois, plafond du jour) s'applique à l'expédition : créneau pas libre, il part au passage suivant (toutes les 5 min). La réponse donne envoyer_le au lieu de envoye_le. Annulable avec annuler_envoi_programme tant qu'il n'est pas parti.",
    { site_id: z.number().int(), target_id: z.number().int().optional(), domaine: z.string().optional(), niche_nom: z.string().optional(), creer_si_absente: z.boolean().optional(), destinataire: z.string(), objet: z.string(), corps: z.string(), relance_de: z.number().int().optional(), envoyer_le: z.string().optional(), simulation: z.boolean().optional() },
    async (a) => compactJson(await envoyerMailOutreach({ ...a, simulation: a.simulation ?? true }))
  );
  server.tool(
    'annuler_envoi_programme',
    "ÉCRITURE (CRM seulement) : annule un mail de netlinking programmé (statut programme) qui n'est pas encore parti ; id = numéro du mail (lister_outreach statut=programme). Un mail déjà parti ou en cours d'envoi ne s'annule pas.",
    { id: z.number().int() },
    async (a) => compactJson(await annulerOutreach(a))
  );
  server.tool(
    'verifier_deja_contacte',
    'Lecture seule. Un domaine (complet, sous-domaine compris, « www. » ignoré : blog.exemple.fr ≠ exemple.fr) ou une adresse a-t-il déjà reçu un mail de netlinking ? Tous sites, toutes campagnes, ancien envoi Gmail compris : date, objet, statut, site. meme_racine : autres sous-domaines du même domaine racine déjà contactés (information, pas bloquant).',
    { domaine: z.string().optional(), adresse: z.string().optional() },
    async (a) => compactJson(await verifierDejaContacte(a))
  );
  server.tool(
    'lister_outreach',
    "Lecture seule. Mails de netlinking du CRM : filtres site, campagne (niche), statut (envoye, relance, repondu, abandonne, programme : envois programmés par ordre d'heure, annule : annulés avec la raison, echec), relances_dues=true (relance prévue passée, sans suite), target_id.",
    { site: z.number().int().optional(), campagne: z.number().int().optional(), statut: z.string().optional(), relances_dues: z.boolean().optional(), target_id: z.number().int().optional() },
    async (a) => compactJson(await listerOutreach(a))
  );
  server.tool(
    'marquer_reponse',
    "ÉCRITURE (CRM seulement). Réponse reçue d'une cible : nature positif, negatif, payant, refus, ou abandon (pas de réponse, on arrête). Le dernier mail du fil passe « repondu » (ou « abandonne »), les relances s'arrêtent ; refus ou négatif : cible « refus ».",
    { target_id: z.number().int(), nature: z.enum(['positif', 'negatif', 'payant', 'refus', 'abandon']), date: z.string().optional() },
    async (a) => compactJson(await marquerReponse(a))
  );
  server.tool(
    'lister_reponses',
    "Lecture seule (boîte et CRM). Messages reçus dans la boîte de réception du site (jurojin.net : contact@jurojin.net, site 2 ; pixfeed.net : site 15) depuis une date (depuis, ISO 8601 ; 7 jours par défaut), du plus récent au plus ancien, rapprochés des mails de netlinking envoyés : d'abord In-Reply-To et References comparés au message_id de l'envoi, à défaut l'adresse de l'expéditeur, puis le domaine de la cible. Seuls les messages rapprochés sont rendus. Pour chacun : message_uid (pour lire_message), type (reponse, reponse_automatique, rejet = avis de non-remise définitif, rejet_temporaire), indice (refus probable), mail_id (mail d'origine), target_id, domaine, campagne, expediteur, date, objet, extrait (500 caractères au plus, sans la citation), rapprochement (in-reply-to, references, rapport de non-remise, adresse, domaine), enregistre (ce que le CRM en a déjà fait). limit : 20 par défaut, 50 au plus ; 300 messages examinés au plus par appel : suite.curseur à repasser (mêmes site_id et depuis) pour les plus anciens. Le marquage (mail « repondu » sans nature, relances arrêtées ; rejet : cible injoignable, jamais « repondu ») est fait par le relevé automatique du CRM toutes les 15 min, pas par cet outil ; la nature se qualifie ensuite avec marquer_reponse. Rien n'est supprimé, déplacé, marqué lu ni envoyé.",
    { site_id: z.number().int(), depuis: z.string().optional(), limit: z.number().int().min(1).max(50).optional(), curseur: z.string().optional() },
    async (a) => compactJson(await listerReponses(a))
  );
  server.tool(
    'lire_message',
    "Lecture seule. Corps complet d'un message de la boîte de réception d'un site, en texte brut de préférence (HTML converti en texte sinon) : de, a, date, objet, message_id, in_reply_to, texte (60 000 caractères au plus), pièces jointes (nom, type, taille ; contenu non rendu). message_uid : tel que donné par lister_reponses. Le message n'est pas marqué lu ; rien n'est supprimé, déplacé ni envoyé.",
    { message_uid: z.string() },
    async (a) => compactJson(await lireMessage(a))
  );
  server.tool(
    'ajouter_cibles',
    "ÉCRITURE (CRM seulement) : ajoute des cibles de netlinking dans une niche du site (domaine, url, terrain, rel, porte, statut, note). Domaine gardé tel que saisi, sous-domaine compris ; doublon = même domaine complet (« www. » ignoré). dofollow : true seulement si rel vaut dofollow ou noopener (noreferrer), false si nofollow/ugc/sponsored, inconnu pour toute autre valeur (« a verifier » laisse dofollow vide). Niche : niche_id, OU niche_nom (niche du site de ce nom, casse et accents ignorés ; inconnue : refus avec la liste des niches du site, sauf creer_si_absente=true qui la crée rattachée au site). L'un des deux est obligatoire. porte : type (email, formulaire, compte, reseau, commentaire, aucune) suivi éventuellement d'une adresse ou d'un chemin (« formulaire /nous-contacter/ »). Crée les manquantes, ignore les domaines déjà présents dans les niches du site, signale ceux connus ailleurs. simulation=true par défaut.",
    { site_id: z.number().int(), niche_id: z.number().int().optional(), niche_nom: z.string().optional(), creer_si_absente: z.boolean().optional(), cibles: z.array(z.object({ domaine: z.string(), url: z.string().optional(), terrain: z.string().optional(), rel: z.string().optional(), porte: z.string().optional(), statut: z.string().optional(), note: z.string().optional() })).min(1).max(500), simulation: z.boolean().optional() },
    async (a) => {
      if (!a.niche_id && !a.niche_nom) return compactJson({ refus: true, code: 400, message: 'indiquer niche_id ou niche_nom' });
      return compactJson(await ajouterCibles({ site: a.site_id, niche_id: a.niche_id, niche_nom: a.niche_nom, creer_si_absente: a.creer_si_absente ?? false, cibles: a.cibles, simulation: a.simulation ?? true }));
    }
  );
  server.tool(
    'creer_niche',
    "ÉCRITURE (CRM seulement) : crée une niche (campagne) de netlinking RATTACHÉE au site site_id dès la création. nom unique sur le site (casse et accents ignorés : si elle existe, refus avec son niche_id). page_cible = page du site à faire linker (adresse complète, sur ce site), hubs = domaines hubs de la niche (liste ou texte séparé par des virgules, pour la découverte depuis l'onglet SEO). simulation=true par défaut.",
    { site_id: z.number().int(), nom: z.string(), page_cible: z.string().optional(), hubs: z.union([z.array(z.string()), z.string()]).optional(), simulation: z.boolean().optional() },
    async (a) => compactJson(await creerNiche({ site_id: a.site_id, nom: a.nom, page_cible: a.page_cible, hubs: a.hubs, simulation: a.simulation ?? true }))
  );

  server.tool(
    'modifier_seo',
    "Modifie le titre SEO, la méta description, la phrase clé Yoast et/ou le titre WordPress d'un contenu (page, article, portfolio, guide…), par url ou id, sans jamais toucher au contenu, au slug, au statut ni à la date de publication.\nLit d'abord l'état actuel (titre, champs Yoast, ce que Yoast calcule et ce qu'affiche la page publique hors cache : title, meta description, og:title). Limites Yoast : titre SEO 60 caractères, méta 135.\nAprès écriture : empreinte du contenu identique, puis relecture de la page publique (indexable Yoast reconstruit) ; rapport avant/après, date de modification, journal.\nsimulation=true par défaut (rien écrit) ; refus si le type n'expose pas les champs Yoast.",
    { site_id: z.number().int(), url: z.string().optional(), id: z.number().int().optional(), titre_seo: z.string().optional(), meta_description: z.string().optional(), phrase_cle: z.string().optional(), titre: z.string().optional(), simulation: z.boolean().optional() },
    async ({ site_id, url, id, titre_seo, meta_description, phrase_cle, titre, simulation }) => compactJson(await modifierSeo(site_id, { url, id }, { titre_seo, meta_description, phrase_cle, titre }, simulation ?? true))
  );

  server.tool(
    'poser_lien',
    "Pose un lien interne sur un passage EXACT du contenu d'une page publiée (content.raw), sans toucher au reste : <a href=\"cible\">texte</a>.\nLe passage doit apparaître une seule fois dans le texte visible (les occurrences dans un lien, un attribut, un shortcode, un commentaire de bloc, un titre ou du code sont ignorées et listées). Refus si la cible ne répond pas 200 ou si la page pointe déjà vers elle. Contrôle que les blocs restent identiques ; rapport avant/après et effet sur la date de modification.\nsimulation=true par défaut (rien écrit) ; jamais de publication, de dépublication ni de suppression.",
    { site_id: z.number().int(), url: z.string(), texte: z.string().min(1), cible: z.string(), simulation: z.boolean().optional() },
    async ({ site_id, url, texte, cible, simulation }) => compactJson(await poserLien(site_id, url, texte, cible, simulation ?? true))
  );

  server.tool(
    'poser_etiquettes',
    "Ajoute ou retire des étiquettes EXISTANTES (id) sur des contenus publiés, sans brouillon et sans réenregistrer le contenu (date de modification inchangée). N'en crée jamais ; contrôle que le type accepte les étiquettes.\nsimulation=true par défaut (rien écrit).",
    { site_id: z.number().int(), urls: liste(z.array(z.string()).min(1).max(50)), ajouter: liste(z.array(z.coerce.number().int())).optional(), retirer: liste(z.array(z.coerce.number().int())).optional(), simulation: z.boolean().optional() },
    async ({ site_id, urls, ajouter, retirer, simulation }) => compactJson(await poserEtiquettes(site_id, urls, ajouter ?? [], retirer ?? [], simulation ?? true))
  );

  server.tool(
    'modifier_media',
    "Modifie l'alt, la légende, le titre ou la description d'un fichier déjà dans la médiathèque (media = id ou adresse, même d'une taille générée).\nPour l'alt, signale les contenus qui insèrent l'image avec l'ancien alt écrit en dur (non modifiés). simulation=true par défaut (rien écrit).",
    { site_id: z.number().int(), media: z.union([z.number().int(), z.string()]), alt: z.string().optional(), legende: z.string().optional(), titre: z.string().optional(), description: z.string().optional(), simulation: z.boolean().optional() },
    async ({ site_id, media, alt, legende, titre, description, simulation }) => compactJson(await modifierMedia(site_id, String(media), { alt, legende, titre, description }, simulation ?? true))
  );

  return server;
}

const app = express();
app.use(express.json({ limit: '1mb' }));

app.get('/health', (req, res) => res.json({ ok: true }));

// Garde commune sur /mcp : auth + rate limit + log (statut réel loggé en fin de réponse).
app.use('/mcp', (req, res, next) => {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
  if (!authOk(req)) { log(ip, 'auth', 401); return res.status(401).json({ error: 'Unauthorized' }); }
  if (rateLimited(ip)) { log(ip, 'rate', 429); return res.status(429).json({ error: 'Too Many Requests' }); }
  const tool = (req.body && req.body.params && req.body.params.name) || (req.body && req.body.method) || '';
  res.on('finish', () => log(ip, tool || '-', res.statusCode));
  next();
});

// Mode STATELESS : un serveur + transport par requête (pas de session persistée).
app.post('/mcp', async (req, res) => {
  try {
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('[MCP] handleRequest:', e.message);
    if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
  }
});

// Pas de session -> GET/DELETE inutiles.
app.get('/mcp', (req, res) => res.status(405).json({ error: 'Method Not Allowed' }));
app.delete('/mcp', (req, res) => res.status(405).json({ error: 'Method Not Allowed' }));

// Écoute LOCALE uniquement : le TLS est assuré par le reverse proxy (nginx).
app.listen(PORT, '127.0.0.1', () => {
  console.log(`[MCP] Serveur SEO en écoute sur 127.0.0.1:${PORT} (lecture seule, Bearer requis)`);
});
