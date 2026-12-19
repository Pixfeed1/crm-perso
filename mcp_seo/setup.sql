-- mcp_seo/setup.sql
-- Rôle PostgreSQL DÉDIÉ au serveur MCP : SELECT uniquement, sur les SEULES tables SEO.
-- Ceinture + bretelles : même si le service avait un bug, la base refuse toute écriture
-- et tout accès aux tables métier (clients/factures/devis/leads) ou aux secrets OAuth.
-- À exécuter UNE FOIS sur serveur2 en tant que superuser :  psql -U postgres -d jurojinn_mcrm -f setup.sql
-- (remplacer le mot de passe ci-dessous par une valeur forte, puis la reporter dans .env)

CREATE ROLE mcp_seo_ro LOGIN PASSWORD 'CHANGER_CE_MOT_DE_PASSE_FORT';

GRANT CONNECT ON DATABASE jurojinn_mcrm TO mcp_seo_ro;
GRANT USAGE ON SCHEMA public TO mcp_seo_ro;

-- SELECT uniquement, et UNIQUEMENT sur ces tables SEO (PAS seo_oauth_tokens : secrets).
GRANT SELECT ON
  seo_sites,
  seo_pages,
  seo_links,
  seo_gsc_daily,
  seo_gsc_daily_web,
  seo_gsc_breakdown,
  seo_metrics_monthly,
  seo_onpage_issues,
  seo_audit,
  seo_tracked_keywords,
  seo_similar_pages,
  gsc_index_status,
  gsc_index_history,
  seo_sitemap_urls,
  seo_redirects,
  seo_pagespeed,
  seo_ga_daily,
  seo_ga_channels_daily,
  seo_authority_daily,
  seo_backlinks,
  seo_ref_domains
TO mcp_seo_ro;

-- DEPUIS SEPTEMBRE 2026 : le backend accorde lui-meme SELECT au role mcp_seo_ro sur toutes
-- les tables SEO a chaque demarrage (autoInitDatabase.js, grantMcpReadOnly). Les GRANT
-- manuels ci-dessous ne sont plus necessaires apres un deploiement ; seule la creation du
-- role (CREATE ROLE ci-dessus) reste a faire une fois, en superuser.

-- Module Backlinks (campagnes de netlinking) + tracking d'ouvertures des emails.
-- À exécuter avec l'utilisateur applicatif APRÈS le premier démarrage du backend
-- (les tables sont créées par autoInitDatabase) :
--   GRANT SELECT ON seo_niches, seo_link_targets, seo_link_outreach, email_tracking TO mcp_seo_ro;
--   GRANT SELECT ON seo_link_target_spots, seo_link_platform_rules TO mcp_seo_ro;
-- Seules ECRITURES du connecteur (capitaliser les vérifications faites par Claude en
-- session : rel par emplacement, porte d'entrée, concurrent, notes). Accordées
-- automatiquement par le backend, listées ici pour mémoire :
--   GRANT INSERT, UPDATE ON seo_link_target_spots TO mcp_seo_ro;
--   GRANT USAGE, SELECT ON SEQUENCE seo_link_target_spots_id_seq TO mcp_seo_ro;
--   GRANT UPDATE (dofollow, rel_verifie_le, porte_type, porte_url, porte_note, concurrent, concurrent_motif, notes,
--                 statut, raison_ecarte, reactive_le, reactive_raison) ON seo_link_targets TO mcp_seo_ro;
--   (statut : réouverture ecarte -> nouveau seulement, imposée en base par le trigger seo_link_targets_statut_garde)
--
-- Indexation Google (URL Inspection). Ces tables sont créées par autoInitDatabase :
-- sur une installation DÉJÀ en service, le GRANT ci-dessus a déjà été joué sans elles.
-- Rejouer alors cette ligne une fois, sinon les rapports d'indexation renvoient
-- « permission denied » :
--   GRANT SELECT ON gsc_index_status, gsc_index_history, seo_sitemap_urls, seo_redirects TO mcp_seo_ro;
-- Core Web Vitals (job pagespeed), meme cas : table creee par autoInitDatabase apres coup.
--   GRANT SELECT ON seo_pagespeed TO mcp_seo_ro;
-- Google Analytics (job ga_sync), idem :
--   GRANT SELECT ON seo_ga_daily, seo_ga_channels_daily TO mcp_seo_ro;
-- Autorite / liens entrants (job authority), idem :
--   GRANT SELECT ON seo_authority_daily, seo_backlinks, seo_ref_domains TO mcp_seo_ro;
-- Types de recherche et ventilations (vue web + table de ventilation), idem :
--   GRANT SELECT ON seo_gsc_daily_web, seo_gsc_breakdown TO mcp_seo_ro;

-- Aucun autre droit : ce rôle ne voit RIEN d'autre (ni écriture, ni autres tables).
-- Vérification rapide après coup :
--   SET ROLE mcp_seo_ro;
--   SELECT count(*) FROM seo_pages;            -- OK
--   SELECT count(*) FROM crm_clients;          -- doit échouer (permission denied)
--   SELECT count(*) FROM seo_oauth_tokens;     -- doit échouer (permission denied)
--   INSERT INTO seo_pages(site_id,url) VALUES (1,'x');  -- doit échouer (permission denied)
--   RESET ROLE;
