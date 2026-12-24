/**
 * AUTO-INITIALISATION DE LA BASE DE DONNÉES
 *
 * Ce script s'exécute automatiquement au démarrage du backend.
 * Il vérifie que toutes les tables et colonnes existent, et les crée si nécessaire.
 *
 * Avantages :
 * - Pas besoin de migrations manuelles
 * - Toujours cohérent avec le code
 * - Ajoute automatiquement les nouvelles colonnes
 * - Idempotent (peut tourner plusieurs fois sans erreur)
 */

const { Pool } = require('pg');

// Schéma complet de la base de données
const DATABASE_SCHEMA = {
  // Table users
  users: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      username: 'VARCHAR(255) UNIQUE NOT NULL',
      email: 'VARCHAR(255) UNIQUE NOT NULL',
      password: 'VARCHAR(255) NOT NULL',
      company_name: 'VARCHAR(255)',
      address: 'TEXT',
      postal_code: 'VARCHAR(20)',
      city: 'VARCHAR(100)',
      siret: 'VARCHAR(14)',
      phone: 'VARCHAR(20)',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: []
  },

  // Table crm_clients
  crm_clients: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      name: 'VARCHAR(255) NOT NULL',
      email: 'VARCHAR(255)',
      phone: 'VARCHAR(50)',
      address: 'TEXT',
      siret: 'VARCHAR(14)',
      notes: 'TEXT',
      status: "VARCHAR(50) DEFAULT 'active'",
      category: 'VARCHAR(50)',
      source: 'VARCHAR(100)',
      assigned_to: 'INTEGER',
      estimated_value: 'DECIMAL(10,2)',
      last_contact: 'TIMESTAMP',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_crm_clients_status ON crm_clients(status)',
      'CREATE INDEX IF NOT EXISTS idx_crm_clients_email ON crm_clients(email)'
    ]
  },

  // Table interactions (suivi des prises de contact : leads ET clients)
  // Polymorphe (contact_type + contact_id), sans FK car pointe sur leads OU crm_clients.
  interactions: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      contact_type: "VARCHAR(10) NOT NULL DEFAULT 'client'", // 'lead' | 'client'
      contact_id: 'INTEGER NOT NULL',
      type: "VARCHAR(20) NOT NULL DEFAULT 'note'", // email | appel | sms | note | rdv
      reached: 'VARCHAR(20)', // joint | pas_reponse | message (contact joint ?)
      date: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      notes: 'TEXT',
      result: 'TEXT',
      relation_status: 'VARCHAR(20)', // statut de relation appliqué lors de cet échange (historique)
      next_followup_date: 'DATE',
      next_followup_channel: 'VARCHAR(20)', // canal de la prochaine relance : appel|email|sms|linkedin|autre
      followup_done: 'BOOLEAN DEFAULT FALSE',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_interactions_contact ON interactions(contact_type, contact_id)',
      'CREATE INDEX IF NOT EXISTS idx_interactions_followup ON interactions(next_followup_date, followup_done)'
    ]
  },

  // Table crawl_jobs (pilotage de l'outil externe cc_prospector)
  crawl_jobs: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      techno: 'VARCHAR(20)', // ecommerce | woocommerce | prestashop
      nb_sites: 'INTEGER',
      statut: "VARCHAR(20) DEFAULT 'pending'", // pending | running | done | error
      phase: 'VARCHAR(20)', // recherche | detection | done
      progress_done: 'INTEGER DEFAULT 0',
      progress_total: 'INTEGER DEFAULT 0',
      message: 'TEXT',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_crawl_jobs_statut ON crawl_jobs(statut)'
    ]
  },

  // ─── Module Backlinks (suite SEO) — PIPELINE SÉPARÉ de la prospection client ───
  // Aucune référence à leads/interactions : le canal SEO (envoyé depuis Gmail) ne se
  // mélange jamais avec le pipeline commercial PixFeed.
  seo_niches: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      name: 'TEXT NOT NULL',            // niche saisie en texte (ex: "DAZ Studio")
      site_cible: 'TEXT',               // le site à faire linker
      hubs: 'TEXT',                     // domaines hubs de la niche (séparés par virgules)
      seeds: 'TEXT',                    // seeds boule de neige (défaut = hubs)
      statut: "VARCHAR(20) DEFAULT 'nouvelle'", // nouvelle | decouverte | prete | archivee
      discovery_phase: 'VARCHAR(30)',   // snowball_running | graph_running | done | error
      discovery_message: 'TEXT',
      discovery_done_at: 'TIMESTAMP',   // fin de la dernière découverte (fraîcheur de campagne)
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    }
  },

  seo_link_targets: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      niche_id: 'INTEGER REFERENCES seo_niches(id) ON DELETE CASCADE',
      domain: 'TEXT NOT NULL',
      via: 'VARCHAR(20)',               // graph | snowball | both | manuel
      detail: 'TEXT',                   // hubs touchés / profondeur
      lang: 'VARCHAR(5)',               // vérif live (cc_prospector detect)
      alive: 'BOOLEAN',                 // répond encore ? (re-vérif avant envoi)
      contact_email: 'TEXT',
      title: 'TEXT',
      opr: 'NUMERIC(4,1)',              // Open PageRank (0-10)
      crux: 'BOOLEAN',                  // présent dans CrUX = trafic réel mesuré par Google
      referring_edges: 'INTEGER',       // nb de liens vers les hubs (graphe)
      score: 'INTEGER',                 // score composite 0-100
      score_criteres: 'SMALLINT',       // nb de critères réellement mesurés (sur 3) : < 3 = score partiel
      statut: "VARCHAR(20) DEFAULT 'nouveau'", // nouveau | a_contacter | contacte | lien_obtenu | refus | ecarte
      raison_ecarte: 'TEXT',
      // Réouverture d'une cible écartée à tort (ecarte -> nouveau) : date et raison. Une cible rouverte n'est
      // plus réécartée automatiquement par la vérification live (décision humaine).
      reactive_le: 'TIMESTAMP',
      reactive_raison: 'TEXT',
      // Avis de non-remise définitif (5.x.x) lu dans la boîte du site : cible injoignable à cette adresse.
      injoignable_le: 'TIMESTAMP',
      injoignable_motif: 'TEXT',
      notes: 'TEXT',
      last_checked_at: 'TIMESTAMP',
      // Plateforme détectée (forumactif, invision, fluxbb, shaarli, wordpress, phpbb…) et
      // motif de la règle de rel appliquée automatiquement (seo_link_platform_rules).
      platform: 'VARCHAR(30)',
      platform_rule_note: 'TEXT',
      // Dérivé des emplacements vérifiés (seo_link_target_spots) : TRUE dès qu'un emplacement
      // laisse passer un lien dofollow, FALSE si tous sont bloqués, NULL = jamais vérifié.
      dofollow: 'BOOLEAN',
      rel_verifie_le: 'TIMESTAMP',
      // Porte d'entrée pour contacter le site (email | formulaire | compte | reseau | commentaire | aucune).
      porte_type: 'TEXT',
      porte_url: 'TEXT',
      porte_note: 'TEXT',
      // Concurrent (publie les mêmes contenus sur les mêmes requêtes) : pas une cible.
      concurrent: 'BOOLEAN DEFAULT FALSE',
      concurrent_probable: 'BOOLEAN DEFAULT FALSE',
      concurrent_motif: 'TEXT',
      // Requêtes qui ont fait ressortir le domaine (découverte mot-clé), séparées par « | ».
      found_queries: 'TEXT',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_seo_link_targets_niche ON seo_link_targets(niche_id)',
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_seo_link_targets_uniq ON seo_link_targets(niche_id, domain)'
    ]
  },

  // Emplacements vérifiés d'une cible : le rel varie DANS un même site (corps d'article,
  // bloc sources, blogroll, commentaires, messages de forum). Une ligne par emplacement lu.
  seo_link_target_spots: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      target_id: 'INTEGER REFERENCES seo_link_targets(id) ON DELETE CASCADE',
      emplacement: 'VARCHAR(30) NOT NULL', // article | sources | blogroll | commentaire | forum_message | partenaires | profil | pied | autre
      url: 'TEXT',                        // page exacte où la lecture a été faite
      rel: 'TEXT',                        // valeur lue ('' = aucun attribut rel)
      dofollow: 'BOOLEAN',                // dérivé du rel (absence de nofollow/ugc/sponsored)
      source: "VARCHAR(20) DEFAULT 'manuel'", // manuel | auto | regle | mcp
      liens_vus: 'INTEGER',               // nb de liens externes observés à cet emplacement (auto)
      note: 'TEXT',
      verified_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_seo_link_target_spots_target ON seo_link_target_spots(target_id)',
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_seo_link_target_spots_uniq ON seo_link_target_spots(target_id, emplacement, COALESCE(url, ''))"
    ]
  },

  // Règles de rel par plateforme, tranchées une fois pour toutes et appliquées à la
  // découverte dès que la plateforme est détectée (motif affiché sur la cible).
  seo_link_platform_rules: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      platform: 'VARCHAR(30) NOT NULL UNIQUE',
      label: 'TEXT',
      emplacement: 'VARCHAR(30)',         // emplacement concerné par la règle
      rel_defaut: 'TEXT',                 // rel constaté sur cette plateforme ('' = aucun)
      dofollow: 'BOOLEAN',
      motif: 'TEXT',
      actif: 'BOOLEAN DEFAULT TRUE',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    }
  },

  seo_link_outreach: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      target_id: 'INTEGER REFERENCES seo_link_targets(id) ON DELETE CASCADE',
      subject: 'TEXT',
      body: 'TEXT',
      sent_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      tracking_token: 'VARCHAR(64)',    // lien vers email_tracking (ouvertures/clics)
      followup_date: 'DATE',            // relance (J+7 : le netlinking répond lentement)
      followup_done: 'BOOLEAN DEFAULT FALSE',
      reponse: 'VARCHAR(20)'            // null | positif | negatif | payant
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_seo_link_outreach_target ON seo_link_outreach(target_id)'
    ]
  },

  // ── Signaux d'intention (nouveaux domaines .fr AFNIC, plus tard créations SIRENE) ──
  // Table TAMPON : rien n'entre dans les prospects avant qualification. Un domaine neuf est
  // filtré, croisé avec SIRENE, analysé (site actif / parking / vide), noté, puis surveillé
  // à échéances (J+7, 15, 30, 60, 90). La promotion en prospect reste un geste manuel.
  domain_signal_imports: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      source: "VARCHAR(20) DEFAULT 'afnic'",
      jour: 'DATE',                       // jour du fichier AFNIC (domaines créés ce jour-là)
      statut: "VARCHAR(20) DEFAULT 'running'", // running | done | error
      phase: 'VARCHAR(30)',               // telechargement | filtrage | analyse | sirene | done
      nb_lus: 'INTEGER DEFAULT 0',        // lignes du fichier
      nb_filtres: 'INTEGER DEFAULT 0',    // rejetés sur le nom seul
      nb_connus: 'INTEGER DEFAULT 0',     // déjà en base (crawl, prospects, signaux)
      nb_nouveaux: 'INTEGER DEFAULT 0',   // signaux créés
      nb_qualifies: 'INTEGER DEFAULT 0',
      progress_done: 'INTEGER DEFAULT 0',
      progress_total: 'INTEGER DEFAULT 0',
      message: 'TEXT',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      finished_at: 'TIMESTAMP'
    }
  },

  domain_signals: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      domain: 'TEXT UNIQUE NOT NULL',
      source: "VARCHAR(20) DEFAULT 'afnic'",
      import_id: 'INTEGER REFERENCES domain_signal_imports(id) ON DELETE SET NULL',
      registered_at: 'DATE',              // date de création du domaine (fichier AFNIC)
      detected_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      statut: "VARCHAR(20) DEFAULT 'nouveau'", // nouveau | a_surveiller | qualifie | promu | rejete
      raison_rejet: 'TEXT',
      metier: 'VARCHAR(40)',              // mot de métier reconnu dans le nom (plomberie, coiffure…)
      // Entreprise correspondante (recherche-entreprises.api.gouv.fr)
      company_name: 'TEXT',
      siren: 'VARCHAR(20)',
      naf: 'VARCHAR(10)',
      naf_label: 'TEXT',
      dirigeant: 'TEXT',
      dirigeant_nom: 'TEXT',
      dirigeant_prenom: 'TEXT',
      effectif: 'VARCHAR(20)',
      city: 'TEXT',
      postal_code: 'VARCHAR(10)',
      department: 'VARCHAR(3)',
      company_created_at: 'DATE',
      nature_juridique: 'VARCHAR(5)',     // code INSEE (92xx association, 9150 copro, 72xx commune)
      match_confidence: 'VARCHAR(10)',    // sur | probable | douteux | aucun
      match_score: 'INTEGER',
      // Site
      website_status: "VARCHAR(20) DEFAULT 'inconnu'", // inconnu | sans_dns | injoignable | parking | vide | redirection | protege | erreur | actif
      platform: 'VARCHAR(30)',
      title: 'TEXT',
      http_status: 'INTEGER',
      final_url: 'TEXT',
      email: 'TEXT',
      phone: 'TEXT',
      audit: 'JSONB',                     // dernière ligne d'analyse (colonnes cc_prospector typées)
      site_apparu_le: 'DATE',             // bascule parking/vide -> site actif observée à cette date
      // Qualification
      intent_score: 'INTEGER DEFAULT 0',
      signaux: 'JSONB',                   // libellés lisibles des signaux retenus
      checks: 'INTEGER DEFAULT 0',
      last_checked_at: 'TIMESTAMP',
      next_check_at: 'TIMESTAMP',
      prospect_id: 'INTEGER',             // lead créé à la promotion
      crawl_result_id: 'INTEGER',         // ligne crawl_results créée quand le site est actif (email par la preuve)
      notes: 'TEXT',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_domain_signals_statut ON domain_signals(statut)',
      'CREATE INDEX IF NOT EXISTS idx_domain_signals_next_check ON domain_signals(next_check_at)'
    ]
  },

  // ── Campagnes de prospection : préparer, relire, programmer ──────────────────
  // Une campagne regroupe des prospects, génère leurs emails (preuve ou maintenance), les
  // classe (prêt / à vérifier / exclu), puis programme les seuls emails VALIDÉS à la main,
  // à cadence lente, via le worker d'envois programmés existant. Aucun envoi sans validation.
  campaigns: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      nom: 'TEXT NOT NULL',
      mode: "VARCHAR(20) DEFAULT 'preuve'",      // preuve (repli maintenance) | maintenance
      from_account: "VARCHAR(10) DEFAULT 'pro'", // pro | gmail
      par_jour: 'INTEGER DEFAULT 15',
      heure_debut: 'INTEGER DEFAULT 9',
      heure_fin: 'INTEGER DEFAULT 18',
      espacement_min: 'INTEGER DEFAULT 20',
      jours_ouvres: 'BOOLEAN DEFAULT TRUE',
      // Mêmes options que la fenêtre d'email de la fiche : signature, modèle du menu, copie cachée,
      // relance manuelle (désactivée par défaut : aucune relance automatique).
      signature_id: 'INTEGER',
      template_id: 'INTEGER',                    // mode 'modele' : modèle du menu rempli par prospect
      bcc: 'TEXT',
      relance_jours: 'INTEGER',                  // null = aucune ; sinon tâche de relance J+N jours ouvrés après l'envoi (5 par défaut)
      relance_canal: "VARCHAR(10) DEFAULT 'email'", // appel par défaut à la création
      statut: "VARCHAR(20) DEFAULT 'brouillon'", // brouillon | en_cours | pause | arretee | terminee
      test_mode: 'BOOLEAN DEFAULT FALSE',        // les envois partent vers test_emails, pas vers les prospects
      test_emails: 'TEXT',
      message: 'TEXT',                           // dernier événement (pause auto après échecs, arrêt…)
      echecs_consecutifs: 'INTEGER DEFAULT 0',
      ab_question: 'JSONB',                      // test A/B de la question finale : { preuve, maintenance } (formulations B)
      // Réanalyse des sites à la préparation : l'email ne cite que ce qui est constaté ce jour-là.
      reanalyse_statut: 'VARCHAR(12)',          // en_cours | termine
      reanalyse_faits: 'INTEGER DEFAULT 0',
      reanalyse_total: 'INTEGER DEFAULT 0',
      reanalyse_le: 'TIMESTAMP',
      started_at: 'TIMESTAMP',
      stopped_at: 'TIMESTAMP',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: ['CREATE INDEX IF NOT EXISTS idx_campaigns_statut ON campaigns(statut)']
  },

  campaign_items: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      campaign_id: 'INTEGER REFERENCES campaigns(id) ON DELETE CASCADE',
      lead_id: 'INTEGER',
      crawl_result_id: 'INTEGER',
      domain: 'TEXT',
      to_email: 'TEXT',
      // pret | a_verifier | exclu | valide | programme | envoye | echec | arrete | repondu | rebond | oppose
      statut: "VARCHAR(20) DEFAULT 'pret'",
      raison: 'TEXT',                            // pourquoi exclu / à vérifier / échec
      mode: 'VARCHAR(20)',                       // preuve | maintenance
      subject: 'TEXT',
      body: 'TEXT',
      preuve_signal: 'TEXT',                     // traçabilité : signal, valeur brute, URL, date
      preuve_brut: 'TEXT',
      preuve_url: 'TEXT',
      preuve_date: 'TIMESTAMP',
      identite: 'TEXT',
      variante: 'CHAR(1)',                       // test A/B : A ou B (null = hors test)
      question_a: 'TEXT',                        // question d'origine d'une ligne en version B
      scheduled_email_id: 'INTEGER',
      scheduled_at: 'TIMESTAMP',
      sent_at: 'TIMESTAMP',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_campaign_items_campaign ON campaign_items(campaign_id)',
      'CREATE INDEX IF NOT EXISTS idx_campaign_items_lead ON campaign_items(lead_id)',
      'CREATE INDEX IF NOT EXISTS idx_campaign_items_statut ON campaign_items(statut)'
    ]
  },

  // ─── Configurateur PC de jurojin.net (module backend/modules/configurateur, voir son BRIEF.md) ───
  cfg_selections: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      version: 'TEXT NOT NULL',
      contenu: 'JSONB NOT NULL',                 // la sélection complète (format data/selection.json)
      statut: "TEXT NOT NULL DEFAULT 'validee'",  // validee | remplacee
      validee_le: 'TIMESTAMPTZ',
      validee_par: 'TEXT',
      cree_le: 'TIMESTAMPTZ NOT NULL DEFAULT now()'
    },
    indexes: []
  },

  cfg_mesures: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      source: 'TEXT NOT NULL',                   // blender-open-data
      contenu: 'JSONB NOT NULL',
      releve_le: 'TIMESTAMPTZ NOT NULL DEFAULT now()'
    },
    indexes: []
  },

  cfg_offres: {                                  // historique des prix relevés
    columns: {
      id: 'BIGSERIAL PRIMARY KEY',
      releve_le: 'TIMESTAMPTZ NOT NULL DEFAULT now()',
      composant: 'TEXT NOT NULL',
      rang: 'INT NOT NULL',                      // 0 = modèle retenu, 1+ = réserves
      marchand: 'TEXT NOT NULL',
      produit: 'TEXT',
      ean: 'TEXT',
      prix: 'NUMERIC(10,2)',
      en_stock: 'BOOLEAN',
      lien: 'TEXT',
      source: 'TEXT'
    },
    indexes: ['CREATE INDEX IF NOT EXISTS cfg_offres_composant_date ON cfg_offres (composant, releve_le DESC)']
  },

  cfg_publications: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      publie_le: 'TIMESTAMPTZ NOT NULL DEFAULT now()',
      statut: 'TEXT NOT NULL',                   // publiee | bloquee | echec_ecriture
      erreurs: 'JSONB',
      taille_ko: 'INT',
      resume: 'JSONB',
      version: 'TEXT',                           // identifiant écrit aussi dans le fichier (version_publication)
      contenu: 'JSONB'                           // fichier exact, gardé pour les 30 dernières publications
    },
    indexes: []
  },

  cfg_propositions: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      cree_le: 'TIMESTAMPTZ NOT NULL DEFAULT now()',
      contenu: 'JSONB NOT NULL',                 // { resume, changements:[{ type, id, detail, raison, sources }] }
      statut: "TEXT NOT NULL DEFAULT 'en_attente'", // en_attente | traitee
      decisions: 'JSONB',
      traitee_le: 'TIMESTAMPTZ'
    },
    indexes: []
  },

  cfg_taches: {                                  // suivi des tâches (planifiées, manuelles, validations)
    columns: {
      id: 'SERIAL PRIMARY KEY',
      nom: 'TEXT NOT NULL',
      origine: "TEXT NOT NULL DEFAULT 'manuel'", // planifiee | manuel | reconciliation
      statut: 'TEXT NOT NULL',                   // en_cours | terminee | echouee | refusee | interrompue
      debut: 'TIMESTAMPTZ NOT NULL DEFAULT now()',
      fin: 'TIMESTAMPTZ',
      resultat: 'JSONB',
      erreur: 'TEXT'
    },
    indexes: ['CREATE INDEX IF NOT EXISTS cfg_taches_statut ON cfg_taches (statut)']
  },

  // ─── Diffuseur : préparation de la diffusion des créations 3D (phase 1, sans publication
  // automatique sauf Bluesky via JurojinReposter, seulement après validation) ───────────────
  diffuseur_scenes: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      nom: 'TEXT NOT NULL',
      article_url: 'TEXT',                       // article jurojin.net consacré à la scène (facultatif)
      sensible: 'BOOLEAN DEFAULT FALSE',         // scène sensible : seulement X (publication à la main)
      tableau_pinterest: 'TEXT',
      notes: 'TEXT',                             // contexte donné à Claude (facultatif)
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: []
  },

  diffuseur_assets: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      scene_id: 'INTEGER REFERENCES diffuseur_scenes(id) ON DELETE CASCADE',
      nom: 'TEXT NOT NULL',
      url_affilie: 'TEXT',                       // lien affilié CJ vers le produit Daz
      ordre: 'INTEGER DEFAULT 0'
    },
    indexes: ['CREATE INDEX IF NOT EXISTS idx_diffuseur_assets_scene ON diffuseur_assets(scene_id)']
  },

  diffuseur_images: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      scene_id: 'INTEGER REFERENCES diffuseur_scenes(id) ON DELETE CASCADE',
      ordre: 'INTEGER DEFAULT 0',
      nom_original: 'TEXT',
      fichier_original: 'TEXT',                  // chemin privé de l'original (jamais servi)
      largeur: 'INTEGER',
      hauteur: 'INTEGER',
      focal_x: 'REAL DEFAULT 0.5',               // point d'intérêt du recadrage 4:5 (0 à 1)
      focal_y: 'REAL DEFAULT 0.5',
      principale: 'BOOLEAN DEFAULT FALSE',       // image principale : renvoie vers l'article
      asset_id: 'INTEGER',                       // asset principal visible : son lien affilié
      jpeg_nom: 'TEXT',                          // copies publiques (media.jurojin.net/r/...)
      ig_nom: 'TEXT',
      bs_nom: 'TEXT',
      description: 'TEXT',                       // description factuelle rédigée par Claude
      alt_fr: 'TEXT',
      alt_en: 'TEXT',
      mots_cles: 'TEXT',                         // mots-clés Pinterest, séparés par des virgules
      textes_le: 'TIMESTAMP',                    // date de la dernière rédaction des textes
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: ['CREATE INDEX IF NOT EXISTS idx_diffuseur_images_scene ON diffuseur_images(scene_id)']
  },

  diffuseur_posts: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      scene_id: 'INTEGER REFERENCES diffuseur_scenes(id) ON DELETE CASCADE',
      image_id: 'INTEGER REFERENCES diffuseur_images(id) ON DELETE CASCADE',
      plateforme: 'VARCHAR(20) NOT NULL',        // instagram | facebook | pinterest | x | bluesky
      langue: "VARCHAR(5) DEFAULT 'fr_en'",      // fr | en | fr_en
      titre_fr: 'TEXT',
      titre_en: 'TEXT',
      texte_fr: 'TEXT',
      texte_en: 'TEXT',
      hashtags_fr: 'TEXT',                       // mots séparés par des virgules, sans #
      hashtags_en: 'TEXT',
      lien_type: "VARCHAR(10) DEFAULT 'aucun'",  // affilie | article | aucun
      lien_url: 'TEXT',
      date_prevue: 'DATE',
      heure: 'VARCHAR(5)',
      statut: "VARCHAR(12) DEFAULT 'a_valider'", // a_valider | valide | rejete
      bluesky_etat: 'VARCHAR(10)',               // depose | publie | erreur (dépôt JurojinReposter)
      bluesky_uri: 'TEXT',
      bluesky_erreur: 'TEXT',
      publie_at: 'TIMESTAMP',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_diffuseur_posts_image_plateforme ON diffuseur_posts(image_id, plateforme)',
      'CREATE INDEX IF NOT EXISTS idx_diffuseur_posts_date ON diffuseur_posts(date_prevue)'
    ]
  },

  diffuseur_reglages: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      hashtags_fr: 'TEXT',                       // hashtags de base, séparés par des virgules
      hashtags_en: 'TEXT',
      tableau_pinterest: 'TEXT',                 // tableau par défaut
      heures: 'JSONB',                           // heure de publication par plateforme
      entetes: 'JSONB',                          // en-têtes des modèles d'import (pinterest, meta, x)
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: []
  },

  // Phase 2 (non implémentée) : connexions aux plateformes et file de publication.
  diffuseur_connexions: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      plateforme: 'VARCHAR(20) NOT NULL',
      compte: 'TEXT',
      etat: "VARCHAR(20) DEFAULT 'non_connecte'",
      config: 'JSONB',                           // jamais de secret ici : les jetons restent dans .env
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: ['CREATE UNIQUE INDEX IF NOT EXISTS idx_diffuseur_connexions_plateforme ON diffuseur_connexions(plateforme)']
  },

  diffuseur_file: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      post_id: 'INTEGER REFERENCES diffuseur_posts(id) ON DELETE CASCADE',
      plateforme: 'VARCHAR(20) NOT NULL',
      prevu_at: 'TIMESTAMP',
      statut: "VARCHAR(20) DEFAULT 'en_attente'",
      tentatives: 'INTEGER DEFAULT 0',
      derniere_erreur: 'TEXT',
      ref_externe: 'TEXT',
      publie_at: 'TIMESTAMP',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: ['CREATE INDEX IF NOT EXISTS idx_diffuseur_file_statut ON diffuseur_file(statut)']
  },

  // Table crawl_results (sites détectés par un crawl)
  crawl_results: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      job_id: 'INTEGER REFERENCES crawl_jobs(id) ON DELETE CASCADE',
      domain: 'TEXT',
      platform: 'VARCHAR(30)', // WooCommerce | PrestaShop | Shopify | WordPress | Inconnu
      signals: 'TEXT',
      http_status: 'INTEGER',
      final_url: 'TEXT',
      title: 'TEXT',
      error: 'TEXT',
      gerant: 'TEXT', // dirigeant (enrichissement SIRENE)
      gerant_nom: 'TEXT',    // nom seul, pour une salutation en casse de nom
      gerant_prenom: 'TEXT', // premier prénom seul
      ssl_erreur: 'TEXT',           // raison TLS lisible (traçabilité de la preuve)
      https_variantes: 'TEXT',      // chaque variante testée (https nu / www, http nu / www) : TLS, code, URL finale
      ssl_sujet: 'TEXT',            // nom du certificat présenté quand il ne couvre pas le domaine (certificat d'hébergeur)
      ssl_hote: 'TEXT',             // hôte (nu ou www) sur lequel le certificat a été refusé
      sitemap_detail: 'TEXT',       // URL(s) contrôlée(s) et réponse(s) du sitemap
      code_postal_site: 'VARCHAR(5)', // code postal lu sur la page (recoupement SIRENE)
      siren_site: 'VARCHAR(9)',       // SIREN de l'exploitant LU SUR LE SITE (accueil ou mentions légales) : fait foi
      siren_source: 'TEXT',           // page et extrait où il a été lu
      siren_note: 'TEXT',             // plusieurs numéros (ambigu) ou numéros écartés (hébergeur, agence)
      identite_source: 'TEXT',        // d'où vient l'identité retenue (SIREN lu sur le site, nom, saisie manuelle)
      identite_manuelle: 'BOOLEAN DEFAULT FALSE', // corrigée à la main : jamais écrasée par une réanalyse
      panne_vue_le: 'TIMESTAMP',      // première mesure en panne (erreur 5xx, accueil 404) de la série en cours
      panne_confirmee: 'BOOLEAN DEFAULT FALSE', // panne revue à au moins une heure d'écart : seule une panne confirmée est une preuve
      php_source: 'VARCHAR(20)',    // X-Powered-By | Server : d'où vient serveur_php
      analyse_le: 'TIMESTAMP',      // horodatage de l'analyse par le crawler
      raison_sociale: 'TEXT', // raison sociale légale (enrichissement SIRENE)
      siren: 'VARCHAR(9)',    // SIREN (enrichissement SIRENE)
      email: 'TEXT',  // enrichi par cc_prospector (regex sur la home)
      phone: 'TEXT',            // idem
      facebook_url: 'TEXT',     // profil social -> pré-remplit le lead (outreach multi-canal)
      instagram_url: 'TEXT',
      platform_version: 'TEXT', // ex 'PrestaShop 1.6.1.24' -> angle commercial (version obsolète)
      ssl_ok: 'BOOLEAN',        // certificat TLS valide ? (null si http) — un 'non' = prospect chaud
      https_final: 'BOOLEAN',   // page finale servie en HTTPS ? non = « Non sécurisé » affiché au visiteur
      // Arguments forts (chiffre d'affaires, loi, panne) : lus sans rien forcer.
      noindex: 'BOOLEAN',        // balise/en-tête noindex sur l'accueil : invisible sur Google
      robots_bloque: 'BOOLEAN',  // robots.txt « Disallow: / » pour tous ou Googlebot : idem
      cgv: 'BOOLEAN',            // conditions générales de vente présentes (obligatoires pour vendre)
      retractation: 'BOOLEAN',   // information sur le droit de rétractation
      contenu_mixte: 'BOOLEAN',  // ressources http:// sur une page https : cadenas cassé
      mentions_404: 'BOOLEAN',   // le lien « mentions légales » mène à une page en erreur
      prestataire: 'TEXT',       // agence créditée en pied de page (« Réalisé par ») : le prestataire en place
      meta_desc_txt: 'TEXT',     // texte de la description Google (preuve « description absurde »)
      urls_reecrites: 'BOOLEAN', // adresses lisibles ? non = index.php?id_category=... partout (PrestaShop sans réécriture)
      sitemap: 'VARCHAR(10)',    // ok | vide | absent | erreur
      protected: 'BOOLEAN DEFAULT FALSE', // page derrière anti-bot (Cloudflare) au crawl
      lang: 'VARCHAR(5)',       // langue déclarée du site (ex 'fr')
      parked: 'BOOLEAN DEFAULT FALSE', // domaine parké/en vente/vide -> sans intérêt
      // --- Audit gratuit (cc_prospector, 0 token IA) : chaque colonne = un angle d'approche ---
      mobile_ok: 'BOOLEAN',            // <meta viewport> présent ? non = site pas responsive
      meta_desc: 'BOOLEAN',            // meta description présente ? (SEO de base)
      h1_present: 'BOOLEAN',           // <h1> présent ? (SEO de base)
      mentions_legales: 'BOOLEAN',     // page/lien mentions légales ? non = non-conforme LCEN
      rgpd_confidentialite: 'BOOLEAN', // politique de confidentialité ? non = risque RGPD
      cookie_banner: 'BOOLEAN',        // bandeau cookies / CMP ? non = risque CNIL
      analytics: 'BOOLEAN',            // mesure d'audience (GA/Matomo/pixel) ? non = ne mesure rien
      poids_ko: 'INTEGER',             // poids du HTML en Ko (proxy de lourdeur)
      copyright_annee: 'INTEGER',      // année de copyright la plus récente (fraîcheur du site)
      serveur_php: 'TEXT',             // version serveur/PHP fuitée dans les entêtes (faille connue)
      spf: 'BOOLEAN',                  // enregistrement SPF ? non = emails partent en spam
      dmarc: 'BOOLEAN',                // enregistrement DMARC ? non = domaine usurpable
      ssl_expire_jours: 'INTEGER',     // jours avant expiration du certificat TLS (< 30 = urgent)
      // Pré-tri prospect (qualification, pas juste défauts techniques).
      site_type: 'TEXT',              // asso | agence | commerce | autre
      ecommerce_actif: 'BOOLEAN',     // prix affichés + panier = vraie boutique qui vend (budget)
      added_as_prospect: 'BOOLEAN DEFAULT FALSE',
      is_nocode: 'BOOLEAN DEFAULT FALSE', // site no-code/SaaS fermé -> masqué par défaut
      // Enrichissement SIRENE complet (avant : seuls raison sociale / dirigeant / SIREN gardés).
      naf: 'VARCHAR(6)',
      naf_label: 'TEXT',
      effectif: 'VARCHAR(20)',        // tranche INSEE décodée (ex '3-5')
      adresse: 'TEXT',
      code_postal: 'VARCHAR(10)',
      ville: 'TEXT',
      sirene_match: 'VARCHAR(10)',    // certain (SIREN lu sur le site ou saisi) | sur | probable | douteux (par le nom) | aucune
      // Score de priorité PERSISTÉ (backend/utils/prospectScore.js), calculé à l'ingestion et à l'enrichissement.
      score: 'INTEGER'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_crawl_results_job ON crawl_results(job_id)'
    ]
  },

  // Table projects
  projects: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      name: 'TEXT NOT NULL',
      description: 'TEXT',
      client_id: 'INTEGER REFERENCES crm_clients(id) ON DELETE SET NULL',
      lead_id: 'INTEGER',
      status: "VARCHAR(50) DEFAULT 'active'",
      start_date: 'DATE',
      end_date: 'DATE',
      budget: 'NUMERIC DEFAULT 0',
      color: "VARCHAR(20) DEFAULT '#6366F1'",
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_projects_client_id ON projects(client_id)',
      'CREATE INDEX IF NOT EXISTS idx_projects_lead_id ON projects(lead_id)',
      'CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status)'
    ]
  },

  // Table project_payments (paiements des projets)
  project_payments: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      project_id: 'INTEGER REFERENCES projects(id) ON DELETE CASCADE',
      amount: 'NUMERIC NOT NULL CHECK (amount > 0)',
      payment_date: 'DATE NOT NULL DEFAULT CURRENT_DATE',
      payment_method: 'VARCHAR(50)',
      reference: 'VARCHAR(255)',
      notes: 'TEXT',
      revenue_id: 'INTEGER',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_project_payments_project_id ON project_payments(project_id)',
      'CREATE INDEX IF NOT EXISTS idx_project_payments_payment_date ON project_payments(payment_date)'
    ]
  },

  // Table revenues (revenus)
  revenues: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      amount: 'NUMERIC NOT NULL',
      date: 'DATE NOT NULL',
      description: 'TEXT',
      type: 'VARCHAR(50)',
      status: 'VARCHAR(50) DEFAULT \'pending\'',
      project_id: 'INTEGER REFERENCES projects(id) ON DELETE SET NULL',
      lead_id: 'INTEGER',
      client_id: 'INTEGER REFERENCES crm_clients(id) ON DELETE SET NULL',
      payment_method: 'VARCHAR(50)',
      invoice_number: 'VARCHAR(100)',
      notes: 'TEXT',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_revenues_date ON revenues(date)',
      'CREATE INDEX IF NOT EXISTS idx_revenues_status ON revenues(status)',
      'CREATE INDEX IF NOT EXISTS idx_revenues_project_id ON revenues(project_id)',
      'CREATE INDEX IF NOT EXISTS idx_revenues_client_id ON revenues(client_id)'
    ]
  },

  // Table tasks (tâches des projets)
  tasks: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      project_id: 'INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE',
      title: 'TEXT NOT NULL',
      description: 'TEXT',
      deadline: 'DATE',
      completed: 'BOOLEAN DEFAULT false',
      priority: 'VARCHAR(20) DEFAULT \'medium\'',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_tasks_project_id ON tasks(project_id)',
      'CREATE INDEX IF NOT EXISTS idx_tasks_completed ON tasks(completed)',
      'CREATE INDEX IF NOT EXISTS idx_tasks_deadline ON tasks(deadline)'
    ]
  },

  // Table tva_regimes
  tva_regimes: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      code: 'VARCHAR(50) UNIQUE NOT NULL',
      label: 'TEXT NOT NULL',
      rate: 'DECIMAL(5,2)',
      category: "VARCHAR(50) NOT NULL DEFAULT 'taux_normal'",
      article_cgi: 'TEXT',
      description: 'TEXT',
      mention_legale: 'TEXT',
      calcul_type: "VARCHAR(20) DEFAULT 'normal'",
      ordre: 'INTEGER DEFAULT 0',
      active: 'BOOLEAN DEFAULT true',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_tva_regimes_category ON tva_regimes(category)',
      'CREATE INDEX IF NOT EXISTS idx_tva_regimes_active ON tva_regimes(active)',
      'CREATE INDEX IF NOT EXISTS idx_tva_regimes_ordre ON tva_regimes(ordre)'
    ],
    data: [] // Données insérées plus tard via fonction dédiée
  },

  // Table payment_methods
  payment_methods: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      code: 'VARCHAR(50) UNIQUE NOT NULL',
      label: 'TEXT NOT NULL',
      description: 'TEXT',
      is_active: 'BOOLEAN DEFAULT true',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [],
    data: [
      { code: 'VIREMENT', label: 'Virement bancaire', description: 'Paiement par virement bancaire' },
      { code: 'CHEQUE', label: 'Chèque', description: 'Paiement par chèque' },
      { code: 'CARTE', label: 'Carte bancaire', description: 'Paiement par carte bancaire' },
      { code: 'ESPECES', label: 'Espèces', description: 'Paiement en espèces' },
      { code: 'PRELEVEMENT', label: 'Prélèvement automatique', description: 'Prélèvement SEPA' },
      { code: 'PAYPAL', label: 'PayPal', description: 'Paiement via PayPal' },
      { code: 'STRIPE', label: 'Stripe', description: 'Paiement via Stripe' },
      { code: 'TRAITE', label: 'Lettre de change / Traite', description: 'Paiement par traite' },
      { code: 'AUTRE', label: 'Autre', description: 'Autre moyen de paiement' }
    ]
  },

  // Table quotes
  quotes: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      quote_number: 'VARCHAR(50) UNIQUE NOT NULL',
      title: 'TEXT',
      client_id: 'INTEGER REFERENCES crm_clients(id)',
      client_name: 'TEXT',
      client_email: 'VARCHAR(255)',
      client_address: 'TEXT',
      client_siret: 'VARCHAR(14)',
      project_id: 'INTEGER REFERENCES projects(id) ON DELETE SET NULL',
      status: "VARCHAR(50) DEFAULT 'draft'",
      total_ht: 'NUMERIC DEFAULT 0',
      total_ttc: 'NUMERIC DEFAULT 0',
      tva_rate: 'DECIMAL(5,2) DEFAULT 20.00',
      tva_amount: 'NUMERIC DEFAULT 0',
      tva_applicable: 'BOOLEAN DEFAULT true',
      tva_regime: "VARCHAR(50) DEFAULT 'NORMAL'",
      discount_type: "VARCHAR(10) DEFAULT 'none'",
      discount_value: 'DECIMAL(10,2) DEFAULT 0',
      discount_amount: 'NUMERIC DEFAULT 0',
      items: 'JSONB DEFAULT \'[]\'',
      payment_methods: 'JSONB DEFAULT \'[]\'',
      payment_details: "JSONB DEFAULT '{}'",
      cgv: 'TEXT',
      cgv_type: "VARCHAR(10) DEFAULT 'text'",
      cgv_pdf: 'TEXT',
      acompte_type: "VARCHAR(10) DEFAULT 'none'",
      acompte_value: 'DECIMAL(10,2) DEFAULT 0',
      acompte_amount: 'NUMERIC DEFAULT 0',
      escompte_percent: 'DECIMAL(5,2) DEFAULT 0',
      escompte_days: 'INT DEFAULT 0',
      validity_days: 'INT DEFAULT 30',
      additional_info: 'TEXT',
      additional_files: 'JSONB DEFAULT \'[]\'',
      notes: 'TEXT',
      issue_date: 'DATE DEFAULT CURRENT_DATE',
      expiry_date: 'DATE',
      sent_at: 'TIMESTAMP',
      sent_to: 'TEXT',
      sent_count: 'INT DEFAULT 0',
      signed_at: 'TIMESTAMP',
      signed_by: 'TEXT',
      signature_data: 'TEXT',
      show_logo: 'BOOLEAN DEFAULT true',
      public_token: 'VARCHAR(64)', // jeton opaque pour l'accès public au devis (jamais l'id séquentiel)
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_quotes_client_id ON quotes(client_id)',
      'CREATE INDEX IF NOT EXISTS idx_quotes_status ON quotes(status)',
      'CREATE INDEX IF NOT EXISTS idx_quotes_project_id ON quotes(project_id)',
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_quotes_public_token ON quotes(public_token) WHERE public_token IS NOT NULL'
    ]
  },

  // Table invoices
  invoices: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      invoice_number: 'VARCHAR(50) UNIQUE NOT NULL',
      title: 'TEXT',
      quote_id: 'INTEGER REFERENCES quotes(id)',
      client_id: 'INTEGER REFERENCES crm_clients(id)',
      client_name: 'TEXT',
      client_email: 'VARCHAR(255)',
      client_address: 'TEXT',
      client_siret: 'VARCHAR(14)',
      project_id: 'INTEGER REFERENCES projects(id) ON DELETE SET NULL',
      status: "VARCHAR(50) DEFAULT 'draft'",
      payment_status: "VARCHAR(50) DEFAULT 'pending'",
      amount_paid: 'NUMERIC DEFAULT 0',
      amount_remaining: 'NUMERIC DEFAULT 0',
      total_ht: 'NUMERIC DEFAULT 0',
      total_ttc: 'NUMERIC DEFAULT 0',
      tva_rate: 'DECIMAL(5,2) DEFAULT 20.00',
      tva_amount: 'NUMERIC DEFAULT 0',
      tva_applicable: 'BOOLEAN DEFAULT true',
      tva_regime: "VARCHAR(50) DEFAULT 'NORMAL'",
      discount_type: "VARCHAR(10) DEFAULT 'none'",
      discount_value: 'DECIMAL(10,2) DEFAULT 0',
      discount_amount: 'NUMERIC DEFAULT 0',
      items: 'JSONB DEFAULT \'[]\'',
      payment_methods: 'JSONB DEFAULT \'[]\'',
      payment_details: "JSONB DEFAULT '{}'",
      cgv: 'TEXT',
      cgv_type: "VARCHAR(10) DEFAULT 'text'",
      cgv_pdf: 'TEXT',
      acompte_type: "VARCHAR(10) DEFAULT 'none'",
      acompte_value: 'DECIMAL(10,2) DEFAULT 0',
      acompte_amount: 'NUMERIC DEFAULT 0',
      escompte_percent: 'DECIMAL(5,2) DEFAULT 0',
      escompte_days: 'INT DEFAULT 0',
      payment_terms_days: 'INT DEFAULT 30',
      additional_info: 'TEXT',
      additional_files: 'JSONB DEFAULT \'[]\'',
      notes: 'TEXT',
      issue_date: 'DATE DEFAULT CURRENT_DATE',
      due_date: 'DATE',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_invoices_client_id ON invoices(client_id)',
      'CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status)',
      'CREATE INDEX IF NOT EXISTS idx_invoices_payment_status ON invoices(payment_status)',
      'CREATE INDEX IF NOT EXISTS idx_invoices_project_id ON invoices(project_id)'
    ]
  },

  // Table payments (paiements des factures)
  payments: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      invoice_id: 'INTEGER REFERENCES invoices(id) ON DELETE CASCADE',
      amount: 'NUMERIC NOT NULL CHECK (amount > 0)',
      payment_date: 'DATE NOT NULL DEFAULT CURRENT_DATE',
      payment_method: 'VARCHAR(50)',
      reference: 'VARCHAR(255)',
      status: "VARCHAR(50) DEFAULT 'completed'",
      notes: 'TEXT',
      created_by: 'INTEGER',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_payments_invoice_id ON payments(invoice_id)',
      'CREATE INDEX IF NOT EXISTS idx_payments_payment_date ON payments(payment_date)',
      'CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status)'
    ]
  },

  // Table events (calendrier)
  events: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      title: 'TEXT NOT NULL',
      description: 'TEXT',
      start_datetime: 'TIMESTAMP NOT NULL',
      end_datetime: 'TIMESTAMP NOT NULL',
      all_day: 'BOOLEAN DEFAULT false',
      location: 'TEXT',
      color: 'VARCHAR(20)',
      category: 'VARCHAR(50)',
      related_to_type: 'VARCHAR(50)',
      related_to_id: 'INTEGER',
      reminder_minutes: 'INTEGER',
      recurrence_type: 'VARCHAR(20)',
      recurrence_interval: 'INTEGER',
      recurrence_end_type: 'VARCHAR(20)',
      recurrence_end_date: 'DATE',
      recurrence_count: 'INTEGER',
      recurrence_days: 'VARCHAR(50)',
      parent_event_id: 'INTEGER',
      is_deleted: 'BOOLEAN DEFAULT false',
      project_id: 'INTEGER REFERENCES projects(id) ON DELETE SET NULL',
      completion_percentage: 'INTEGER CHECK (completion_percentage >= 0 AND completion_percentage <= 100)',
      swimlane: 'VARCHAR(100)',
      timeline_color: 'VARCHAR(7)',
      is_milestone: 'BOOLEAN DEFAULT false',
      video_link: 'TEXT',
      video_provider: 'VARCHAR(20)',
      video_meeting_id: 'VARCHAR(255)',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_events_start_datetime ON events(start_datetime)',
      'CREATE INDEX IF NOT EXISTS idx_events_related ON events(related_to_type, related_to_id)',
      'CREATE INDEX IF NOT EXISTS idx_events_project_id ON events(project_id)'
    ]
  },

  // Table settings (paramètres système)
  settings: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      key: 'VARCHAR(100) UNIQUE NOT NULL',
      value: 'JSONB NOT NULL',
      description: 'TEXT',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_settings_key ON settings(key)'
    ],
    data: [
      {
        key: 'reminders_enabled',
        value: JSON.stringify(false),
        description: 'Activer/désactiver le système de relances automatiques'
      },
      {
        key: 'reminder_config',
        value: JSON.stringify({
          reminder_1_days: 7,
          reminder_2_days: 14,
          reminder_3_days: 21,
          email_subject_1: 'Rappel - Facture {invoice_number} en attente de paiement',
          email_subject_2: '2ème rappel - Facture {invoice_number} en retard',
          email_subject_3: 'Dernier rappel - Facture {invoice_number} impayée'
        }),
        description: 'Configuration des intervalles et templates de relances'
      }
    ]
  },

  // Table company_settings (paramètres de l'entreprise)
  company_settings: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      company_name: 'VARCHAR(255)',
      address: 'TEXT',
      postal_code: 'VARCHAR(20)',
      city: 'VARCHAR(100)',
      country: 'VARCHAR(100) DEFAULT \'France\'',
      siret: 'VARCHAR(14)',
      email: 'VARCHAR(255)',
      phone: 'VARCHAR(20)',
      logo_url: 'TEXT',
      email_signature: 'TEXT',
      // Paramètres SMTP
      smtp_host: 'VARCHAR(255)',
      smtp_port: 'INTEGER DEFAULT 587',
      smtp_secure: 'BOOLEAN DEFAULT false',
      smtp_user: 'VARCHAR(255)',
      smtp_pass: 'VARCHAR(255)',
      smtp_from_email: 'VARCHAR(255)',
      smtp_from_name: 'VARCHAR(255)',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [],
    data: [
      {
        id: 1,
        company_name: 'Mon Entreprise',
        country: 'France'
      }
    ]
  },

  // Table invoice_reminders (historique des relances)
  invoice_reminders: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      invoice_id: 'INTEGER REFERENCES invoices(id) ON DELETE CASCADE',
      reminder_level: 'INTEGER NOT NULL CHECK (reminder_level >= 1 AND reminder_level <= 3)',
      sent_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      email_sent_to: 'VARCHAR(255)',
      days_overdue: 'INTEGER',
      status: "VARCHAR(50) DEFAULT 'sent'",
      error_message: 'TEXT',
      notes: 'TEXT',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_invoice_reminders_invoice_id ON invoice_reminders(invoice_id)',
      'CREATE INDEX IF NOT EXISTS idx_invoice_reminders_sent_at ON invoice_reminders(sent_at)',
      'CREATE INDEX IF NOT EXISTS idx_invoice_reminders_status ON invoice_reminders(status)'
    ]
  },

  // Table video_conference_settings
  video_conference_settings: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      user_id: 'INTEGER REFERENCES users(id) ON DELETE CASCADE',
      default_provider: "VARCHAR(50) DEFAULT 'google_meet'",
      auto_generate: 'BOOLEAN DEFAULT false',
      google_meet_enabled: 'BOOLEAN DEFAULT false',
      google_calendar_id: 'VARCHAR(255)',
      zoom_enabled: 'BOOLEAN DEFAULT false',
      zoom_api_key: 'VARCHAR(255)',
      zoom_api_secret: 'VARCHAR(255)',
      zoom_user_id: 'VARCHAR(255)',
      teams_enabled: 'BOOLEAN DEFAULT false',
      teams_tenant_id: 'VARCHAR(255)',
      teams_user_id: 'VARCHAR(255)',
      default_duration: 'INTEGER DEFAULT 60',
      default_join_before_host: 'BOOLEAN DEFAULT true',
      default_waiting_room: 'BOOLEAN DEFAULT false',
      default_recording: 'BOOLEAN DEFAULT false',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_video_conference_settings_user_id ON video_conference_settings(user_id)'
    ]
  },

  // Table maintenance_contracts (contrats de maintenance WordPress)
  maintenance_contracts: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      client_id: 'INTEGER REFERENCES crm_clients(id) ON DELETE SET NULL',
      site_name: 'VARCHAR(255) NOT NULL',
      site_url: 'VARCHAR(500)',
      contract_start_date: 'DATE',
      monthly_amount: 'NUMERIC(10,2) DEFAULT 0',
      plan: 'VARCHAR(50)',
      report_frequency: "VARCHAR(20) DEFAULT 'mensuel'",
      stripe_customer_id: 'VARCHAR(255)',
      stripe_subscription_id: 'VARCHAR(255)',
      billing_day: 'INTEGER', // jour de prélèvement (1..28, borné côté service)
      billing_status: "VARCHAR(20) DEFAULT 'none'", // none/pending/active/past_due/canceling/canceled
      billing_cancel_at: 'TIMESTAMP', // fin de période prévue si résiliation programmée
      billing_pay_token: 'VARCHAR(64)', // token public du lien court de paiement (/pay/:token)
      status: "VARCHAR(50) DEFAULT 'active'", // active, paused, cancelled
      wordpress_version: 'VARCHAR(20)',
      php_version: 'VARCHAR(20)',
      hosting_provider: 'VARCHAR(100)',
      admin_url: 'VARCHAR(500)',
      pagespeed_mobile: 'INTEGER',
      pagespeed_desktop: 'INTEGER',
      last_pagespeed_date: 'DATE',
      last_backup_date: 'DATE',
      last_update_date: 'DATE',
      last_report_date: 'DATE',
      next_report_due: 'DATE',
      plugins_count: 'INTEGER DEFAULT 0',
      notes: 'TEXT',
      contrat_infos: 'JSONB',                 // champs du contrat PDF (raison sociale, représentant, devis…)
      welcome_sent_at: 'TIMESTAMP',           // mail de bienvenue (souscription confirmée) : date du dernier envoi
      welcome_sent_to: 'VARCHAR(255)',        // et adresse
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_maintenance_contracts_client_id ON maintenance_contracts(client_id)',
      'CREATE INDEX IF NOT EXISTS idx_maintenance_contracts_status ON maintenance_contracts(status)',
      'CREATE INDEX IF NOT EXISTS idx_maintenance_contracts_next_report ON maintenance_contracts(next_report_due)'
    ]
  },

  // Table subscriptions (abonnements libres : facturation récurrente Stripe)
  // Note : 'interval' est un mot réservé PostgreSQL -> colonne nommée billing_interval.
  subscriptions: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      client_id: 'INTEGER REFERENCES crm_clients(id) ON DELETE SET NULL',
      label: 'VARCHAR(255) NOT NULL',
      amount_eur: 'NUMERIC(10,2) DEFAULT 0', // montant en euros
      billing_interval: "VARCHAR(10) DEFAULT 'month'", // 'month' | 'year' (exposé 'interval' dans l'API)
      interval_count: 'INTEGER DEFAULT 1', // tous les N mois/ans
      stripe_customer_id: 'VARCHAR(255)',
      stripe_subscription_id: 'VARCHAR(255)',
      billing_pay_token: 'VARCHAR(64)', // token public du lien court de paiement
      billing_status: "VARCHAR(20) DEFAULT 'none'", // none/pending/active/past_due/canceling/canceled
      billing_cancel_at: 'TIMESTAMP', // fin de période prévue si résiliation programmée
      cond_intro: 'TEXT', // conditions PDF : intro
      cond_included: 'TEXT', // conditions PDF : lignes incluses (une par ligne)
      cond_excluded: 'TEXT', // conditions PDF : lignes exclues (une par ligne)
      cond_modalites: 'TEXT', // conditions PDF : modalités (Clé : valeur par ligne)
      link_sent_at: 'TIMESTAMP', // date du dernier envoi du lien de paiement par email
      link_sent_to: 'VARCHAR(255)', // adresse à laquelle le lien a été envoyé
      welcome_sent_at: 'TIMESTAMP', // mail de bienvenue (souscription confirmée) : date du dernier envoi
      welcome_sent_to: 'VARCHAR(255)', // et adresse
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_subscriptions_client_id ON subscriptions(client_id)',
      'CREATE INDEX IF NOT EXISTS idx_subscriptions_status ON subscriptions(billing_status)',
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_pay_token ON subscriptions(billing_pay_token)'
    ]
  },

  // Table maintenance_reports (rapports de maintenance envoyés aux clients)
  maintenance_reports: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      project_id: 'INTEGER REFERENCES projects(id) ON DELETE CASCADE', // nullable : rapport de contrat sans projet lié
      maintenance_contract_id: 'INTEGER REFERENCES maintenance_contracts(id) ON DELETE CASCADE',
      client_id: 'INTEGER REFERENCES crm_clients(id) ON DELETE SET NULL',
      period_start: 'DATE NOT NULL',
      period_end: 'DATE NOT NULL',
      interventions_count: 'INTEGER DEFAULT 0',
      total_duration_minutes: 'INTEGER DEFAULT 0',
      report_data: 'JSONB', // Contenu du rapport (interventions, stats, etc.)
      status: "VARCHAR(50) DEFAULT 'draft'", // draft, sent, viewed
      sent_at: 'TIMESTAMP',
      sent_to: 'VARCHAR(255)',
      viewed_at: 'TIMESTAMP',
      notes: 'TEXT',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_maintenance_reports_project_id ON maintenance_reports(project_id)',
      'CREATE INDEX IF NOT EXISTS idx_maintenance_reports_contract_id ON maintenance_reports(maintenance_contract_id)',
      'CREATE INDEX IF NOT EXISTS idx_maintenance_reports_client_id ON maintenance_reports(client_id)',
      'CREATE INDEX IF NOT EXISTS idx_maintenance_reports_status ON maintenance_reports(status)',
      'CREATE INDEX IF NOT EXISTS idx_maintenance_reports_period ON maintenance_reports(period_start, period_end)'
    ]
  },

  // Table interventions (suivi des interventions de maintenance)
  interventions: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      project_id: 'INTEGER REFERENCES projects(id) ON DELETE CASCADE',
      maintenance_contract_id: 'INTEGER REFERENCES maintenance_contracts(id) ON DELETE CASCADE',
      title: 'TEXT NOT NULL',
      description: 'TEXT',
      type: "VARCHAR(50) DEFAULT 'maintenance'", // maintenance, update, backup, security, support, other
      status: "VARCHAR(50) DEFAULT 'planned'", // planned, in_progress, completed, cancelled
      priority: "VARCHAR(20) DEFAULT 'normal'", // low, normal, high, urgent
      scheduled_date: 'TIMESTAMP',
      completed_date: 'TIMESTAMP',
      duration_minutes: 'INTEGER',
      technician: 'VARCHAR(255)',
      notes: 'TEXT',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_interventions_project_id ON interventions(project_id)',
      'CREATE INDEX IF NOT EXISTS idx_interventions_contract_id ON interventions(maintenance_contract_id)',
      'CREATE INDEX IF NOT EXISTS idx_interventions_status ON interventions(status)',
      'CREATE INDEX IF NOT EXISTS idx_interventions_scheduled_date ON interventions(scheduled_date)',
      'CREATE INDEX IF NOT EXISTS idx_interventions_type ON interventions(type)'
    ]
  },

  // Table review_requests
  review_requests: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      client_id: 'INTEGER REFERENCES crm_clients(id) ON DELETE CASCADE',
      contact_name: 'VARCHAR(255)',
      contact_email: 'VARCHAR(255) NOT NULL',
      platforms: 'TEXT[]', // ['google', 'facebook', 'instagram']
      email_subject: 'TEXT NOT NULL',
      email_body: 'TEXT NOT NULL',
      sent_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      status: "VARCHAR(50) DEFAULT 'sent'", // 'sent', 'opened', 'clicked', 'reviewed'
      google_url: 'TEXT',
      facebook_url: 'TEXT',
      instagram_url: 'TEXT',
      notes: 'TEXT',
      user_id: 'INTEGER REFERENCES users(id)',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_review_requests_client_id ON review_requests(client_id)',
      'CREATE INDEX IF NOT EXISTS idx_review_requests_user_id ON review_requests(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_review_requests_status ON review_requests(status)',
      'CREATE INDEX IF NOT EXISTS idx_review_requests_sent_at ON review_requests(sent_at)'
    ]
  },

  // Table scheduled_emails (emails programmés en différé)
  scheduled_emails: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      // Destinataire
      to_email: 'VARCHAR(255) NOT NULL',
      to_name: 'VARCHAR(255)',
      cc_email: 'VARCHAR(255)',
      bcc_email: 'VARCHAR(255)',
      // Contenu
      subject: 'TEXT NOT NULL',
      body_html: 'TEXT NOT NULL',
      body_text: 'TEXT',
      // Pièces jointes (JSON array: [{filename, path, content_type}])
      attachments: 'JSONB DEFAULT \'[]\'',
      // Expéditeur : 'pro' (SMTP serveur) ou 'gmail' (Gmail perso). Défaut pro.
      from_account: "VARCHAR(10) DEFAULT 'pro'",
      // Programmation
      scheduled_at: 'TIMESTAMP NOT NULL',
      timezone: "VARCHAR(50) DEFAULT 'Europe/Paris'",
      // Statut
      status: "VARCHAR(50) DEFAULT 'pending'", // pending, sent, failed, cancelled
      sent_at: 'TIMESTAMP',
      error_message: 'TEXT',
      retry_count: 'INTEGER DEFAULT 0',
      max_retries: 'INTEGER DEFAULT 3',
      // Contexte (pour pouvoir retrouver l'origine de l'email)
      email_type: 'VARCHAR(50)', // quote, invoice, maintenance_report, reminder, custom
      related_type: 'VARCHAR(50)', // client, quote, invoice, project, maintenance_contract
      related_id: 'INTEGER',
      // Métadonnées
      created_by: 'INTEGER REFERENCES users(id)',
      notes: 'TEXT',
      // Campagne de prospection (null pour les autres envois programmés)
      campaign_id: 'INTEGER',
      campaign_item_id: 'INTEGER',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_scheduled_emails_status ON scheduled_emails(status)',
      'CREATE INDEX IF NOT EXISTS idx_scheduled_emails_campaign ON scheduled_emails(campaign_id)',
      'CREATE INDEX IF NOT EXISTS idx_scheduled_emails_scheduled_at ON scheduled_emails(scheduled_at)',
      'CREATE INDEX IF NOT EXISTS idx_scheduled_emails_related ON scheduled_emails(related_type, related_id)',
      'CREATE INDEX IF NOT EXISTS idx_scheduled_emails_pending ON scheduled_emails(status, scheduled_at) WHERE status = \'pending\''
    ]
  },

  // Modèles d'email (éditables/supprimables dans Réglages)
  email_templates: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      name: 'VARCHAR(255) NOT NULL',
      category: "VARCHAR(20) DEFAULT 'autre'", // contact|relance|cloture|interesse|presta|woo|autre
      subject: 'TEXT',
      body: 'TEXT',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: []
  },

  // Signatures d'email (une par défaut)
  email_signatures: {
    columns: {
      id: 'SERIAL PRIMARY KEY',
      name: 'VARCHAR(255) NOT NULL',
      content: 'TEXT',
      is_default: 'BOOLEAN DEFAULT FALSE',
      created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: []
  },

  // Table stripe_webhook_events (idempotence des webhooks Stripe : un event traité une seule fois)
  stripe_webhook_events: {
    columns: {
      event_id: 'TEXT PRIMARY KEY',
      type: 'TEXT',
      received_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
    },
    indexes: []
  }
};

/**
 * Vérifie et crée une table si elle n'existe pas
 */
async function ensureTable(client, tableName, schema) {
  console.log(`\n📋 Vérification table ${tableName}...`);

  // Vérifier si la table existe
  const tableExists = await client.query(`
    SELECT EXISTS (
      SELECT FROM information_schema.tables
      WHERE table_schema = 'public'
      AND table_name = $1
    );
  `, [tableName]);

  if (!tableExists.rows[0].exists) {
    // Créer la table avec toutes les colonnes
    console.log(`  → Table ${tableName} n'existe pas, création...`);

    const columns = Object.entries(schema.columns)
      .map(([name, definition]) => `${name} ${definition}`)
      .join(',\n      ');

    await client.query(`CREATE TABLE ${tableName} (${columns});`);
    console.log(`  ✓ Table ${tableName} créée`);
  } else {
    console.log(`  ✓ Table ${tableName} existe déjà`);
  }

  // Vérifier et ajouter les colonnes manquantes
  for (const [columnName, columnDef] of Object.entries(schema.columns)) {
    // Ignorer les colonnes avec PRIMARY KEY, REFERENCES, etc. dans la définition
    // car elles sont gérées à la création de la table
    if (columnDef.includes('PRIMARY KEY') || columnDef.includes('SERIAL')) {
      continue;
    }

    const columnExists = await client.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.columns
        WHERE table_name = $1
        AND column_name = $2
      );
    `, [tableName, columnName]);

    if (!columnExists.rows[0].exists) {
      console.log(`  → Ajout colonne ${columnName}...`);

      // Nettoyer la définition pour ALTER TABLE
      // Supprimer complètement les clauses REFERENCES avec leurs parenthèses et clauses ON DELETE/UPDATE
      let cleanDef = columnDef
        .replace(/REFERENCES\s+\w+\([^)]+\)(\s+ON\s+(DELETE|UPDATE)\s+\w+(\s+\w+)?)?/gi, '')
        .trim();

      // Pour les colonnes NOT NULL, on enlève NOT NULL lors de l'ajout initial
      // car la table peut avoir des données existantes
      const hasNotNull = cleanDef.includes('NOT NULL');
      let alterDef = cleanDef.replace(/NOT NULL/g, '').trim();

      try {
        await client.query(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${alterDef};`);
        console.log(`  ✓ Colonne ${columnName} ajoutée`);

        // Si la colonne a DEFAULT, mettre à jour les lignes existantes NULL
        if (alterDef.includes('DEFAULT')) {
          const defaultMatch = alterDef.match(/DEFAULT\s+([^,\s]+(?:\s+'[^']*')?)/i);
          if (defaultMatch) {
            const defaultValue = defaultMatch[1];
            await client.query(`UPDATE ${tableName} SET ${columnName} = ${defaultValue} WHERE ${columnName} IS NULL;`);
            console.log(`  ✓ Valeurs par défaut appliquées pour ${columnName}`);
          }
        }

        // Ajouter NOT NULL après si c'était dans la définition originale
        if (hasNotNull) {
          try {
            await client.query(`ALTER TABLE ${tableName} ALTER COLUMN ${columnName} SET NOT NULL;`);
            console.log(`  ✓ Contrainte NOT NULL ajoutée pour ${columnName}`);
          } catch (err) {
            console.log(`  ⚠ Impossible d'ajouter NOT NULL pour ${columnName}: ${err.message}`);
          }
        }
      } catch (err) {
        console.log(`  ⚠ Colonne ${columnName} : ${err.message}`);
      }
    }
  }

  // Créer les index
  if (schema.indexes && schema.indexes.length > 0) {
    for (const indexQuery of schema.indexes) {
      try {
        await client.query(indexQuery);
      } catch (err) {
        // Ignorer les erreurs d'index (déjà existant, etc.)
      }
    }
    console.log(`  ✓ Index vérifiés`);
  }
}

/**
 * Insère les données de référence si elles n'existent pas
 */
async function ensureReferenceData(client, tableName, data) {
  if (!data || data.length === 0) return;

  console.log(`\n📊 Vérification données de référence ${tableName}...`);

  for (const row of data) {
    const columns = Object.keys(row);
    const values = Object.values(row);
    const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');

    // Déterminer la colonne unique pour le ON CONFLICT
    let uniqueColumn;
    if (tableName === 'settings') {
      uniqueColumn = 'key';
    } else if (tableName === 'company_settings') {
      uniqueColumn = 'id';
    } else {
      uniqueColumn = 'code';
    }

    const query = `
      INSERT INTO ${tableName} (${columns.join(', ')})
      VALUES (${placeholders})
      ON CONFLICT (${uniqueColumn}) DO NOTHING;
    `;

    await client.query(query, values);
  }

  console.log(`  ✓ Données de référence ${tableName} insérées`);
}

/**
 * Insère les régimes de TVA complets
 */
async function ensureTvaRegimes(client) {
  console.log(`\n📊 Vérification régimes de TVA...`);

  const regimes = [
    { code: 'NORMAL', label: 'TVA normale à 20%', category: 'taux_normal', rate: 20.00, article_cgi: 'Article 278 du CGI', description: 'Taux normal de TVA applicable à la plupart des biens et services', calcul_type: 'normal', ordre: 1 },
    { code: 'INTERMEDIAIRE', label: 'TVA intermédiaire à 10%', category: 'taux_reduit', rate: 10.00, article_cgi: 'Article 278 bis du CGI', description: 'Restauration, travaux de rénovation, transport de voyageurs, etc.', calcul_type: 'normal', ordre: 2 },
    { code: 'REDUIT', label: 'TVA réduite à 5,5%', category: 'taux_reduit', rate: 5.50, article_cgi: 'Article 278-0 bis du CGI', description: 'Produits alimentaires, abonnements gaz/électricité, livres, etc.', calcul_type: 'normal', ordre: 3 },
    { code: 'SUPER_REDUIT', label: 'TVA super réduite à 2,1%', category: 'taux_reduit', rate: 2.10, article_cgi: 'Article 281 quater du CGI', description: 'Médicaments remboursables, publications de presse, certains spectacles', calcul_type: 'normal', ordre: 4 },
    { code: 'NON_APPLICABLE_293B', label: 'TVA non applicable, art. 293 B du CGI', category: 'non_application', rate: 0.00, article_cgi: 'Article 293 B du CGI', description: 'Franchise en base de TVA (micro-entreprise, CA < seuils)', mention_legale: 'TVA non applicable, art. 293 B du CGI', calcul_type: 'non_applicable', ordre: 10 }
  ];

  for (const regime of regimes) {
    await client.query(`
      INSERT INTO tva_regimes (code, label, category, rate, article_cgi, description, mention_legale, calcul_type, ordre, active)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true)
      ON CONFLICT (code) DO UPDATE SET
        label = EXCLUDED.label,
        category = EXCLUDED.category,
        rate = EXCLUDED.rate,
        article_cgi = EXCLUDED.article_cgi,
        description = EXCLUDED.description,
        mention_legale = EXCLUDED.mention_legale,
        calcul_type = EXCLUDED.calcul_type,
        ordre = EXCLUDED.ordre;
    `, [
      regime.code,
      regime.label,
      regime.category,
      regime.rate,
      regime.article_cgi,
      regime.description,
      regime.mention_legale || null,
      regime.calcul_type,
      regime.ordre
    ]);
  }

  console.log(`  ✓ ${regimes.length} régimes de TVA insérés/mis à jour`);
}

/**
 * Supprime la contrainte de clé étrangère sur projects.lead_id si elle existe
 * Cette contrainte n'est pas nécessaire car lead_id est une référence optionnelle
 * et on veut pouvoir supprimer les leads sans casser les projets
 */
async function dropLeadIdForeignKey(client) {
  console.log('\n🔧 Vérification de la contrainte FK sur projects.lead_id...');

  try {
    // Vérifier si la contrainte existe
    const result = await client.query(`
      SELECT constraint_name
      FROM information_schema.table_constraints
      WHERE table_name = 'projects'
        AND constraint_type = 'FOREIGN KEY'
        AND constraint_name LIKE '%lead_id%';
    `);

    if (result.rows.length > 0) {
      const constraintName = result.rows[0].constraint_name;
      console.log(`  → Suppression de la contrainte ${constraintName}...`);

      await client.query(`ALTER TABLE projects DROP CONSTRAINT IF EXISTS ${constraintName};`);
      console.log(`  ✓ Contrainte ${constraintName} supprimée`);
    } else {
      console.log(`  ✓ Aucune contrainte FK sur lead_id (OK)`);
    }
  } catch (error) {
    console.warn(`  ⚠ Impossible de supprimer la contrainte FK: ${error.message}`);
    // Ne pas bloquer l'initialisation
  }
}

/**
 * Migration idempotente : colonnes Stripe pour l'idempotence des webhooks maintenance.
 * - projects.stripe_subscription_id : identifie l'abonnement Stripe ayant cree le projet
 * - revenues.stripe_invoice_id      : identifie la facture Stripe ayant cree le revenu
 * - index UNIQUE PARTIEL sur revenues(stripe_invoice_id) : empeche les doublons de revenus
 *   pour une meme facture Stripe, sans bloquer les revenus sans Stripe (NULL autorises en double).
 */
async function ensureStripeIdempotencyColumns(client) {
  console.log('\n🔧 Vérification colonnes Stripe (idempotence webhooks)...');
  await client.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT;');
  await client.query('ALTER TABLE revenues ADD COLUMN IF NOT EXISTS stripe_invoice_id TEXT;');
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_revenues_stripe_invoice_id
    ON revenues(stripe_invoice_id)
    WHERE stripe_invoice_id IS NOT NULL;
  `);
  console.log('  ✓ Colonnes/index Stripe vérifiés');
}

/**
 * Migration idempotente : un rapport de maintenance peut etre lie a un contrat seul
 * (cree manuellement, sans projet). On relache le NOT NULL historique sur project_id.
 * DROP NOT NULL est idempotent (no-op si la colonne est deja nullable).
 */
/**
 * Seed des 6 modèles d'email par défaut (uniquement si la table est vide ;
 * ils restent éditables/supprimables ensuite).
 */
// Modèles d'email de prospection (menu « Modèle » de la fiche prospect). Mêmes règles que les
// générateurs (lot 3) : le prospect d'abord (son site ou un constat), une phrase de portée, une
// seule question. Aucune présentation : PixFeed est dans la signature ajoutée à l'envoi.
// Jamais d'alerte, de « simple oui », de « je n'insiste pas », jamais d'annonce d'appel.
const QUESTION_ACCOMPAGNEMENT = "Est-ce que vous gérez cette partie technique vous-même, ou est-ce que vous vous faites accompagner ?";
const EMAIL_TEMPLATE_SEED = [
  ['Premier contact', 'contact', 'Un point relevé sur {site}',
`{prenom},

{constat}

{portee}

Est-ce un point que vous aviez déjà repéré ?

Bonne journée,`],
  ['Relance', 'relance', 'Re: Un point relevé sur {site}',
`{prenom},

Je me permets de revenir vers vous au sujet du point relevé sur {site}.

Si le sujet n'est pas d'actualité, aucun souci. Sinon, je reste disponible pour en parler.`],
  ['Clôture', 'cloture', 'Dernier message de ma part',
`{prenom},

Sans retour de votre part, je ne vous solliciterai pas davantage.

Si vous avez un jour besoin d'un développeur pour {plateforme} (mise à jour, incident, refonte, migration), mes coordonnées restent valables.

Bonne continuation.`],
  ['Intéressé', 'interesse', 'Suite à votre retour',
`{prenom},

Merci pour votre retour. Pour cerner vos besoins sur {site}, un échange de quinze à vingt minutes suffit.

Indiquez-moi le créneau qui vous convient, je m'adapte.

À bientôt,`],
  ['PrestaShop', 'presta', 'Votre boutique PrestaShop',
`{prenom},

J'ai découvert votre boutique en ligne {site}, qui fonctionne sous PrestaShop.

Les versions 1.6 et 1.7 ne reçoivent plus de mises à jour de l'éditeur, ce qui complique avec le temps la sécurité et la compatibilité des modules.

${QUESTION_ACCOMPAGNEMENT}

Bonne journée,`],
  ['WooCommerce', 'woo', 'Votre boutique WooCommerce',
`{prenom},

J'ai découvert votre boutique en ligne {site}, qui fonctionne sous WooCommerce.

Sur ce type de boutique, ce sont le plus souvent WordPress et les extensions laissés sans mise à jour qui finissent par poser problème.

${QUESTION_ACCOMPAGNEMENT}

Bonne journée,`]
];
// Anciens textes des modèles d'origine : remplacés SEULEMENT s'ils n'ont jamais été modifiés
// (corps strictement identique au seed d'origine). Un modèle retouché à la main est conservé.
const EMAIL_TEMPLATE_SEED_V1 = {
  'Premier contact': `{prenom},

En parcourant {site}, j'ai remarqué {constat} — rien de dramatique, mais le genre de détail qui peut faire fuir un visiteur (ou pénaliser votre référencement) sans qu'on s'en rende compte.

Développeur freelance spécialisé {plateforme}, c'est précisément le type de choses que je corrige au quotidien.

Si ça vous parle, je vous envoie le détail de ce que j'ai repéré et comment le régler. Un mot de votre part et c'est parti.`,
  'Relance': `{prenom},

Je reviens vers vous au sujet de ce que j'avais repéré sur {site}.

Ce sont des points rapides à corriger, et qui vous font sûrement perdre quelques visiteurs au passage. Si vous voulez le détail, un simple « oui » suffit — je vous envoie tout.`,
  'Clôture': `{prenom},

Sans retour, je ne vais pas vous encombrer davantage.

Si un jour vous avez besoin d'un développeur de confiance sur {plateforme} — bug, mise à jour, refonte, migration — gardez mon contact, ce sera avec plaisir.

Bonne continuation à {site} !`,
  'Intéressé': `{prenom},

Content que ça vous parle ! Pour bien cerner vos besoins sur {site}, le plus simple est un court échange de 15-20 min.

Dites-moi le créneau qui vous arrange, je m'adapte.

À très vite,`,
  'PrestaShop': `{prenom},

Beaucoup de boutiques PrestaShop tournent encore sous 1.6 ou 1.7, des versions qui ne sont plus maintenues : failles de sécurité, modules qui cassent, incompatibilité PHP.

Développeur freelance spécialisé PrestaShop (jusqu'à la 8.x), je gère ces migrations sans perte de données ni de référencement.

Je peux vérifier où en est {site} et vous dire s'il y a un risque, sans engagement. Ça vous intéresse ?`,
  'WooCommerce': `{prenom},

Sur {site}, comme sur beaucoup de boutiques WooCommerce, ce sont souvent les extensions et WordPress laissés sans mises à jour qui posent problème : failles de sécurité, conflits, lenteurs.

Développeur freelance spécialisé WooCommerce, je m'occupe de la maintenance, de la sécurité et des performances de ce type de boutique.

Je peux regarder où en est {site} et vous faire un retour, sans engagement. Ça vous intéresse ?`
};

// Version 2 (présentation « Je suis…, développeur web indépendant… »), remplacée au lot 3.
const PRESENTATION_V2 = "Je suis {expediteur}, développeur web indépendant et je dirige {entreprise}, spécialisé dans la maintenance et le dépannage de sites professionnels.";
const EMAIL_TEMPLATE_SEED_V2 = {
  'Premier contact': `{prenom},

${PRESENTATION_V2}

En consultant {site}, j'ai relevé un point à vous signaler : {constat}.

J'interviens notamment sur la maintenance des sites {plateforme} : mises à jour, sauvegardes, sécurité et résolution d'incidents techniques.

Je souhaitais savoir si vous disposez déjà d'un prestataire pour assurer ce suivi, ou si un accompagnement ponctuel ou régulier pourrait vous être utile.`,
  'PrestaShop': `{prenom},

${PRESENTATION_V2}

Les boutiques PrestaShop en version 1.6 ou 1.7 ne reçoivent plus de mises à jour de l'éditeur, ce qui complique la sécurité et la compatibilité des modules avec le temps.

Je peux vérifier où en est {site} et vous dire ce que cela implique, sans engagement.

Est-ce un sujet pour lequel vous disposez déjà d'un prestataire ?`,
  'WooCommerce': `{prenom},

${PRESENTATION_V2}

Sur une boutique WooCommerce, ce sont le plus souvent WordPress et les extensions laissés sans mise à jour qui finissent par poser problème.

Je peux regarder où en est {site} et vous faire un retour, sans engagement.

Est-ce un sujet pour lequel vous disposez déjà d'un prestataire ?`
};
async function ensureEmailTemplatesTone(client) {
  let n = 0;
  for (const [name, , subject, body] of EMAIL_TEMPLATE_SEED) {
    for (const version of [EMAIL_TEMPLATE_SEED_V1, EMAIL_TEMPLATE_SEED_V2]) {
      const old = version[name];
      if (!old || old === body) continue;
      const r = await client.query('UPDATE email_templates SET subject = $1, body = $2 WHERE name = $3 AND body = $4', [subject, body, name, old]).catch(() => ({ rowCount: 0 }));
      n += r.rowCount || 0;
    }
  }
  if (n) console.log(`  ✓ Modèles d'email : ${n} texte(s) d'origine mis à jour (les modèles retouchés à la main sont conservés)`);
}

// Phrase d'opt-out retirée du corps des modèles (demande du 22/10/2026) : le lien de désinscription
// reste ajouté au pied de chaque email de prospection à l'envoi (optout.js). Idempotent.
async function ensureEmailTemplatesNoOptoutSentence(client) {
  const phrase = "Si vous ne souhaitez plus être contacté, n'hésitez pas à me le signaler.";
  const r = await client.query(
    `UPDATE email_templates SET body = regexp_replace(body, $1, '', 'g') WHERE body LIKE $2`,
    ['\n{0,2}' + phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), `%${phrase}%`]
  ).catch(() => ({ rowCount: 0 }));
  if (r.rowCount) console.log(`  ✓ Modèles d'email : phrase d'opt-out retirée de ${r.rowCount} modèle(s)`);
}

async function ensureEmailTemplatesSeed(client) {
  const { rows } = await client.query('SELECT COUNT(*)::int AS n FROM email_templates');
  if (rows[0].n > 0) return;
  console.log('\n🔧 Seed des modèles d\'email par défaut...');
  const T = EMAIL_TEMPLATE_SEED;
  for (const [name, category, subject, body] of T) {
    await client.query(
      'INSERT INTO email_templates (name, category, subject, body) VALUES ($1, $2, $3, $4)',
      [name, category, subject, body]
    );
  }
  console.log('  ✓ 6 modèles d\'email seedés');
}

/**
 * Seed d'une signature par défaut (si aucune). Reprend company_settings.email_signature
 * si présente, et ajoute une ligne de désinscription.
 */
async function ensureEmailSignatureSeed(client) {
  const { rows } = await client.query('SELECT COUNT(*)::int AS n FROM email_signatures');
  if (rows[0].n > 0) return;
  console.log('\n🔧 Seed signature email par défaut...');
  let base = '';
  try {
    const cs = await client.query('SELECT email_signature FROM company_settings LIMIT 1');
    base = (cs.rows[0] && cs.rows[0].email_signature) || '';
  } catch (e) { /* table absente : on ignore */ }
  const content = base || '<p style="margin:0;">Marc Gueffie — Pixfeed</p>';
  await client.query(
    'INSERT INTO email_signatures (name, content, is_default) VALUES ($1, $2, TRUE)',
    ['Signature par défaut', content]
  );
  console.log('  ✓ Signature par défaut seedée');
}

/**
 * Migration idempotente : retire l'ancienne ligne de désinscription (« ... STOP ... »)
 * des signatures déjà enregistrées.
 */
async function ensureSignatureUnsubRemoval(client) {
  try {
    await client.query(
      "UPDATE email_signatures SET content = regexp_replace(content, '<p[^>]*>[^<]*STOP[^<]*</p>', '', 'g') WHERE content ILIKE '%STOP%'"
    );
  } catch (e) {
    console.error('  ⚠️ Nettoyage ligne désinscription signatures:', e.message);
  }
}

async function ensureMaintenanceReportConstraints(client) {
  console.log('\n🔧 Vérification contraintes maintenance_reports...');
  await client.query('ALTER TABLE maintenance_reports ALTER COLUMN project_id DROP NOT NULL;');
  console.log('  ✓ project_id nullable (rapports de contrat sans projet)');
}

/**
 * Migration idempotente : colonnes de facturation Stripe SEPA sur maintenance_contracts.
 * - stripe_customer_id / stripe_subscription_id : liens Stripe
 * - billing_day : jour de prélèvement (1..28, borné côté service)
 * - billing_status : none/pending/active/past_due/canceled
 */
async function ensureMaintenanceBillingColumns(client) {
  console.log('\n🔧 Vérification colonnes facturation maintenance (Stripe SEPA)...');
  await client.query('ALTER TABLE maintenance_contracts ADD COLUMN IF NOT EXISTS stripe_customer_id VARCHAR(255);');
  await client.query('ALTER TABLE maintenance_contracts ADD COLUMN IF NOT EXISTS stripe_subscription_id VARCHAR(255);');
  await client.query('ALTER TABLE maintenance_contracts ADD COLUMN IF NOT EXISTS billing_day INTEGER;');
  await client.query("ALTER TABLE maintenance_contracts ADD COLUMN IF NOT EXISTS billing_status VARCHAR(20) DEFAULT 'none';");
  await client.query('ALTER TABLE maintenance_contracts ADD COLUMN IF NOT EXISTS billing_cancel_at TIMESTAMP;');
  await client.query('ALTER TABLE maintenance_contracts ADD COLUMN IF NOT EXISTS billing_pay_token VARCHAR(64);');
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_maintenance_contracts_billing_pay_token ON maintenance_contracts(billing_pay_token);');
  console.log('  ✓ Colonnes facturation maintenance vérifiées');
}

/**
 * Migration idempotente : colonnes de facturation Stripe sur la table subscriptions
 * (abonnements libres). 'interval' réservé -> colonne billing_interval.
 */
async function ensureSubscriptionColumns(client) {
  console.log('\n🔧 Vérification colonnes abonnements (Stripe)...');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS client_id INTEGER;');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS label VARCHAR(255);');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS amount_eur NUMERIC(10,2) DEFAULT 0;');
  await client.query("ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_interval VARCHAR(10) DEFAULT 'month';");
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS interval_count INTEGER DEFAULT 1;');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS stripe_customer_id VARCHAR(255);');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS stripe_subscription_id VARCHAR(255);');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_pay_token VARCHAR(64);');
  await client.query("ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_status VARCHAR(20) DEFAULT 'none';");
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_cancel_at TIMESTAMP;');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cond_intro TEXT;');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cond_included TEXT;');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cond_excluded TEXT;');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cond_modalites TEXT;');
  // Date du premier prélèvement (optionnelle) : le mandat est signé tout de suite, Stripe
  // ne facture qu'à cette date puis à chaque date anniversaire (billing_cycle_anchor).
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS first_billing_date DATE;');
  // Mail de bienvenue envoyé à la souscription (automatique, ou renvoyé depuis la fiche)
  for (const t of ['subscriptions', 'maintenance_contracts']) {
    await client.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS welcome_sent_at TIMESTAMP;`);
    await client.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS welcome_sent_to VARCHAR(255);`);
  }
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_pay_token ON subscriptions(billing_pay_token);');
  console.log('  ✓ Colonnes abonnements vérifiées');
}

/**
 * Cohérence des relances (idempotent, à chaque démarrage) : une relance encore « à faire »
 * n'a plus de sens quand un échange a été loggé depuis sa date, quand une relance plus
 * récente l'a remplacée, quand le contact est classé (gagné / perdu / pas de business) ou
 * quand la fiche a été supprimée. Ces cas étaient laissés ouverts et restaient affichés dans
 * « Relances à faire » du tableau de bord.
 */
async function ensureFollowupsCoherence(client) {
  const closed = [];
  const run = async (label, sql) => {
    try {
      const r = await client.query(sql);
      if (r.rowCount) closed.push(`${label} : ${r.rowCount}`);
    } catch (e) {
      if (e.code !== '42P01' && e.code !== '42703') console.error(`[AutoInit] relances (${label}) :`, e.message);
    }
  };
  // 1. Un échange loggé à la date de la relance ou après.
  await run('échange depuis', `
    UPDATE interactions i SET followup_done = TRUE
    WHERE i.followup_done = FALSE AND i.next_followup_date IS NOT NULL
      AND EXISTS (SELECT 1 FROM interactions j
                  WHERE j.contact_type = i.contact_type AND j.contact_id = i.contact_id AND j.id <> i.id
                    AND j.created_at > i.created_at AND j.date::date >= i.next_followup_date)`);
  // 2. Une relance manuelle remplacée par une relance programmée plus récemment.
  await run('remplacée', `
    UPDATE interactions i SET followup_done = TRUE
    WHERE i.followup_done = FALSE AND i.next_followup_date IS NOT NULL AND i.relance_step IS NULL
      AND EXISTS (SELECT 1 FROM interactions j
                  WHERE j.contact_type = i.contact_type AND j.contact_id = i.contact_id AND j.id <> i.id
                    AND j.created_at > i.created_at AND j.next_followup_date IS NOT NULL)`);
  // 3. Contact classé : gagné, perdu, pas de business.
  await run('contact classé', `
    UPDATE interactions i SET followup_done = TRUE
    WHERE i.followup_done = FALSE AND i.next_followup_date IS NOT NULL
      AND ((i.contact_type = 'lead'   AND EXISTS (SELECT 1 FROM leads l       WHERE l.id = i.contact_id AND l.relation_status IN ('gagne', 'perdu', 'pas_business')))
        OR (i.contact_type = 'client' AND EXISTS (SELECT 1 FROM crm_clients c WHERE c.id = i.contact_id AND c.relation_status IN ('gagne', 'perdu', 'pas_business'))))`);
  // 4. Fiche supprimée.
  await run('fiche supprimée', `
    UPDATE interactions i SET followup_done = TRUE
    WHERE i.followup_done = FALSE AND i.next_followup_date IS NOT NULL
      AND ((i.contact_type = 'lead'   AND NOT EXISTS (SELECT 1 FROM leads l       WHERE l.id = i.contact_id))
        OR (i.contact_type = 'client' AND NOT EXISTS (SELECT 1 FROM crm_clients c WHERE c.id = i.contact_id)))`);
  if (closed.length) console.log(`  ✓ Relances fantômes closes (${closed.join(', ')})`);
}

/**
 * Migration idempotente : table interactions (suivi des prises de contact, leads + clients).
 */
async function ensureInteractionsColumns(client) {
  console.log('\n🔧 Vérification colonnes interactions (suivi des contacts)...');
  await client.query("ALTER TABLE interactions ADD COLUMN IF NOT EXISTS contact_type VARCHAR(10) NOT NULL DEFAULT 'client';");
  await client.query('ALTER TABLE interactions ADD COLUMN IF NOT EXISTS contact_id INTEGER;');
  await client.query("ALTER TABLE interactions ADD COLUMN IF NOT EXISTS type VARCHAR(20) NOT NULL DEFAULT 'note';");
  await client.query('ALTER TABLE interactions ADD COLUMN IF NOT EXISTS reached VARCHAR(20);');
  await client.query('ALTER TABLE interactions ADD COLUMN IF NOT EXISTS date TIMESTAMP DEFAULT CURRENT_TIMESTAMP;');
  await client.query('ALTER TABLE interactions ADD COLUMN IF NOT EXISTS notes TEXT;');
  await client.query('ALTER TABLE interactions ADD COLUMN IF NOT EXISTS result TEXT;');
  await client.query('ALTER TABLE interactions ADD COLUMN IF NOT EXISTS relation_status VARCHAR(20);');
  await client.query('ALTER TABLE interactions ADD COLUMN IF NOT EXISTS next_followup_date DATE;');
  await client.query('ALTER TABLE interactions ADD COLUMN IF NOT EXISTS next_followup_channel VARCHAR(20);');
  await client.query('ALTER TABLE interactions ADD COLUMN IF NOT EXISTS followup_done BOOLEAN DEFAULT FALSE;');
  await client.query('CREATE INDEX IF NOT EXISTS idx_interactions_contact ON interactions(contact_type, contact_id);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_interactions_followup ON interactions(next_followup_date, followup_done);');
  // Statut de relation (suivi/prospection) sur les contacts : leads ET clients.
  await client.query("ALTER TABLE leads ADD COLUMN IF NOT EXISTS relation_status VARCHAR(20) DEFAULT 'nouveau';");
  await client.query("ALTER TABLE crm_clients ADD COLUMN IF NOT EXISTS relation_status VARCHAR(20) DEFAULT 'nouveau';");
  // Réseaux sociaux du lead (outreach multi-canal : liens cliquables vers le profil).
  await client.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS facebook_url TEXT;');
  await client.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS instagram_url TEXT;');
  // Lien vers le résultat de crawl d'origine -> permet de retrouver les données d'audit
  // riches (plateforme, SSL, mentions légales, SPF…) pour la rédaction d'email par Claude.
  await client.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS crawl_result_id INTEGER;');

  // Tracking d'ouvertures/clics des emails de prospection (pixel + redirection).
  // Une ligne par email envoyé ; alimentée à l'envoi, incrémentée par /api/track.
  await client.query(`
    CREATE TABLE IF NOT EXISTS email_tracking (
      id SERIAL PRIMARY KEY,
      token VARCHAR(64) UNIQUE NOT NULL,
      contact_type VARCHAR(10) DEFAULT 'lead',
      contact_id INTEGER,
      to_email TEXT,
      subject TEXT,
      sent_at TIMESTAMPTZ DEFAULT NOW(),
      open_count INTEGER DEFAULT 0,
      first_open_at TIMESTAMPTZ,
      last_open_at TIMESTAMPTZ,
      click_count INTEGER DEFAULT 0,
      last_click_at TIMESTAMPTZ,
      last_click_url TEXT
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_email_tracking_contact ON email_tracking(contact_type, contact_id);');
  // Lot 6 : liens de l'email (seules destinations de redirection permises) et journal des clics.
  await client.query('ALTER TABLE email_tracking ADD COLUMN IF NOT EXISTS liens JSONB;');
  // Clics comptés avant le journal (non requalifiables) : gardés tels quels, les nouveaux s'y ajoutent.
  await client.query('ALTER TABLE email_tracking ADD COLUMN IF NOT EXISTS clics_avant_journal INTEGER;');
  await client.query('UPDATE email_tracking SET clics_avant_journal = COALESCE(click_count, 0) WHERE clics_avant_journal IS NULL;');
  await client.query('ALTER TABLE email_tracking ALTER COLUMN clics_avant_journal SET DEFAULT 0;');
  await client.query(`
    CREATE TABLE IF NOT EXISTS email_clics (
      id SERIAL PRIMARY KEY,
      tracking_id INTEGER REFERENCES email_tracking(id) ON DELETE CASCADE,
      url TEXT,
      categorie VARCHAR(20),
      clique_le TIMESTAMPTZ DEFAULT NOW(),
      delai_s INTEGER,
      user_agent VARCHAR(300),
      automatique BOOLEAN DEFAULT FALSE,
      raison TEXT
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_email_clics_tracking ON email_clics (tracking_id, clique_le);');
  // Lot 7 : email suivi rattaché à sa campagne (entonnoir), lecture de la boîte d'envoi.
  await client.query('ALTER TABLE email_tracking ADD COLUMN IF NOT EXISTS campaign_id INTEGER;');
  // Test A/B de la question finale : réglage de la campagne, version et question d'origine par ligne.
  await client.query('ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS ab_question JSONB;');
  await client.query('ALTER TABLE campaign_items ADD COLUMN IF NOT EXISTS variante CHAR(1);');
  await client.query('ALTER TABLE campaign_items ADD COLUMN IF NOT EXISTS question_a TEXT;');
  await client.query(`
    CREATE TABLE IF NOT EXISTS boite_messages (
      id SERIAL PRIMARY KEY,
      dossier VARCHAR(100),
      uid INTEGER,
      message_id TEXT UNIQUE,
      recu_le TIMESTAMPTZ,
      de TEXT,
      adresse TEXT,
      sujet TEXT,
      extrait TEXT,
      type VARCHAR(20),
      raison TEXT,
      lead_id INTEGER,
      campaign_item_id INTEGER,
      statut VARCHAR(20),
      decide_le TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS boite_etat (
      dossier VARCHAR(100) PRIMARY KEY,
      uid_validity TEXT,
      dernier_uid BIGINT DEFAULT 0,
      releve_le TIMESTAMPTZ
    );
  `);

  // Journal CENTRAL des emails sortants. email_tracking ne couvrait que la
  // prospection, et les envois differes non rattaches a un prospect
  // n'apparaissaient nulle part une fois partis. Ici, une ligne par envoi,
  // quelle qu'en soit l'origine, avec le corps pour pouvoir relire le message.
  await client.query(`
    CREATE TABLE IF NOT EXISTS email_log (
      id SERIAL PRIMARY KEY,
      to_email TEXT,
      cc_email TEXT,
      bcc_email TEXT,
      subject TEXT,
      body_html TEXT,
      source VARCHAR(40) DEFAULT 'autre',
      from_account VARCHAR(10) DEFAULT 'pro',
      from_email TEXT,
      related_type VARCHAR(20),
      related_id INTEGER,
      tracking_token VARCHAR(64),
      attachments_count INTEGER DEFAULT 0,
      status VARCHAR(10) DEFAULT 'sent',
      error_message TEXT,
      sent_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_email_log_sent_at ON email_log(sent_at DESC);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_email_log_source ON email_log(source);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_email_log_related ON email_log(related_type, related_id);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_email_log_token ON email_log(tracking_token);');

  // Étape de la cascade de relance auto (1 = J+3, 2 = J+7). NULL = relance manuelle (hors cascade).
  await client.query('ALTER TABLE interactions ADD COLUMN IF NOT EXISTS relance_step INTEGER;');

  // Désinscription / opposition RGPD : on ne réécrit jamais à une adresse listée ici.
  await client.query(`
    CREATE TABLE IF NOT EXISTS email_optout (
      email TEXT PRIMARY KEY,
      source VARCHAR(30) DEFAULT 'lien',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  // Refus de prospection par canal (lot 4) : ne plus écrire / ne plus appeler / refus total, pour une
  // fiche ou tout un domaine d'entreprise. Jamais effacé : un retrait est daté et motivé.
  await client.query(`
    CREATE TABLE IF NOT EXISTS prospect_refus (
      id SERIAL PRIMARY KEY,
      lead_id INTEGER,
      domaine TEXT,
      canal VARCHAR(10) NOT NULL CHECK (canal IN ('email', 'appel', 'tout')),
      motif TEXT,
      source VARCHAR(30) DEFAULT 'fiche',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      retire_le TIMESTAMPTZ,
      retire_motif TEXT
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_prospect_refus_lead ON prospect_refus (lead_id) WHERE retire_le IS NULL;');
  await client.query('CREATE INDEX IF NOT EXISTS idx_prospect_refus_domaine ON prospect_refus (domaine) WHERE retire_le IS NULL;');
  // Affaires (lot 5) : plusieurs par entreprise, rattachées à un prospect et/ou à un client.
  await client.query(`
    CREATE TABLE IF NOT EXISTS affaires (
      id SERIAL PRIMARY KEY,
      lead_id INTEGER,
      client_id INTEGER,
      titre TEXT NOT NULL,
      type_besoin VARCHAR(20) NOT NULL DEFAULT 'maintenance',
      montant_ponctuel NUMERIC,
      montant_mensuel NUMERIC,
      etape VARCHAR(20) NOT NULL DEFAULT 'decouverte',
      accord VARCHAR(10),
      motif VARCHAR(30),
      motif_detail TEXT,
      recontacter_le DATE,
      prochaine_action_date DATE,
      prochaine_action_canal VARCHAR(20),
      prochaine_action_note TEXT,
      campagne_id INTEGER,
      relance_interaction_id INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      cloturee_le TIMESTAMPTZ
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_affaires_lead ON affaires (lead_id);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_affaires_client ON affaires (client_id);');
  await client.query('ALTER TABLE interactions ADD COLUMN IF NOT EXISTS affaire_id INTEGER;');
  await client.query('ALTER TABLE quotes ADD COLUMN IF NOT EXISTS affaire_id INTEGER;');
  // Liste mensuelle « à supprimer » (lot 4) : prospects sans contact depuis 3 ans, supprimés seulement
  // après validation de Marc. Les lignes supprimées ne gardent que le domaine et les dates.
  await client.query(`
    CREATE TABLE IF NOT EXISTS purge_propositions (
      id SERIAL PRIMARY KEY,
      mois CHAR(7) UNIQUE NOT NULL,
      statut VARCHAR(20) DEFAULT 'a_valider',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      calculee_le TIMESTAMPTZ,
      traitee_le TIMESTAMPTZ,
      supprimes INTEGER DEFAULT 0,
      gardes INTEGER DEFAULT 0
    );
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS purge_lignes (
      id SERIAL PRIMARY KEY,
      proposition_id INTEGER REFERENCES purge_propositions(id) ON DELETE CASCADE,
      lead_id INTEGER,
      nom TEXT,
      domaine TEXT,
      email TEXT,
      dernier_contact TIMESTAMPTZ,
      decision VARCHAR(20),
      decide_le TIMESTAMPTZ
    );
  `);
  await client.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS purge_garder_jusqu_au DATE;');
  // Lot 5 : statut unique. L'ancien statut Kanban est archivé ici par scripts/migrer-statuts.js
  // (simulation par défaut, --appliquer pour écrire) : rien n'est perdu.
  await client.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS ancien_statut_kanban VARCHAR(50);');
  await client.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS statuts_fusionnes_le TIMESTAMPTZ;');
  // Archive de l'ancien statut Kanban AVANT que la synchro ci-dessous ne le réécrive (copie seule,
  // rien n'est modifié ; une fois archivé, on n'y touche plus).
  await client.query('UPDATE leads SET ancien_statut_kanban = status WHERE ancien_statut_kanban IS NULL AND status IS NOT NULL;');
  // Le statut historique `status` suit désormais relation_status, quel que soit le code qui le modifie
  // (campagnes, refus, Suivi, conversion en client).
  await client.query(`
    CREATE OR REPLACE FUNCTION leads_status_depuis_relation() RETURNS trigger AS $$
    BEGIN
      IF NEW.relation_status IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.relation_status IS DISTINCT FROM OLD.relation_status) THEN
        NEW.status := CASE NEW.relation_status
          WHEN 'nouveau' THEN 'nouveau' WHEN 'a_contacter' THEN 'nouveau' WHEN 'contacte' THEN 'contacte'
          WHEN 'en_discussion' THEN 'contacte' WHEN 'devis_envoye' THEN 'négociation' WHEN 'gagne' THEN 'client'
          WHEN 'perdu' THEN 'perdu' WHEN 'pas_business' THEN 'pas_business' ELSE NEW.status END;
      END IF;
      IF TG_OP = 'INSERT' AND NEW.ancien_statut_kanban IS NULL THEN NEW.ancien_statut_kanban := NEW.status; END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
  `);
  await client.query('DROP TRIGGER IF EXISTS trg_leads_status_depuis_relation ON leads;');
  await client.query('CREATE TRIGGER trg_leads_status_depuis_relation BEFORE INSERT OR UPDATE OF relation_status ON leads FOR EACH ROW EXECUTE FUNCTION leads_status_depuis_relation();');
  // Plateforme (techno du site) sur les contacts, pour le filtre plateforme du cockpit Suivi.
  await client.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS platform VARCHAR(50);');
  await client.query('ALTER TABLE crm_clients ADD COLUMN IF NOT EXISTS platform VARCHAR(50);');
  // Backfill plateforme des leads issus du Crawl (plateforme rangée dans les notes).
  await client.query("UPDATE leads SET platform = trim(substring(notes from 'Plateforme\\s*:\\s*([^\\n]+)')) WHERE platform IS NULL AND notes ~ 'Plateforme\\s*:';");
  console.log('  ✓ Colonnes interactions vérifiées');
}

/**
 * Colonnes de CIBLAGE sur leads (idempotent). Avant, ville / CP / département / secteur /
 * site étaient rangés en texte libre dans les notes par les trois chemins de création
 * (crawl, import CSV, opportunités) : impossible de filtrer ou d'agréger. On crée les
 * colonnes, puis on les rétro-remplit une fois depuis les notes et depuis crawl_results.
 */
async function ensureLeadTargetingColumns(client) {
  console.log('\n🔧 Vérification colonnes de ciblage des prospects...');
  for (const [col, def] of [
    ['city', 'TEXT'], ['postal_code', 'VARCHAR(10)'], ['department', 'VARCHAR(3)'],
    ['sector', 'TEXT'], ['naf', 'VARCHAR(6)'], ['effectif', 'VARCHAR(20)'],
    ['website', 'TEXT'], ['siren', 'VARCHAR(9)'], ['site_type', 'VARCHAR(20)'],
    ['angles', 'TEXT'], // clés d'angles d'approche détectés, séparées par « | »
    ['prestataire', 'TEXT'], // agence créditée sur le site (« Réalisé par ») : prestataire en place
    ['score', 'INTEGER DEFAULT 0']
  ]) {
    await client.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS ${col} ${def};`);
  }
  await client.query('CREATE INDEX IF NOT EXISTS idx_leads_department ON leads(department);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_leads_platform ON leads(platform);');

  // Rétro-remplissage depuis les notes (formats « Ville: X », « Ville : X », « CP: 75001 »,
  // « 75001 Paris », « Département : 75 », « Secteur : X », « Site : X », « URL : X »,
  // « Raison sociale : X (SIREN 123456789) »). Ne touche que les colonnes encore vides.
  const rx = (label) => `'(?:^|\\n)\\s*${label}\\s*:\\s*([^\\n]+)'`;
  const fill = async (col, label, transform = 'trim(substring(notes from %R))') => {
    const expr = transform.replace('%R', rx(label));
    await client.query(`UPDATE leads SET ${col} = ${expr} WHERE ${col} IS NULL AND notes ~ ${rx(label)}`).catch(() => {});
  };
  await fill('platform', 'Plateforme'); // même règle que ensureInteractionsColumns, rejouée ici pour les tests isolés
  await fill('city', 'Ville');
  await fill('postal_code', 'CP');
  await fill('department', 'D[ée]partement', "left(trim(substring(notes from %R)), 3)");
  await fill('sector', 'Secteur');
  await fill('website', 'Site');
  await fill('website', 'URL');
  await client.query(`UPDATE leads SET siren = substring(notes from 'SIREN\\s*(\\d{9})') WHERE siren IS NULL AND notes ~ 'SIREN\\s*\\d{9}'`).catch(() => {});
  // « 75001 Paris » seul sur une ligne (import d'opportunités).
  await client.query(`UPDATE leads SET postal_code = substring(notes from '(?:^|\\n)\\s*(\\d{5})\\s+[A-Za-zÀ-ÿ]'),
                                         city = COALESCE(city, trim(substring(notes from '(?:^|\\n)\\s*\\d{5}\\s+([^\\n]+)')))
                      WHERE postal_code IS NULL AND notes ~ '(?:^|\\n)\\s*\\d{5}\\s+[A-Za-zÀ-ÿ]'`).catch(() => {});
  // Département déduit du code postal (Corse et DOM inclus).
  await client.query(`UPDATE leads SET department = CASE
        WHEN postal_code ~ '^9[78]\\d{3}$' THEN left(postal_code, 3)
        WHEN postal_code ~ '^20\\d{3}$' THEN CASE WHEN postal_code::int < 20200 THEN '2A' ELSE '2B' END
        WHEN postal_code ~ '^\\d{5}$' THEN left(postal_code, 2) END
      WHERE department IS NULL AND postal_code ~ '^\\d{5}$'`).catch(() => {});
  // Depuis le résultat de crawl lié : site, type, plateforme, SIRENE.
  await client.query(`UPDATE leads l SET
        website  = COALESCE(l.website, c.final_url),
        prestataire = COALESCE(l.prestataire, c.prestataire),
        site_type = COALESCE(l.site_type, c.site_type),
        platform = COALESCE(l.platform, c.platform),
        siren    = COALESCE(l.siren, c.siren),
        sector   = COALESCE(l.sector, c.naf_label),
        naf      = COALESCE(l.naf, c.naf),
        effectif = COALESCE(l.effectif, c.effectif),
        city     = COALESCE(l.city, c.ville),
        postal_code = COALESCE(l.postal_code, c.code_postal)
      FROM crawl_results c WHERE c.id = l.crawl_result_id`).catch(() => {});
  console.log('  ✓ Colonnes de ciblage vérifiées');
}

/**
 * Migration idempotente : colonnes de récurrence de la table events.
 * La table events de base (pgMigrations) ne contient AUCUNE colonne de récurrence,
 * donc createRecurringEvent échouait silencieusement (aucun événement récurrent créé,
 * ex. import JSON avec "repeat"). On ajoute les colonnes attendues par le modèle, avec
 * les bons types (recurrence_days = chaîne "1,3,5", pas JSONB).
 */
async function ensureEventRecurrenceColumns(client) {
  console.log('[AutoInit] Vérification des colonnes de récurrence de events...');
  await client.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS recurrence_type VARCHAR(20);');
  await client.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS recurrence_interval INTEGER DEFAULT 1;');
  await client.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS recurrence_end_type VARCHAR(20);');
  await client.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS recurrence_end_date TIMESTAMP;');
  await client.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS recurrence_count INTEGER;');
  await client.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS recurrence_days VARCHAR(50);');
  await client.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS parent_event_id INTEGER;');
  // Si recurrence_days a été créée en JSONB par un ancien schéma, la convertir en texte
  // (le modèle y stocke une chaîne de jours "1,3,5").
  await client.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'events' AND column_name = 'recurrence_days' AND data_type = 'jsonb'
      ) THEN
        ALTER TABLE events ALTER COLUMN recurrence_days TYPE VARCHAR(50) USING recurrence_days::text;
      END IF;
    END $$;
  `);
  // Colonnes d'exception sur events (occurrences modifiées d'une série).
  await client.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS is_exception BOOLEAN DEFAULT false;');
  await client.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS exception_date TIMESTAMP;');
  // Tables liées à la récurrence/au Gantt, requêtées au chargement du calendrier
  // (getEventExceptions) et par la timeline (dépendances) — absentes du schéma de base,
  // ce qui provoquait une 500 dès qu'un mois contenait un événement récurrent.
  await client.query(`
    CREATE TABLE IF NOT EXISTS event_exceptions (
      id SERIAL PRIMARY KEY,
      parent_event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      exception_date TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_event_exceptions_parent ON event_exceptions(parent_event_id);');
  await client.query(`
    CREATE TABLE IF NOT EXISTS event_dependencies (
      id SERIAL PRIMARY KEY,
      source_event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      target_event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      dependency_type VARCHAR(30) DEFAULT 'finish_to_start',
      lag_days INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_event_dependencies_source ON event_dependencies(source_event_id);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_event_dependencies_target ON event_dependencies(target_event_id);');
  console.log('  ✓ Colonnes de récurrence events vérifiées');
}

/**
 * Migration idempotente : colonnes "pilotage CA/MRR" sur subscriptions (additif, ne touche
 * jamais aux abonnements existants ni à leur facturation). + backfill date_fin pour les
 * abonnements déjà résiliés.
 */
async function ensureSubscriptionPilotageColumns(client) {
  console.log('[AutoInit] Vérification des colonnes pilotage de subscriptions...');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS tier VARCHAR(50);');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS stripe_price_id VARCHAR(255);');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS date_fin TIMESTAMP;');
  await client.query("ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS devise VARCHAR(3) DEFAULT 'EUR';");
  // Trace de l'envoi du lien de paiement (affichée sur la carte de l'abonnement).
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS link_sent_at TIMESTAMP;');
  await client.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS link_sent_to VARCHAR(255);');
  // Backfill date_fin pour les abonnements déjà résiliés (à partir de billing_cancel_at/updated_at).
  await client.query("UPDATE subscriptions SET date_fin = COALESCE(billing_cancel_at, updated_at) WHERE billing_status = 'canceled' AND date_fin IS NULL;");
  console.log('  ✓ Colonnes pilotage subscriptions vérifiées');
}

/**
 * Migration idempotente : table objectif_params (paramètres éditables du pilotage CA/MRR).
 * Une ligne par année. Aucune valeur en dur dans le code applicatif : tout vient d'ici.
 */
async function ensureObjectifParams(client) {
  console.log('[AutoInit] Vérification de la table objectif_params...');
  await client.query(`
    CREATE TABLE IF NOT EXISTS objectif_params (
      id SERIAL PRIMARY KEY,
      annee INTEGER UNIQUE NOT NULL,
      cible_ca_eur NUMERIC(12,2) NOT NULL DEFAULT 100800,
      cible_mrr_eur NUMERIC(12,2) NOT NULL DEFAULT 8400,
      taux_urssaf NUMERIC(5,4) NOT NULL DEFAULT 0.26,
      taux_impot_provision NUMERIC(5,4) NOT NULL DEFAULT 0.06,
      plafond_micro NUMERIC(12,2) NOT NULL DEFAULT 77700,
      seuil_tva_base NUMERIC(12,2) NOT NULL DEFAULT 37500,
      seuil_tva_majore NUMERIC(12,2) NOT NULL DEFAULT 41250,
      ponctuel_prevu NUMERIC(12,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // Seed de l'année 2027 si absente (valeurs par défaut = §10 de la spec).
  await client.query(`
    INSERT INTO objectif_params (annee)
    SELECT 2027
    WHERE NOT EXISTS (SELECT 1 FROM objectif_params WHERE annee = 2027);
  `);
  console.log('  ✓ Table objectif_params vérifiée');
}

// Listes par défaut "full-stack généraliste" (recherche + pré-filtre).
const VEILLE_MOTS_REQUIS = [
  'wordpress', 'woocommerce', 'prestashop', 'php', 'next.js', 'react', 'node.js', 'nodejs',
  'javascript', 'typescript', 'python', 'fastapi', 'django', 'flask', 'api rest',
  'intégration api', 'stripe', 'développeur web', 'développeur full-stack', 'intégrateur web',
  'freelance développeur', 'mission développeur', 'symfony', 'laravel', 'vue', 'vuejs', 'angular'
];
// Exclus = uniquement ce qui n'est JAMAIS pertinent. PAS de CDI/CDD/régie/présentiel/mobile ici :
// ces cas sont gérés par les gates intelligents (anti-CDI, remote IA, techno hors périmètre).
const VEILLE_MOTS_EXCLUS = [
  'alternance', 'apprentissage', 'stage', 'stagiaire', 'intérim', 'offshore',
  'junior', 'débutant', 'bénévole', 'non rémunéré', 'data scientist'
];
// Requêtes envoyées aux sources (orientées mission, couvrant le full-stack).
const VEILLE_REQUETES = [
  'freelance développeur web', 'mission développeur web', 'freelance full-stack', 'mission full-stack',
  'freelance PHP', 'mission PHP', 'freelance React', 'mission React', 'freelance Node.js',
  'freelance Next.js', 'mission Next.js', 'freelance Python', 'mission Python', 'freelance Symfony',
  'freelance Laravel', 'freelance WordPress', 'mission WordPress', 'consultant WordPress',
  'freelance PrestaShop', 'freelance Vue.js', 'régie web', 'prestataire web freelance'
];

/**
 * Migration idempotente : tables de l'agent "Veille missions" (annonces freelance).
 * veille_criteres : 1 ligne éditable (mots-clés, TJM, full remote, heure du run).
 * veille_annonces : annonces récupérées + qualifiées (dédup par jooble_uid).
 */
async function ensureVeilleTables(client) {
  console.log('[AutoInit] Vérification des tables veille missions...');
  await client.query(`
    CREATE TABLE IF NOT EXISTS veille_criteres (
      id SERIAL PRIMARY KEY,
      mots_requis TEXT[] NOT NULL DEFAULT '{}',
      mots_exclus TEXT[] NOT NULL DEFAULT '{}',
      full_remote_only BOOLEAN NOT NULL DEFAULT true,
      tjm_min INTEGER NOT NULL DEFAULT 350,
      garder_sans_montant BOOLEAN NOT NULL DEFAULT true,
      profil_reference TEXT,
      heure_run TEXT NOT NULL DEFAULT '07:30',
      actif BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS veille_annonces (
      id SERIAL PRIMARY KEY,
      jooble_uid TEXT UNIQUE NOT NULL,
      titre TEXT,
      entreprise TEXT,
      source_label TEXT,
      lien TEXT,
      description TEXT,
      date_annonce DATE,
      full_remote BOOLEAN,
      montant TEXT,
      score INTEGER DEFAULT 0,
      score_label TEXT,
      raison TEXT,
      brouillon TEXT,
      statut TEXT DEFAULT 'nouveau',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_veille_annonces_score ON veille_annonces(score DESC);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_veille_annonces_statut ON veille_annonces(statut);');
  // Requêtes orientées "mission" envoyées aux sources (éditable). Distinct des mots_requis
  // (qui servent au pré-filtre/scoring). Idempotent.
  await client.query("ALTER TABLE veille_criteres ADD COLUMN IF NOT EXISTS requetes TEXT[] NOT NULL DEFAULT '{}';");
  // Flux RSS/Atom supplémentaires [{ label, url }] (alertes Google, forums d'aide, plateformes
  // de projets) et lien annonce -> fiche prospect créée depuis la veille. Idempotent.
  await client.query("ALTER TABLE veille_criteres ADD COLUMN IF NOT EXISTS flux JSONB NOT NULL DEFAULT '[]'::jsonb;");
  await client.query('ALTER TABLE veille_annonces ADD COLUMN IF NOT EXISTS lead_id INTEGER;');
  await client.query('ALTER TABLE veille_annonces ADD COLUMN IF NOT EXISTS nature TEXT;'); // mission | besoin_pro (entraide et hors sujet sont écartés avant insertion)
  // Seed des requêtes par défaut si la colonne est vide.
  await client.query(
    'UPDATE veille_criteres SET requetes = $1 WHERE requetes IS NULL OR cardinality(requetes) = 0',
    [VEILLE_REQUETES]
  );
  // Seed de la ligne de critères si absente.
  const exists = await client.query('SELECT 1 FROM veille_criteres LIMIT 1');
  if (exists.rows.length === 0) {
    await client.query(
      `INSERT INTO veille_criteres (mots_requis, mots_exclus, requetes, full_remote_only, tjm_min, garder_sans_montant, profil_reference, heure_run, actif)
       VALUES ($1, $2, $3, true, 350, true, $4, '07:30', true)`,
      [
        VEILLE_MOTS_REQUIS,
        VEILLE_MOTS_EXCLUS,
        VEILLE_REQUETES,
        'Développeur freelance full-stack : WordPress, WooCommerce, PrestaShop, PHP/Symfony/Laravel, JS/TypeScript, React, Next.js, Node.js, Python (FastAPI/Django/Flask), intégrations API/REST, Stripe, automatisations, migrations, Docker. Full remote. Vraies missions freelance (pas de CDI déguisé). TJM plancher 350€/jour.'
      ]
    );
  }
  console.log('  ✓ Tables veille missions vérifiées');
}

/**
 * Élargissement (une seule fois) des critères de veille vers un périmètre full-stack.
 * Ne s'applique QUE si la ligne est encore "étroite" (pas de 'python' dans mots_requis),
 * pour ne pas écraser des critères que l'utilisateur aurait personnalisés ensuite.
 * Nettoie aussi mots_exclus (retrait de CDI/CDD/régie/présentiel/mobile… désormais gérés
 * par les gates intelligents anti-CDI / remote IA / techno hors périmètre).
 */
async function ensureVeilleCriteresBroaden(client) {
  try {
    const r = await client.query("SELECT id FROM veille_criteres WHERE NOT ('python' = ANY(mots_requis)) LIMIT 1");
    if (r.rows.length === 0) return; // déjà élargi (ou personnalisé) -> on ne touche pas
    await client.query(
      'UPDATE veille_criteres SET mots_requis = $1, mots_exclus = $2, requetes = $3, updated_at = NOW() WHERE id = $4',
      [VEILLE_MOTS_REQUIS, VEILLE_MOTS_EXCLUS, VEILLE_REQUETES, r.rows[0].id]
    );
    console.log('  ✓ Critères de veille élargis (périmètre full-stack)');
  } catch (e) {
    console.error('[AutoInit] Élargissement critères veille:', e.message);
  }
}

/**
 * Migration idempotente : marque is_nocode=TRUE sur les résultats de crawl DÉJÀ en base
 * qui correspondent à une plateforme no-code (mêmes patterns que l'ingestion).
 */
async function ensureCrawlNoCodeBackfill(client) {
  const { allPatterns } = require('../utils/nocodePlatforms');
  const likeArr = allPatterns().map((p) => `%${p}%`);
  try {
    const r = await client.query(
      `UPDATE crawl_results SET is_nocode = TRUE
       WHERE COALESCE(is_nocode, FALSE) = FALSE
         AND lower(concat_ws(' ', platform, signals, final_url, title, domain)) LIKE ANY($1)`,
      [likeArr]
    );
    if (r.rowCount) console.log(`  ✓ Crawl no-code: ${r.rowCount} résultat(s) existant(s) marqué(s)`);
  } catch (e) {
    console.error('[AutoInit] Backfill no-code crawl:', e.message);
  }
  // Mémoire des domaines déjà vus par le crawl, indépendante des jobs : supprimer un vieux job
  // effaçait ses résultats et les mêmes sites ressortaient au crawl suivant.
  await client.query(`CREATE TABLE IF NOT EXISTS crawl_seen_domains (
    domain TEXT PRIMARY KEY,
    source VARCHAR(20) DEFAULT 'crawl',
    first_seen TIMESTAMP DEFAULT NOW()
  )`);
  await client.query(`INSERT INTO crawl_seen_domains (domain, source)
    SELECT DISTINCT lower(regexp_replace(domain, '^www\\.', '')), 'crawl' FROM crawl_results WHERE domain IS NOT NULL AND domain <> ''
    ON CONFLICT (domain) DO NOTHING`).catch(() => {});
  await client.query(`INSERT INTO crawl_seen_domains (domain, source)
    SELECT DISTINCT lower(regexp_replace(company, '^(https?://)?(www\\.)?', '')), 'lead' FROM leads
    WHERE company IS NOT NULL AND company ~ '^[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$'
    ON CONFLICT (domain) DO NOTHING`).catch(() => {});
  // https_final (page finale servie en HTTPS ?) : déduit de l'URL finale pour les crawls
  // antérieurs à la colonne. Un site en HTTP = « Non sécurisé » affiché au visiteur.
  await client.query(`UPDATE crawl_results SET https_final = CASE WHEN final_url ILIKE 'https:%' THEN TRUE WHEN final_url ILIKE 'http:%' THEN FALSE END
                      WHERE https_final IS NULL AND final_url IS NOT NULL`).catch(() => {});
}

/**
 * Migration idempotente : schéma COMPLET du module SEO (multi-site).
 * DDL uniquement (provisioning). Les DONNÉES sont écrites exclusivement par le worker
 * Python seo_worker ; le Node ne fait que lire ces tables.
 * Toutes les tables liées : FK (site_id) -> seo_sites(id) ON DELETE CASCADE.
 */
// Netlinking multi-site (jurojin.net…) : historique des mails partis par l'endpoint unique
// /api/seo/outreach/send, cadence par site, niche rattachée à un site. pixfeed.net garde son envoi existant.
async function ensureOutreachTables(client) {
  await client.query('ALTER TABLE IF EXISTS seo_niches ADD COLUMN IF NOT EXISTS site_id INTEGER;');
  await client.query('ALTER TABLE IF EXISTS seo_niches ADD COLUMN IF NOT EXISTS page_cible TEXT;');
  if ((await client.query("SELECT to_regclass('seo_link_targets') AS t")).rows[0].t) {
    // Porte d'entrée : « formulaire /nous-contacter/ » ne tenait pas en VARCHAR(20).
    await client.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'seo_link_targets' AND column_name = 'porte_type' AND data_type <> 'text') THEN
        ALTER TABLE seo_link_targets ALTER COLUMN porte_type TYPE TEXT;
      END IF; END $$;`);
    // Garde-fou : dofollow ne passe à TRUE qu'avec une lecture du rel datée (record_link_rel, vérification
    // des emplacements, ou rel transmis concluant à l'ajout) ; sinon il reste inconnu (NULL).
    await client.query(`CREATE OR REPLACE FUNCTION seo_link_targets_dofollow_garde() RETURNS trigger AS $$
      BEGIN
        IF NEW.dofollow IS TRUE AND NEW.rel_verifie_le IS NULL THEN NEW.dofollow := NULL; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;`);
    await client.query('DROP TRIGGER IF EXISTS seo_link_targets_dofollow_garde ON seo_link_targets;');
    await client.query('CREATE TRIGGER seo_link_targets_dofollow_garde BEFORE INSERT OR UPDATE ON seo_link_targets FOR EACH ROW EXECUTE FUNCTION seo_link_targets_dofollow_garde();');
    // Réouverture d'une cible écartée à tort : seule transition de statut permise au connecteur MCP
    // (ecarte -> nouveau, raison d'écart vidée, réouverture datée). Toute autre écriture du statut, de la raison
    // d'écart ou de la réouverture par le connecteur est refusée par la base, même en cas de bug de l'outil.
    // Pour le CRM (interface), la réouverture est datée de la même façon ; ses autres transitions sont inchangées.
    await client.query('ALTER TABLE seo_link_targets ADD COLUMN IF NOT EXISTS reactive_le TIMESTAMP;');
    await client.query('ALTER TABLE seo_link_targets ADD COLUMN IF NOT EXISTS reactive_raison TEXT;');
    await client.query(`CREATE OR REPLACE FUNCTION seo_link_targets_statut_garde() RETURNS trigger AS $$
      BEGIN
        IF OLD.statut = 'ecarte' AND NEW.statut = 'nouveau' THEN
          NEW.raison_ecarte := NULL;
          NEW.reactive_le := NOW();
        ELSIF current_user = 'mcp_seo_ro' AND (NEW.statut IS DISTINCT FROM OLD.statut
              OR NEW.raison_ecarte IS DISTINCT FROM OLD.raison_ecarte
              OR NEW.reactive_le IS DISTINCT FROM OLD.reactive_le
              OR NEW.reactive_raison IS DISTINCT FROM OLD.reactive_raison) THEN
          RAISE EXCEPTION 'connecteur MCP : seule la réouverture ecarte -> nouveau est permise (cible %, statut %)', OLD.domain, OLD.statut
            USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;`);
    await client.query('DROP TRIGGER IF EXISTS seo_link_targets_statut_garde ON seo_link_targets;');
    await client.query('CREATE TRIGGER seo_link_targets_statut_garde BEFORE UPDATE ON seo_link_targets FOR EACH ROW EXECUTE FUNCTION seo_link_targets_statut_garde();');
    // Historique : dofollow posé à TRUE sans aucune lecture du rel (ajout de cibles avant le correctif).
    const r = await client.query('UPDATE seo_link_targets SET dofollow = NULL WHERE dofollow IS TRUE AND rel_verifie_le IS NULL');
    if (r.rowCount) console.log(`[netlinking] dofollow remis à inconnu sur ${r.rowCount} cible(s) jamais vérifiée(s)`);
  }
  // Niches existantes : rattachées au site dont le domaine est leur « site à faire linker ».
  await client.query(`
    DO $$ BEGIN
      IF to_regclass('seo_niches') IS NOT NULL AND to_regclass('seo_sites') IS NOT NULL THEN
        UPDATE seo_niches n SET site_id = s.id FROM seo_sites s
         WHERE n.site_id IS NULL AND n.site_cible IS NOT NULL
           AND regexp_replace(regexp_replace(lower(trim(n.site_cible)), '^https?://', ''), '^www\\.|/.*$', '', 'g') = regexp_replace(lower(s.domain), '^www\\.', '');
      END IF;
    END $$;`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS outreach_mails (
      id SERIAL PRIMARY KEY,
      site INTEGER NOT NULL,
      campaign_id INTEGER,
      target_id INTEGER,
      domaine TEXT NOT NULL,
      destinataire TEXT NOT NULL,
      objet TEXT NOT NULL,
      corps TEXT NOT NULL,
      envoye_le TIMESTAMPTZ,
      message_id TEXT,
      statut VARCHAR(12) NOT NULL DEFAULT 'envoi',
      reponse_le TIMESTAMPTZ,
      reponse_nature VARCHAR(20),
      relance_prevue_le DATE,
      relance_de INTEGER REFERENCES outreach_mails(id),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_outreach_mails_site_domaine ON outreach_mails (site, domaine);');
  // Envois programmés : heure voulue, annulation, erreur et essais à l'expédition.
  await client.query('ALTER TABLE outreach_mails ADD COLUMN IF NOT EXISTS envoyer_le TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS annule_le TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS erreur TEXT, ADD COLUMN IF NOT EXISTS tentatives INTEGER DEFAULT 0;');
  await client.query("CREATE INDEX IF NOT EXISTS idx_outreach_mails_programme ON outreach_mails (envoyer_le) WHERE statut = 'programme';");
  await client.query('CREATE INDEX IF NOT EXISTS idx_outreach_mails_domaine ON outreach_mails (domaine);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_outreach_mails_target ON outreach_mails (target_id);');
  // Anti-doublon sur le domaine complet (sous-domaine compris, « www. » ignoré), plus sur le domaine racine :
  // les mails déjà écrits reprennent le domaine de leur fiche. Idempotent.
  const { cleDomaine } = require('../utils/domaineCourt');
  const aRevoir = (await client.query("SELECT to_regclass('seo_link_targets') AS t")).rows[0].t
    ? (await client.query('SELECT m.id, m.domaine, t.domain FROM outreach_mails m JOIN seo_link_targets t ON t.id = m.target_id')).rows : [];
  for (const r of aRevoir) {
    const k = cleDomaine(r.domain);
    if (k && k !== r.domaine) await client.query('UPDATE outreach_mails SET domaine = $2 WHERE id = $1', [r.id, k]);
  }
  await client.query(`
    CREATE TABLE IF NOT EXISTS outreach_etat (
      site INTEGER PRIMARY KEY,
      prochain_envoi_le TIMESTAMPTZ
    );
  `);
  // Boîtes de réception des sites (services/outreachBoite.js, lecture seule) : rejets définitifs, messages
  // rapprochés d'un envoi (une ligne par message traité : jamais traité deux fois), position du dernier relevé.
  await client.query('ALTER TABLE outreach_mails ADD COLUMN IF NOT EXISTS rejet_le TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS rejet_motif TEXT;');
  await client.query('ALTER TABLE IF EXISTS seo_link_targets ADD COLUMN IF NOT EXISTS injoignable_le TIMESTAMP, ADD COLUMN IF NOT EXISTS injoignable_motif TEXT;');
  await client.query(`
    CREATE TABLE IF NOT EXISTS outreach_boite_messages (
      id SERIAL PRIMARY KEY,
      site INTEGER NOT NULL,
      dossier TEXT NOT NULL,
      uid_validity TEXT NOT NULL,
      uid BIGINT NOT NULL,
      message_id TEXT,
      recu_le TIMESTAMPTZ,
      expediteur TEXT,
      objet TEXT,
      extrait TEXT,
      type VARCHAR(20),
      raison TEXT,
      mail_id INTEGER,
      target_id INTEGER,
      rapprochement VARCHAR(30),
      effet TEXT,
      traite_le TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (site, dossier, uid_validity, uid)
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_outreach_boite_messages_mail ON outreach_boite_messages (mail_id);');
  await client.query(`
    CREATE TABLE IF NOT EXISTS outreach_boite_etat (
      site INTEGER NOT NULL,
      dossier TEXT NOT NULL,
      uid_validity TEXT,
      dernier_uid BIGINT,
      releve_le TIMESTAMPTZ,
      PRIMARY KEY (site, dossier)
    );
  `);
}

// Charte de rédaction et identité de chaque site : une ligne = l'état complet d'une version (services/charteService.js).
async function ensureCharteTables(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS charte_versions (
      id          SERIAL PRIMARY KEY,
      site_id     INTEGER NOT NULL,
      version     INTEGER NOT NULL,
      contenu     JSONB NOT NULL,
      auteur      TEXT,
      origine     VARCHAR(20),
      motif       TEXT,
      changements JSONB,
      retour_de   INTEGER,
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (site_id, version)
    );
  `);
}

// La charte vit en base (versions, historique, export Markdown dans l'interface) ; le fichier de remplissage de la v1
// a été retiré du dépôt une fois la v1 créée et la base sauvegardée. Reste à ajouter, une seule fois, les réglages
// de contrôle apparus depuis (nouvelle version). Une charte n'est jamais écrasée.
async function semerCharte(client) {
  const C = require('../services/charteService');
  try {
    const maj = await C.completerReglages(client);
    if (maj.length) console.log(`  ✓ Charte de rédaction : nouveaux réglages, ${maj.map((x) => `site ${x.site_id} v${x.version}`).join(', ')}`);
  } catch (e) { console.error('[AutoInit] charte de rédaction :', e.message); }
}

async function ensureSeoTables(client) {
  console.log('[AutoInit] Vérification des tables SEO...');

  await ensureCharteTables(client);

  await ensureOutreachTables(client);

  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_sites (
      id           SERIAL PRIMARY KEY,
      domain       TEXT NOT NULL UNIQUE,
      wp_base_url  TEXT,
      gsc_property TEXT,
      created_at   TIMESTAMP DEFAULT NOW(),
      updated_at   TIMESTAMP DEFAULT NOW()
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_pages (
      id                SERIAL PRIMARY KEY,
      site_id           INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      wp_id             BIGINT,
      url               TEXT NOT NULL,
      title             TEXT,
      type              TEXT,
      category          TEXT,
      wp_modified_at    TIMESTAMP,
      internal_pagerank NUMERIC,
      inlinks_count     INTEGER,
      value_score       NUMERIC,
      health            TEXT,
      indexation_status TEXT,
      seo_meta          JSONB,
      last_crawl        TIMESTAMP,
      created_at        TIMESTAMP DEFAULT NOW(),
      updated_at        TIMESTAMP DEFAULT NOW(),
      CONSTRAINT seo_pages_health_chk  CHECK (health IS NULL OR health IN ('orpheline','reservoir','affamee','saine')),
      CONSTRAINT seo_pages_pr_chk      CHECK (internal_pagerank IS NULL OR internal_pagerank >= 0),
      CONSTRAINT seo_pages_inlinks_chk CHECK (inlinks_count IS NULL OR inlinks_count >= 0)
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_pages_site_url  ON seo_pages(site_id, url);');
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_pages_site_wpid ON seo_pages(site_id, wp_id) WHERE wp_id IS NOT NULL;');
  // Étape 2 (GSC) : cache des métriques Search Console sur la page (écrit par le worker lors
  // du gsc_sync), pour que Node les lise sans agréger seo_gsc_daily à chaque requête.
  await client.query('ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS gsc_clicks      INTEGER;');
  await client.query('ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS gsc_impressions INTEGER;');
  await client.query('ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS gsc_position    NUMERIC(8,2);');
  await client.query('ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS gsc_synced_at   TIMESTAMP;');
  // Suivi de positions (vue 3 Yoast vs réel) : focus keyword Yoast, additif (aucun impact
  // sur Opportunités/audit/PageRank), écrit par le worker au crawl si exposé via REST.
  await client.query('ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS focus_keyword TEXT;');
  // Étiquettes WordPress (post_tag + taxonomies custom des CPT), écrites par le worker au
  // crawl (_embed déjà téléchargé). Servent au maillage par tags communs dans les suggestions.
  await client.query("ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS tags JSONB NOT NULL DEFAULT '[]'::jsonb;");
  await client.query('CREATE INDEX        IF NOT EXISTS idx_seo_pages_site_health ON seo_pages(site_id, health);');
  // État HTTP vérifié à chaque crawl : active | supprimee (404/410) | redirigee (vers redirige_vers). Une page
  // morte sort du PageRank, de la santé et des compteurs ; url_finale = l'adresse que le site sert vraiment
  // (barre finale comprise), celle que les outils donnent (url reste la clé de rapprochement, sans barre).
  await client.query("ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS etat VARCHAR(12) NOT NULL DEFAULT 'active';");
  await client.query('ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS http_status INTEGER;');
  await client.query('ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS url_finale TEXT;');
  await client.query('ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS redirige_vers TEXT;');
  await client.query('ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS etat_verifie_le TIMESTAMP;');
  await client.query('CREATE INDEX        IF NOT EXISTS idx_seo_pages_site_etat ON seo_pages(site_id, etat);');

  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_links (
      id         SERIAL PRIMARY KEY,
      site_id    INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      from_url   TEXT NOT NULL,
      to_url     TEXT NOT NULL,
      anchor     TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_links ON seo_links(site_id, from_url, to_url, anchor);');
  await client.query('CREATE INDEX        IF NOT EXISTS idx_seo_links_site ON seo_links(site_id);');

  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_gsc_daily (
      id          SERIAL PRIMARY KEY,
      site_id     INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      date        DATE NOT NULL,
      page_url    TEXT NOT NULL,
      query       TEXT NOT NULL,
      clicks      INTEGER NOT NULL DEFAULT 0,
      impressions INTEGER NOT NULL DEFAULT 0,
      position    NUMERIC(8,2),
      created_at  TIMESTAMP DEFAULT NOW(),
      CONSTRAINT seo_gsc_daily_clicks_chk CHECK (clicks >= 0),
      CONSTRAINT seo_gsc_daily_impr_chk   CHECK (impressions >= 0)
    );
  `);
  // Type de recherche (web, image, video, news, discover...). Une requete Search Analytics
  // ne porte que sur UN type ; sans cette colonne, un rang de lien bleu et un rang de
  // vignette dans une grille d'images seraient confondus (cas « position 1,00 sur 23
  // impressions » d'une page invisible dans la SERP). Les lignes historiques etaient
  // toutes 'web' (l'ingestion n'envoyait pas de type, donc valeur par defaut de l'API).
  await client.query("ALTER TABLE seo_gsc_daily ADD COLUMN IF NOT EXISTS search_type TEXT NOT NULL DEFAULT 'web';");
  await client.query('DROP INDEX IF EXISTS uq_seo_gsc_daily;');
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_gsc_daily_type ON seo_gsc_daily(site_id, date, page_url, query, search_type);');
  await client.query('CREATE INDEX        IF NOT EXISTS idx_seo_gsc_daily_site_date ON seo_gsc_daily(site_id, date);');
  // Vue « web seulement » : tous les rapports (positions, cannibalisation, CTR, opportunites,
  // value_score) raisonnent sur la recherche web classique. Les autres types sont un filtre
  // explicite du suivi de positions.
  await client.query("CREATE OR REPLACE VIEW seo_gsc_daily_web AS SELECT * FROM seo_gsc_daily WHERE search_type = 'web';");
  // Detail par pays, appareil et apparence dans les resultats (searchAppearance), par page
  // et par jour, en appels separes (Google n'autorise pas de grouper searchAppearance avec
  // query/page). Permet d'ecrire « position 1 sur 23 impressions, uniquement en carrousel,
  // mobile, France ».
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_gsc_breakdown (
      id          SERIAL PRIMARY KEY,
      site_id     INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      date        DATE NOT NULL,
      page_url    TEXT NOT NULL,
      dim         TEXT NOT NULL,          -- country | device | appearance
      value       TEXT NOT NULL,          -- fra, MOBILE, AMP_BLUE_LINK...
      clicks      INTEGER NOT NULL DEFAULT 0,
      impressions INTEGER NOT NULL DEFAULT 0,
      position    NUMERIC(8,2),
      CONSTRAINT seo_gsc_breakdown_dim_chk CHECK (dim IN ('country','device','appearance'))
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_gsc_breakdown ON seo_gsc_breakdown(site_id, date, page_url, dim, value);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_gsc_breakdown_page ON seo_gsc_breakdown(site_id, page_url, date);');
  await client.query('CREATE INDEX        IF NOT EXISTS idx_seo_gsc_daily_site_pos  ON seo_gsc_daily(site_id, position);');
  // Suivi de positions : lectures par mot-clé (rank tracker) sur la dimension query déjà en base.
  await client.query('CREATE INDEX        IF NOT EXISTS idx_seo_gsc_daily_site_query ON seo_gsc_daily(site_id, query, date);');

  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_metrics_monthly (
      id           SERIAL PRIMARY KEY,
      site_id      INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      month        DATE NOT NULL,
      page_url     TEXT NOT NULL,
      clicks       INTEGER NOT NULL DEFAULT 0,
      impressions  INTEGER NOT NULL DEFAULT 0,
      avg_position NUMERIC(8,2),
      created_at   TIMESTAMP DEFAULT NOW(),
      CONSTRAINT seo_metrics_monthly_clicks_chk CHECK (clicks >= 0),
      CONSTRAINT seo_metrics_monthly_impr_chk   CHECK (impressions >= 0)
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_metrics_monthly ON seo_metrics_monthly(site_id, month, page_url);');
  await client.query('CREATE INDEX        IF NOT EXISTS idx_seo_metrics_monthly_site_month ON seo_metrics_monthly(site_id, month);');

  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_url_inspections (
      id                SERIAL PRIMARY KEY,
      site_id           INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      page_url          TEXT NOT NULL,
      inspection_status TEXT,
      raw_response      JSONB,
      inspected_at      TIMESTAMP,
      created_at        TIMESTAMP DEFAULT NOW(),
      updated_at        TIMESTAMP DEFAULT NOW()
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_url_inspections ON seo_url_inspections(site_id, page_url);');
  await client.query('CREATE INDEX        IF NOT EXISTS idx_seo_url_inspections_site_inspected ON seo_url_inspections(site_id, inspected_at);');

  // Suivi des runs de crawl (écrit par le worker) -> permet la reprise après interruption.
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_crawl_runs (
      id              SERIAL PRIMARY KEY,
      site_id         INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      started_at      TIMESTAMP DEFAULT NOW(),
      finished_at     TIMESTAMP,
      last_wp_id      BIGINT,
      pages_processed INTEGER NOT NULL DEFAULT 0,
      status          TEXT NOT NULL DEFAULT 'running',
      created_at      TIMESTAMP DEFAULT NOW(),
      CONSTRAINT seo_crawl_runs_status_chk CHECK (status IN ('running','done','failed'))
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_crawl_runs_site ON seo_crawl_runs(site_id, started_at DESC);');

  // File de jobs SEO : créée côté Node (POST), exécutée par le worker (un seul à la fois).
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_jobs (
      id               SERIAL PRIMARY KEY,
      site_id          INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      job_type         TEXT NOT NULL,
      status           TEXT NOT NULL DEFAULT 'pending',
      progress_current INTEGER NOT NULL DEFAULT 0,
      progress_total   INTEGER NOT NULL DEFAULT 0,
      error            TEXT,
      target_url       TEXT,
      result           JSONB,
      created_at       TIMESTAMP DEFAULT NOW(),
      started_at       TIMESTAMP,
      finished_at      TIMESTAMP,
      CONSTRAINT seo_jobs_type_chk   CHECK (job_type IN ('crawl_full','crawl_incremental','gsc_sync','gsc_test')),
      CONSTRAINT seo_jobs_status_chk CHECK (status   IN ('pending','running','cancel_requested','cancelled','done','failed'))
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_jobs_site   ON seo_jobs(site_id, created_at DESC);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_jobs_status ON seo_jobs(status, created_at);');
  // Mode test GSC : URL à inspecter + résultat brut renvoyés via le job (bases existantes).
  await client.query('ALTER TABLE seo_jobs ADD COLUMN IF NOT EXISTS target_url TEXT;');
  await client.query('ALTER TABLE seo_jobs ADD COLUMN IF NOT EXISTS result JSONB;');
  // Planification : 'ui' = lance depuis l'ecran, 'schedule' = mis en file par le worker la
  // nuit ; scheduled_for = jour (heure de Paris) de la chaine planifiee.
  await client.query("ALTER TABLE seo_jobs ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'ui';");
  await client.query('ALTER TABLE seo_jobs ADD COLUMN IF NOT EXISTS scheduled_for DATE;');

  // Migration idempotente (bases existantes) : autoriser l'annulation + le job de test.
  // CREATE TABLE IF NOT EXISTS ne met pas à jour une contrainte déjà créée -> on la recrée.
  // 'pagespeed' : mesure Core Web Vitals / PageSpeed Insights ; 'ga_sync' : Google Analytics.
  await client.query('ALTER TABLE seo_jobs DROP CONSTRAINT IF EXISTS seo_jobs_type_chk;');
  await client.query(
    "ALTER TABLE seo_jobs ADD CONSTRAINT seo_jobs_type_chk CHECK (job_type IN ('crawl_full','crawl_incremental','crawl_page','gsc_sync','gsc_test','pagespeed','ga_sync','authority'));"
  );
  await client.query('ALTER TABLE seo_jobs DROP CONSTRAINT IF EXISTS seo_jobs_status_chk;');
  await client.query(
    "ALTER TABLE seo_jobs ADD CONSTRAINT seo_jobs_status_chk CHECK (status IN ('pending','running','cancel_requested','cancelled','done','failed'));"
  );
  // Anti-double GARANTI : au plus 1 job actif par site. 'cancel_requested' reste "actif"
  // (le worker finalise l'annulation) -> pas de nouveau job tant qu'il n'est pas 'cancelled'.
  await client.query('DROP INDEX IF EXISTS uq_seo_jobs_active;');
  await client.query("CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_jobs_active ON seo_jobs(site_id) WHERE status IN ('pending','running','cancel_requested');");

  // Étape 2 (GSC) : jetons OAuth Google, dans une table DÉDIÉE (pas en .env), multi-comptes.
  // SÉCURITÉ : client_secret et refresh_token sont stockés EN CLAIR (même niveau de
  // confidentialité que backend/.env, fichier hors dépôt). Ces colonnes ne doivent JAMAIS
  // être renvoyées par une route Node (seul /api/seo/gsc/status expose connected/email/date).
  // L'app OAuth étant publiée en Production, le refresh_token n'expire pas (aucune logique 7j).
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_oauth_tokens (
      id            SERIAL PRIMARY KEY,
      provider      TEXT NOT NULL DEFAULT 'google',
      account_email TEXT,
      scope         TEXT,
      client_id     TEXT NOT NULL,
      client_secret TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      token_uri     TEXT NOT NULL DEFAULT 'https://oauth2.googleapis.com/token',
      created_at    TIMESTAMP DEFAULT NOW(),
      updated_at    TIMESTAMP DEFAULT NOW()
    );
  `);
  await client.query("CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_oauth_tokens ON seo_oauth_tokens(provider, COALESCE(account_email, ''));");

  // Audit technique on-page : table DÉDIÉE, totalement isolée de seo_pages (GSC/maillage)
  // pour ne jamais risquer le module Opportunités ni le PageRank. Écrite par le worker au
  // crawl, à partir du HTML déjà récupéré. `data` JSONB = tous les champs d'audit par page.
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_onpage_issues (
      id         SERIAL PRIMARY KEY,
      site_id    INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      url        TEXT NOT NULL,
      data       JSONB NOT NULL DEFAULT '{}'::jsonb,
      audited_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_onpage_issues ON seo_onpage_issues(site_id, url);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_onpage_issues_site ON seo_onpage_issues(site_id);');

  // Audit niveau site (sitemap) : 1 ligne par site, isolée elle aussi.
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_audit (
      id               SERIAL PRIMARY KEY,
      site_id          INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      sitemap_url      TEXT,
      sitemap_fetched  BOOLEAN NOT NULL DEFAULT false,
      sitemap_count    INTEGER NOT NULL DEFAULT 0,
      orphans_404      JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at       TIMESTAMP DEFAULT NOW()
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_audit_site ON seo_audit(site_id);');

  // Verdict d'indexation Google, page par page (API URL Inspection).
  // Une ligne par URL : c'est l'ETAT COURANT, mis a jour a chaque inspection.
  // Le quota est de 2 000 appels/jour/propriete, une URL par appel : on ne peut donc
  // pas tout reinspecter chaque nuit, d'ou checked_at qui pilote la rotation.
  await client.query(`
    CREATE TABLE IF NOT EXISTS gsc_index_status (
      id               SERIAL PRIMARY KEY,
      site_id          INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      url              TEXT NOT NULL,
      verdict          TEXT,           -- PASS / NEUTRAL / FAIL / VERDICT_UNSPECIFIED
      coverage_state   TEXT,           -- « Explorée, actuellement non indexée », « Introuvable (404) »…
      robots_txt_state TEXT,           -- blocage robots.txt
      indexing_state   TEXT,           -- noindex
      page_fetch_state TEXT,           -- erreurs serveur et 404
      last_crawl_time  TIMESTAMPTZ,    -- pages que Google a cessé d'explorer
      google_canonical TEXT,
      user_canonical   TEXT,
      referring_urls   JSONB DEFAULT '[]'::jsonb,  -- d'où Google a découvert l'URL
      raw              JSONB,          -- réponse complète, pour exploiter de nouveaux champs sans recrawl
      checked_at       TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_gsc_index_status ON gsc_index_status(site_id, url);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_gsc_index_checked ON gsc_index_status(site_id, checked_at);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_gsc_index_verdict ON gsc_index_status(site_id, verdict);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_gsc_index_coverage ON gsc_index_status(site_id, coverage_state);');

  // HISTORIQUE des changements de verdict : sans lui, on ne saurait pas qu'une page est
  // passee d'indexee a desindexee (l'etat courant est ecrase a chaque inspection).
  // C'est ce qui permet de mesurer l'effet d'une refonte editoriale.
  await client.query(`
    CREATE TABLE IF NOT EXISTS gsc_index_history (
      id             SERIAL PRIMARY KEY,
      site_id        INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      url            TEXT NOT NULL,
      old_verdict    TEXT,
      new_verdict    TEXT,
      old_coverage   TEXT,
      new_coverage   TEXT,
      changed_at     TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_gsc_hist_site ON gsc_index_history(site_id, changed_at DESC);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_gsc_hist_url ON gsc_index_history(site_id, url);');

  // URLs declarees au sitemap, avec leur origine et leur lastmod. seo_audit n'en gardait
  // que le NOMBRE : impossible de savoir si une URL precise y figure sans un curl manuel.
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_sitemap_urls (
      id           SERIAL PRIMARY KEY,
      site_id      INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      url          TEXT NOT NULL,
      sitemap_file TEXT,          -- sous-sitemap d'origine (utile quand il y en a plusieurs)
      lastmod      TEXT,          -- brut : format libre selon les generateurs
      seen_at      TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_sitemap_urls ON seo_sitemap_urls(site_id, url);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_sitemap_site ON seo_sitemap_urls(site_id);');

  // Chaines de redirection. Google traite une 301 vers l'accueil comme une soft 404 :
  // la page semble redirigee proprement, mais le contenu attendu a disparu.
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_redirects (
      id            SERIAL PRIMARY KEY,
      site_id       INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      from_url      TEXT NOT NULL,
      final_url     TEXT,
      final_status  INTEGER,
      hops          INTEGER DEFAULT 0,
      chain         JSONB DEFAULT '[]'::jsonb,   -- [{url, status}, ...]
      to_home       BOOLEAN DEFAULT false,       -- aboutit a la racine = soft 404 probable
      updated_at    TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_redirects ON seo_redirects(site_id, from_url);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_redirects_home ON seo_redirects(site_id, to_home);');

  // Watchlist de mots-clés suivis (rank tracker) : config UTILISATEUR -> Node PEUT y écrire
  // (exception, comme seo_jobs). Les DONNÉES GSC restent écrites par le worker uniquement.
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_tracked_keywords (
      id         SERIAL PRIMARY KEY,
      site_id    INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      keyword    TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_tracked_keywords ON seo_tracked_keywords(site_id, keyword);');

  // Similarité de contenu (TF-IDF sur les extraits, calculée par le worker après chaque
  // crawl) : top N pages similaires par page. Sert de signal n°3 aux suggestions de liens.
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_similar_pages (
      id          SERIAL PRIMARY KEY,
      site_id     INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      url         TEXT NOT NULL,
      similar_url TEXT NOT NULL,
      score       NUMERIC(5,4) NOT NULL,
      updated_at  TIMESTAMP DEFAULT NOW(),
      CONSTRAINT seo_similar_pages_score_chk CHECK (score >= 0 AND score <= 1)
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_similar_pages ON seo_similar_pages(site_id, url, similar_url);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_similar_pages_site_url ON seo_similar_pages(site_id, url);');

  // Core Web Vitals / PageSpeed Insights, page par page. Une ligne PAR MESURE (historique),
  // la ligne la plus recente par (url, strategy) est l'etat courant. Ecrite par le worker
  // (job 'pagespeed'). Les champs field_* viennent de CrUX (utilisateurs reels, 28 jours) :
  // c'est ce que Google utilise pour le classement ; les autres sont des mesures labo Lighthouse.
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_pagespeed (
      id              SERIAL PRIMARY KEY,
      site_id         INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      url             TEXT NOT NULL,
      strategy        TEXT NOT NULL,          -- mobile | desktop
      perf_score      INTEGER,                -- score performance Lighthouse 0..100
      lcp_ms          INTEGER,                -- labo
      cls             NUMERIC(6,3),
      tbt_ms          INTEGER,
      fcp_ms          INTEGER,
      si_ms           INTEGER,
      ttfb_ms         INTEGER,
      field_lcp_ms    INTEGER,                -- CrUX page (p75, 28 j)
      field_inp_ms    INTEGER,
      field_cls       NUMERIC(6,3),
      field_ttfb_ms   INTEGER,
      field_category  TEXT,                   -- FAST / AVERAGE / SLOW (page) ; NULL = pas assez de trafic
      origin_category TEXT,                   -- idem, a l'echelle du site entier
      opportunities   JSONB NOT NULL DEFAULT '[]'::jsonb,  -- [{id, title, savings_ms}]
      error           TEXT,
      checked_at      TIMESTAMPTZ DEFAULT NOW(),
      CONSTRAINT seo_pagespeed_strategy_chk CHECK (strategy IN ('mobile','desktop')),
      CONSTRAINT seo_pagespeed_score_chk    CHECK (perf_score IS NULL OR (perf_score >= 0 AND perf_score <= 100))
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_pagespeed_lookup ON seo_pagespeed(site_id, url, strategy, checked_at DESC);');

  // Google Analytics 4, PAR SITE : l'identifiant numerique de la propriete GA4 est saisi
  // dans la fiche du site (UI), comme la propriete Search Console. Rien en dur.
  await client.query('ALTER TABLE seo_sites ADD COLUMN IF NOT EXISTS ga_property_id TEXT;');
  // Trafic quotidien par page (API GA4 Data, job ga_sync). Search Console ne voit que le
  // clic depuis Google : ici on a la visite reelle, toutes sources, et l'engagement.
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_ga_daily (
      id                 SERIAL PRIMARY KEY,
      site_id            INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      date               DATE NOT NULL,
      page_path          TEXT NOT NULL,
      sessions           INTEGER NOT NULL DEFAULT 0,
      organic_sessions   INTEGER NOT NULL DEFAULT 0,   -- canal « Organic Search »
      users              INTEGER NOT NULL DEFAULT 0,
      pageviews          INTEGER NOT NULL DEFAULT 0,
      engagement_rate    NUMERIC(5,4),                 -- 0..1
      engagement_seconds NUMERIC(12,2),                -- duree d'engagement cumulee
      bounce_rate        NUMERIC(5,4),
      created_at         TIMESTAMP DEFAULT NOW()
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_ga_daily ON seo_ga_daily(site_id, date, page_path);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_ga_daily_site_date ON seo_ga_daily(site_id, date);');
  // Sessions par canal d'acquisition et par jour (organique, direct, referral, social...).
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_ga_channels_daily (
      id               SERIAL PRIMARY KEY,
      site_id          INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      date             DATE NOT NULL,
      channel          TEXT NOT NULL,
      sessions         INTEGER NOT NULL DEFAULT 0,
      users            INTEGER NOT NULL DEFAULT 0,
      engaged_sessions INTEGER NOT NULL DEFAULT 0,
      created_at       TIMESTAMP DEFAULT NOW()
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_ga_channels ON seo_ga_channels_daily(site_id, date, channel);');
  // Cache 28 j sur la page (comme gsc_clicks) : lecture directe dans les listes, sans agreger.
  await client.query('ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS ga_sessions_28d INTEGER;');
  await client.query('ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS ga_engagement_28d NUMERIC(5,4);');
  await client.query('ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS ga_synced_at TIMESTAMP;');

  // Autorite du domaine et liens entrants (job 'authority'), l'equivalent gratuit de
  // l'Authority Score / Backlinks / Domaines referents de Semrush :
  //  - Open PageRank : score 0..10, rang mondial, nb de domaines referents (1 appel/jour) ;
  //  - Bing Webmaster Tools : liens entrants connus de Bing, page par page, avec ancre.
  // Un instantane par jour pour la tendance.
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_authority_daily (
      id                     SERIAL PRIMARY KEY,
      site_id                INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      date                   DATE NOT NULL,
      opr_score              NUMERIC(4,2),      -- Open PageRank 0..10
      opr_rank               BIGINT,            -- rang mondial (plus petit = mieux)
      opr_referring_domains  INTEGER,           -- domaines referents vus par Open PageRank
      bing_backlinks         INTEGER,           -- liens entrants comptes par Bing (toutes pages)
      bing_referring_domains INTEGER,           -- domaines distincts dans seo_backlinks (actifs)
      bing_linked_pages      INTEGER,           -- pages du site ayant au moins un lien entrant
      created_at             TIMESTAMP DEFAULT NOW()
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_authority_daily ON seo_authority_daily(site_id, date);');
  // Liens entrants detailles (source -> cible, ancre), avec premiere/derniere observation :
  // un lien non revu lors d'un passage qui a recontrole sa cible est marque perdu.
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_backlinks (
      id             SERIAL PRIMARY KEY,
      site_id        INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      source_url     TEXT NOT NULL,
      source_domain  TEXT NOT NULL,
      target_url     TEXT NOT NULL,
      anchor         TEXT,
      first_seen     DATE NOT NULL DEFAULT CURRENT_DATE,
      last_seen      DATE NOT NULL DEFAULT CURRENT_DATE,
      status         TEXT NOT NULL DEFAULT 'active',   -- active | lost
      lost_at        DATE,
      CONSTRAINT seo_backlinks_status_chk CHECK (status IN ('active','lost'))
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_backlinks ON seo_backlinks(site_id, source_url, target_url);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_backlinks_site_domain ON seo_backlinks(site_id, source_domain);');
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_backlinks_site_status ON seo_backlinks(site_id, status, first_seen);');
  // Verification a la source : le worker lit la page qui nous lie et constate lui-meme
  // l'attribut rel (follow/nofollow/sponsored/ugc), le type (texte/image), la presence du lien.
  await client.query("ALTER TABLE seo_backlinks ADD COLUMN IF NOT EXISTS rel TEXT;");            // follow | nofollow | sponsored | ugc
  await client.query("ALTER TABLE seo_backlinks ADD COLUMN IF NOT EXISTS link_type TEXT;");      // text | image
  await client.query("ALTER TABLE seo_backlinks ADD COLUMN IF NOT EXISTS http_status INTEGER;");
  await client.query("ALTER TABLE seo_backlinks ADD COLUMN IF NOT EXISTS verified_at DATE;");
  await client.query("ALTER TABLE seo_backlinks ADD COLUMN IF NOT EXISTS source_title TEXT;");
  await client.query("ALTER TABLE seo_backlinks ADD COLUMN IF NOT EXISTS source_lang TEXT;");
  await client.query("ALTER TABLE seo_backlinks ADD COLUMN IF NOT EXISTS lost_reason TEXT;");    // link_removed | page_gone | not_seen
  // D'ou vient le lien : bing (API), gsc_export (CSV Search Console > Liens), bing_export, manual.
  // L'API Bing repond souvent vide : l'export Search Console est la source la plus complete.
  await client.query("ALTER TABLE seo_backlinks ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'bing';");
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_backlinks_verify ON seo_backlinks(site_id, status, verified_at);');
  // Domaines referents enrichis : autorite (Open PageRank), TLD, IP et pays d'hebergement
  // (registres RDAP), et un indicateur de toxicite MAISON dont les criteres sont listes.
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_ref_domains (
      id               SERIAL PRIMARY KEY,
      site_id          INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      domain           TEXT NOT NULL,
      tld              TEXT,
      ip               TEXT,
      country          TEXT,             -- ISO-3166 alpha-2 : ccTLD, sinon pays d'enregistrement de l'IP
      opr_score        NUMERIC(4,2),     -- Open PageRank 0..10 (NULL = inconnu)
      opr_found        BOOLEAN,
      toxicity         INTEGER,          -- 0..100, indicateur maison
      toxicity_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
      enriched_at      DATE,
      updated_at       TIMESTAMP DEFAULT NOW()
    );
  `);
  await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_seo_ref_domains ON seo_ref_domains(site_id, domain);');
  // Pages cibles deja interrogees dans Bing (GetUrlLinks) : rotation sur toutes les pages
  // liees au lieu des seules 40 premieres a chaque passage.
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_backlink_target_checks (
      site_id     INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      target_url  TEXT NOT NULL,
      checked_at  DATE NOT NULL,
      links_found INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (site_id, target_url)
    );
  `);

  // Droits de lecture du connecteur MCP (role mcp_seo_ro, cree par mcp_seo/setup.sql).
  // Chaque nouvelle table SEO exigeait un GRANT a la main apres le deploiement, oublie une
  // fois sur deux : le backend, proprietaire des tables, l'accorde lui-meme a chaque
  // demarrage. Lecture seule, tables SEO uniquement, jamais seo_oauth_tokens (secrets).
  // Brouillons WordPress préparés par Claude (outil prepare_draft) : réglage de l'auteur par site,
  // dépôts (lien d'envoi à usage unique) et journal de chaque préparation (avant / après).
  await client.query('ALTER TABLE seo_sites ADD COLUMN IF NOT EXISTS wp_auteur TEXT;');   // identifiant WordPress qui signe les articles
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_wp_depots (
      id          SERIAL PRIMARY KEY,
      site_id     INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      jeton_hash  TEXT NOT NULL UNIQUE,          -- SHA-256 du jeton du lien d'envoi (le jeton n'est jamais stocké)
      statut      TEXT NOT NULL DEFAULT 'attente', -- attente | recu | expire
      fichiers    JSONB,                         -- [{chemin, octets}] après réception
      cree_le     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expire_le   TIMESTAMPTZ NOT NULL,
      recu_le     TIMESTAMPTZ
    );
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS seo_wp_journal (
      id          SERIAL PRIMARY KEY,
      site_id     INTEGER NOT NULL REFERENCES seo_sites(id) ON DELETE CASCADE,
      depot_id    INTEGER REFERENCES seo_wp_depots(id) ON DELETE SET NULL,
      cle         TEXT NOT NULL,                 -- identifie un même manifeste d'un appel à l'autre (même brouillon)
      mode        TEXT NOT NULL,                 -- nouveau | mise_a_jour
      simulation  BOOLEAN NOT NULL,
      post_id     BIGINT,                        -- brouillon ou copie de travail
      original_id BIGINT,                        -- article d'origine (mise à jour)
      type        TEXT,
      titre       TEXT,
      fichiers    JSONB,                         -- [{fichier, id, url, reutilise}]
      avant       JSONB,
      apres       JSONB,
      rapport     JSONB,
      cree_le     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await client.query('CREATE INDEX IF NOT EXISTS idx_seo_wp_journal_cle ON seo_wp_journal(site_id, cle, cree_le DESC);');

  await ensureLinkPlatformRules(client);
  await semerCharte(client);
  await grantMcpReadOnly(client);

  console.log('  ✓ Tables SEO vérifiées');
}

const MCP_READONLY_TABLES = [
  'seo_sites', 'seo_pages', 'seo_links', 'seo_gsc_daily', 'seo_gsc_daily_web', 'seo_gsc_breakdown',
  'seo_metrics_monthly', 'seo_onpage_issues', 'seo_audit', 'seo_tracked_keywords', 'seo_similar_pages',
  'gsc_index_status', 'gsc_index_history', 'seo_sitemap_urls', 'seo_redirects', 'seo_pagespeed',
  'seo_ga_daily', 'seo_ga_channels_daily', 'seo_authority_daily', 'seo_backlinks', 'seo_ref_domains',
  'seo_niches', 'seo_link_targets', 'seo_link_outreach', 'email_tracking',
  'seo_link_target_spots', 'seo_link_platform_rules', 'charte_versions',
];

// Seules ECRITURES accordees au connecteur MCP : capitaliser le travail de verification
// fait par Claude en session (rel par emplacement, porte d'entree, concurrent, notes), et rouvrir une cible
// ecartee a tort (statut ecarte -> nouveau UNIQUEMENT : garde-fou en base, trigger seo_link_targets_statut_garde).
// Rien d'autre : ni autre statut, ni envoi, ni suppression, ni les autres tables.
const MCP_WRITE_GRANTS = [
  'GRANT INSERT, UPDATE ON seo_link_target_spots TO mcp_seo_ro',
  'GRANT USAGE, SELECT ON SEQUENCE seo_link_target_spots_id_seq TO mcp_seo_ro',
  'GRANT UPDATE (dofollow, rel_verifie_le, porte_type, porte_url, porte_note, concurrent, concurrent_motif, notes, statut, raison_ecarte, reactive_le, reactive_raison) ON seo_link_targets TO mcp_seo_ro',
];

async function grantMcpReadOnly(client) {
  const role = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'mcp_seo_ro'");
  if (role.rows.length === 0) return; // connecteur MCP non installe sur cette base
  let n = 0;
  for (const t of MCP_READONLY_TABLES) {
    try {
      await client.query(`GRANT SELECT ON ${t} TO mcp_seo_ro`);
      n++;
    } catch (e) {
      // Table absente (module non deploye) ou droit deja present : sans consequence.
      if (e.code !== '42P01') console.error(`[AutoInit] GRANT ${t} -> mcp_seo_ro :`, e.message);
    }
  }
  let w = 0;
  for (const g of MCP_WRITE_GRANTS) {
    try { await client.query(g); w++; } catch (e) {
      if (e.code !== '42P01') console.error('[AutoInit] GRANT ecriture MCP :', e.message);
    }
  }
  console.log(`  ✓ Droits MCP (${n} tables en lecture, ${w} droits d'ecriture cibles)`);
}

// Regles de rel par plateforme (tranchees sur le terrain). ON CONFLICT DO NOTHING :
// modifiables ensuite en base sans etre ecrasees au redemarrage.
const LINK_PLATFORM_RULES = [
  ['forumactif', 'Forumactif / Forumotion', 'forum_message', 'nofollow', false,
    'Forumactif/Forumotion : nofollow sur tous les liens de messages, y compris les blocs partenaires.'],
  ['invision', 'Invision Community', 'forum_message', 'external nofollow noopener', false,
    'Invision Community : external nofollow noopener sur les liens de messages.'],
  ['fluxbb', 'FluxBB', 'forum_message', 'nofollow', false,
    'FluxBB : nofollow sur les liens de messages.'],
  ['shaarli', 'Shaarli', 'article', '', true,
    'Shaarli : aucun attribut rel sur les liens partages, dofollow par defaut.'],
  ['wordpress', 'WordPress (commentaires)', 'commentaire', 'ugc external nofollow', false,
    'Commentaires WordPress : ugc external nofollow. Le corps d\'article depend du site, a verifier.'],
];

async function ensureLinkPlatformRules(client) {
  for (const [platform, label, emplacement, rel, dofollow, motif] of LINK_PLATFORM_RULES) {
    await client.query(
      `INSERT INTO seo_link_platform_rules (platform, label, emplacement, rel_defaut, dofollow, motif)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (platform) DO NOTHING`,
      [platform, label, emplacement, rel, dofollow, motif]
    ).catch((e) => console.error('[AutoInit] regle plateforme', platform, ':', e.message));
  }
}

/**
 * Migration idempotente : met à jour le titre dans les signatures email DÉJÀ enregistrées
 * (company_settings.email_signature) — l'ancien HTML figé n'est pas régénéré sinon.
 * 'Chargé de Projet' (et la variante 'web') -> 'Fondateur & développeur'.
 */
/**
 * Backfill idempotent : attribue un jeton opaque (32 octets hex) à chaque devis qui n'en a
 * pas encore. Ferme la faille d'énumération séquentielle sur /api/public/quotes/:token.
 */
async function ensureQuotePublicTokens(client) {
  const crypto = require('crypto');
  const { rows } = await client.query('SELECT id FROM quotes WHERE public_token IS NULL');
  for (const r of rows) {
    await client.query('UPDATE quotes SET public_token = $1 WHERE id = $2', [crypto.randomBytes(32).toString('hex'), r.id]);
  }
  if (rows.length) console.log(`  ✓ ${rows.length} devis dotés d'un jeton public`);
}

async function ensureSignatureTitleUpdate(client) {
  console.log('\n🔧 Mise à jour du titre dans les signatures email enregistrées...');
  const replacements = [
    ['Chargé de Projet · ', 'Fondateur &amp; développeur - '],
    ['Chargé de Projet', 'Fondateur &amp; développeur'],
    ['Fondateur &amp; développeur web · ', 'Fondateur &amp; développeur - '],
    ['Fondateur &amp; développeur web', 'Fondateur &amp; développeur']
  ];
  for (const [from, to] of replacements) {
    await client.query(
      'UPDATE company_settings SET email_signature = REPLACE(email_signature, $1, $2) WHERE email_signature LIKE $3',
      [from, to, `%${from}%`]
    );
  }
  console.log('  ✓ Signatures email mises à jour');
}

/**
 * Fonction principale d'auto-initialisation
 */
async function autoInitDatabase(pool) {
  const client = await pool.connect();

  try {
    console.log('\n═'.repeat(60));
    console.log('🚀 AUTO-INITIALISATION DE LA BASE DE DONNÉES');
    console.log('═'.repeat(60));

    await client.query('BEGIN');

    // Supprimer la contrainte FK problématique sur lead_id
    await dropLeadIdForeignKey(client);

    // Vérifier et créer toutes les tables
    for (const [tableName, schema] of Object.entries(DATABASE_SCHEMA)) {
      await ensureTable(client, tableName, schema);
    }

    // Colonnes/index Stripe pour l'idempotence des webhooks (après création des tables)
    await ensureStripeIdempotencyColumns(client);

    // project_id nullable sur maintenance_reports (rapports de contrat sans projet)
    await ensureMaintenanceReportConstraints(client);

    // Colonnes de facturation Stripe SEPA sur maintenance_contracts
    await ensureMaintenanceBillingColumns(client);

    // Colonnes de facturation Stripe sur subscriptions (abonnements libres)
    await ensureSubscriptionColumns(client);

    // Table interactions (suivi des prises de contact, leads + clients)
    await ensureInteractionsColumns(client);
    await ensureFollowupsCoherence(client);
    await ensureLeadTargetingColumns(client);

    await ensureEventRecurrenceColumns(client);

    await ensureSubscriptionPilotageColumns(client);

    await ensureObjectifParams(client);

    await ensureVeilleTables(client);

    await ensureVeilleCriteresBroaden(client);

    await ensureCrawlNoCodeBackfill(client);

    await ensureSeoTables(client);

    // Backfill : jeton opaque sur les devis existants sans token (accès public sécurisé).
    await ensureQuotePublicTokens(client);
    // Mise à jour du titre dans les signatures email déjà enregistrées
    await ensureSignatureTitleUpdate(client);

    // Seeds emails (modèles + signature par défaut) — seulement si vides
    await ensureEmailTemplatesSeed(client);
    await ensureEmailTemplatesNoOptoutSentence(client);
    await ensureEmailTemplatesTone(client);
    await ensureEmailSignatureSeed(client);
    await ensureSignatureUnsubRemoval(client);

    // Insérer les données de référence
    await ensureTvaRegimes(client);
    await ensureReferenceData(client, 'payment_methods', DATABASE_SCHEMA.payment_methods.data);
    await ensureReferenceData(client, 'settings', DATABASE_SCHEMA.settings.data);

    await client.query('COMMIT');

    console.log('\n═'.repeat(60));
    console.log('✅ BASE DE DONNÉES PRÊTE');
    console.log('═'.repeat(60));
    console.log('');

    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('\n❌ Erreur lors de l\'auto-initialisation:', error);
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { ensureOutreachTables, ensureCharteTables, autoInitDatabase, DATABASE_SCHEMA, EMAIL_TEMPLATE_SEED, EMAIL_TEMPLATE_SEED_V2, ensureEmailTemplatesTone, ensureSeoTables };   // ensureSeoTables : tests du connecteur MCP (schéma réel)
