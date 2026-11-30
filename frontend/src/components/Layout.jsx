// src/components/Layout.jsx
import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useTheme } from '../contexts/ThemeContext';
import { remindersAPI } from '../services/api';

// Utiliser les icônes de React Icons (Feather Icons)
import { FiGrid as DashboardIcon } from 'react-icons/fi';
import { FiBriefcase as PortefeuilleIcon } from 'react-icons/fi';
import { FiCalendar as CalendarIcon } from 'react-icons/fi';
import { FiDollarSign as RevenuesIcon } from 'react-icons/fi';
import { FiActivity as ActivitiesIcon } from 'react-icons/fi';
import { FiTarget as GoalsIcon } from 'react-icons/fi';
import { FiBarChart2 as ReportsIcon } from 'react-icons/fi';
import { FiFileText as QuotesIcon } from 'react-icons/fi';
import { FiFile as InvoicesIcon } from 'react-icons/fi';
import { FiLogOut as LogoutIcon } from 'react-icons/fi';
import { FiBell, FiSettings, FiTool as MaintenanceIcon } from 'react-icons/fi';
import { FiShare2 as SeoIcon } from 'react-icons/fi';
import { FiMessageSquare as MessagerieIcon } from 'react-icons/fi';
import { abonnerMessagerie, sonNouveauMessage } from '../services/messagerieLive';

// Import des modals
import RemindersModal from './reminders/RemindersModal';
import SearchModal from './search/SearchModal';
import { FiSearch } from 'react-icons/fi';

const Layout = ({ children }) => {
  const location = useLocation();
  const navigate = useNavigate();
  const { logout } = useAuth();
  const { theme } = useTheme();
  const [activeModule, setActiveModule] = useState('/dashboard');
  const [menuOpen, setMenuOpen] = useState(false);
  const [remindersOpen, setRemindersOpen] = useState(false);
  const [reminderCount, setReminderCount] = useState({ active: 0, overdue: 0 });
  const [searchOpen, setSearchOpen] = useState(false);
  const [chatNonLus, setChatNonLus] = useState(0);

  // Messagerie : messages non lus en direct (pastille, titre de l'onglet, petit son à l'arrivée).
  useEffect(() => {
    let avant = null;
    const titre = document.title.replace(/^\(\d+\) /, '');
    const stop = abonnerMessagerie((r) => {
      setChatNonLus(r.non_lus || 0);
      document.title = r.non_lus ? `(${r.non_lus}) ${titre}` : titre;
      if (avant !== null && r.non_lus > avant) sonNouveauMessage();
      avant = r.non_lus;
    });
    return () => { stop(); document.title = titre; };
  }, []);

  useEffect(() => {
    setActiveModule(location.pathname);
  }, [location]);

  // Charger le nombre de rappels
  useEffect(() => {
    const fetchReminderCount = async () => {
      try {
        const count = await remindersAPI.getCount();
        setReminderCount(count);
      } catch (error) {
        console.error('Erreur lors du chargement du nombre de rappels:', error);
      }
    };

    fetchReminderCount();

    // Rafraîchir toutes les 30 secondes
    const interval = setInterval(fetchReminderCount, 30000);

    return () => clearInterval(interval);
  }, []);

  // Rafraîchir le compteur après fermeture du modal
  const handleRemindersClose = async () => {
    setRemindersOpen(false);
    try {
      const count = await remindersAPI.getCount();
      setReminderCount(count);
    } catch (error) {
      console.error('Erreur lors du rafraîchissement du nombre de rappels:', error);
    }
  };

  // Raccourci clavier pour la recherche (Ctrl+K / Cmd+K)
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setSearchOpen(true);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const navigationItems = [
    { path: '/dashboard', label: 'Dashboard', icon: <DashboardIcon /> },
    { path: '/portefeuille', label: 'Portefeuille', icon: <PortefeuilleIcon /> },
    { path: '/messagerie', label: chatNonLus ? `Messagerie (${chatNonLus})` : 'Messagerie', icon: <MessagerieIcon /> },
    { path: '/maintenance', label: 'Maintenance', icon: <MaintenanceIcon /> },
    { path: '/quotes', label: 'Devis', icon: <QuotesIcon /> },
    { path: '/invoices', label: 'Finances', icon: <InvoicesIcon /> },
    { path: '/calendar', label: 'Calendrier', icon: <CalendarIcon /> },
    { path: '/revenues', label: 'Revenus', icon: <RevenuesIcon /> },
    { path: '/activities', label: 'Activités', icon: <ActivitiesIcon /> },
    { path: '/goals', label: 'Objectifs', icon: <GoalsIcon /> },
    { path: '/seo', label: 'SEO', icon: <SeoIcon /> },
    { path: '/reports', label: 'Rapports', icon: <ReportsIcon /> },
    // Ajouter l'option de déconnexion
    { path: '/logout', label: 'Déconnexion', icon: <LogoutIcon />, isLogout: true }
  ];

  const handleNavigation = (path, isLogout) => {
    if (isLogout) {
      if (window.confirm('Êtes-vous sûr de vouloir vous déconnecter ?')) {
        logout();
        navigate('/login');
      }
    } else {
      navigate(path);
    }
    setMenuOpen(false);
  };

  // Variantes d'animation pour le menu de navigation
  const menuVariants = {
    closed: {
      scale: 0.8,
      opacity: 0,
      transition: {
        staggerChildren: 0.05,
        staggerDirection: -1
      }
    },
    open: {
      scale: 1,
      opacity: 1,
      transition: {
        delayChildren: 0.1,
        staggerChildren: 0.05
      }
    }
  };

  const itemVariants = {
    closed: { y: 20, opacity: 0 },
    open: { y: 0, opacity: 1 }
  };

  // Variantes pour le bouton principal - taille fixe pour garder le centrage
  const mainButtonVariants = {
    default: {
      width: "4rem",
      height: "4rem",
      scale: 1
    },
    menuOpen: {
      width: "4rem",
      height: "4rem",
      scale: 0.7
    }
  };


  return (
    <div className="flex h-screen app-bg text-text-primary overflow-hidden">
      {/* Barre de recherche en haut à gauche - Position fixe pour visibilité constante */}
      <motion.button
        className="fixed top-4 left-4 z-50 px-4 py-2 sm:px-6 sm:py-3 bg-surface/80 backdrop-blur-md border border-purple-500/30 rounded-full flex items-center gap-2 sm:gap-3 shadow-xl hover:bg-surface/90 transition-all"
        whileHover={{ scale: 1.05 }}
        whileTap={{ scale: 0.95 }}
        onClick={() => setSearchOpen(true)}
      >
        <FiSearch className="text-lg sm:text-xl text-indigo-300" />
        <span className="hidden sm:inline text-sm text-text-muted">Rechercher...</span>
        <kbd className="hidden sm:inline px-2 py-1 bg-surface-muted/50 border border-border rounded text-xs text-text-muted">
          Ctrl+K
        </kbd>
      </motion.button>

      {/* Messagerie : pastille des messages non lus (chat du site) */}
      <motion.button
        className="crm-header-orb fixed top-4 right-36 z-50 w-12 h-12 sm:w-14 sm:h-14 bg-surface-strong rounded-full flex items-center justify-center shadow-xl hover:bg-border-strong transition-all"
        whileHover={{ scale: 1.1 }}
        whileTap={{ scale: 0.95 }}
        onClick={() => navigate('/messagerie')}
        title={chatNonLus ? `${chatNonLus} message(s) non lu(s)` : 'Messagerie'}
      >
        <MessagerieIcon className="text-xl sm:text-2xl" />
        {chatNonLus > 0 && (
          <span className="absolute -top-1 -right-1 bg-rose-500 text-white text-xs font-bold rounded-full w-5 h-5 sm:w-6 sm:h-6 flex items-center justify-center">
            {chatNonLus > 9 ? '9+' : chatNonLus}
          </span>
        )}
      </motion.button>

      {/* Bouton Paramètres en haut à droite */}
      <motion.button
        className="crm-header-orb fixed top-4 right-20 z-50 w-12 h-12 sm:w-14 sm:h-14 bg-surface-strong rounded-full flex items-center justify-center shadow-xl hover:bg-border-strong transition-all"
        whileHover={{ scale: 1.1 }}
        whileTap={{ scale: 0.95 }}
        onClick={() => navigate('/settings')}
        title="Paramètres"
      >
        <FiSettings className="text-xl sm:text-2xl" />
      </motion.button>

      {/* Badge de notifications en haut à droite - Position fixe pour visibilité constante */}
      <motion.button
        className="crm-header-orb fixed top-4 right-4 z-50 w-12 h-12 sm:w-14 sm:h-14 bg-indigo-600 rounded-full flex items-center justify-center shadow-xl hover:bg-indigo-700 transition-all"
        whileHover={{ scale: 1.1 }}
        whileTap={{ scale: 0.95 }}
        onClick={() => setRemindersOpen(true)}
      >
        <FiBell className="text-xl sm:text-2xl" />
        {reminderCount.overdue > 0 && (
          <motion.div
            className="absolute -top-1 -right-1 bg-rose-500 text-white text-xs font-bold rounded-full w-5 h-5 sm:w-6 sm:h-6 flex items-center justify-center"
            initial={{ scale: 0 }}
            animate={{ scale: 1 }}
            transition={{ type: "spring", stiffness: 500 }}
          >
            {reminderCount.overdue > 9 ? '9+' : reminderCount.overdue}
          </motion.div>
        )}
      </motion.button>

      {/* Modal de recherche */}
      <AnimatePresence>
        {searchOpen && (
          <SearchModal
            onClose={() => setSearchOpen(false)}
          />
        )}
      </AnimatePresence>

      {/* Modal des rappels */}
      <AnimatePresence>
        {remindersOpen && (
          <RemindersModal
            onClose={handleRemindersClose}
          />
        )}
      </AnimatePresence>

      {/* Navigation innovante circulaire */}
      <motion.div
        className="fixed bottom-6 right-6 z-40"
        initial={false}
        animate={menuOpen ? "open" : "closed"}
      >
        {/* Overlay de fond quand le menu est ouvert */}
        <AnimatePresence>
          {menuOpen && (
            <motion.div
              className="fixed inset-0 bg-black/30 backdrop-blur-sm"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setMenuOpen(false)}
              style={{ zIndex: -1 }}
            />
          )}
        </AnimatePresence>

        <motion.div
          className="crm-fab relative z-20 flex items-center justify-center shadow-xl bg-indigo-600 rounded-full cursor-pointer"
          variants={mainButtonVariants}
          animate={menuOpen ? "menuOpen" : "default"}
          transition={{ duration: 0.3, type: "spring", stiffness: 300 }}
          whileTap={{ scale: 0.9 }}
          onClick={() => setMenuOpen(!menuOpen)}
        >
          <motion.span
            className="text-2xl font-light select-none"
            animate={{ rotate: menuOpen ? 135 : 0 }}
            transition={{ duration: 0.3 }}
          >
            +
          </motion.span>
        </motion.div>

        {/* Menu circulaire desktop */}
        <AnimatePresence>
          {menuOpen && (
            <motion.div
              className="absolute hidden lg:block"
              style={{ bottom: '4rem', right: '4rem' }}
              variants={menuVariants}
              initial="closed"
              animate="open"
              exit="closed"
            >
              <motion.div
                className="relative"
                style={{ width: '420px', height: '420px' }}
              >
                {navigationItems.map((item, index) => {
                  // Position des éléments en cercle - rayon augmenté pour 13 items
                  const angle = (index * (2 * Math.PI / navigationItems.length)) - Math.PI/2;
                  const radius = 190;
                  const x = Math.cos(angle) * radius;
                  const y = Math.sin(angle) * radius;

                  // Style spécial pour le bouton de déconnexion
                  const isLogoutButton = item.isLogout === true;
                  const isItemActive = activeModule === item.path;
                  let buttonStyle;
                  if (isLogoutButton) {
                    buttonStyle = 'bg-rose-600 text-white hover:bg-rose-700';
                  } else if (theme === 'clair') {
                    // Clair : cercle blanc + bordure + icone violette ; actif = violet plein.
                    buttonStyle = isItemActive
                      ? 'bg-accent text-white'
                      : 'bg-surface border border-border text-accent hover:bg-surface-muted';
                  } else {
                    buttonStyle = isItemActive ? 'bg-white text-indigo-800' : 'bg-indigo-700 text-white';
                  }

                  return (
                    <motion.div
                      key={item.path}
                      className={`crm-menu-orb absolute w-14 h-14 rounded-full flex items-center justify-center cursor-pointer shadow-lg ${buttonStyle}`}
                      data-active={activeModule === item.path ? "true" : "false"}
                      data-logout={isLogoutButton ? "true" : "false"}
                      style={{
                        left: `calc(50% + ${x}px - 28px)`,
                        top: `calc(50% + ${y}px - 28px)`
                      }}
                      variants={itemVariants}
                      whileHover={{ scale: 1.1 }}
                      onClick={() => handleNavigation(item.path, item.isLogout)}
                    >
                      {item.icon}
                      <motion.span
                        className="crm-menu-label absolute top-full mt-2 whitespace-nowrap text-sm font-medium text-text-primary bg-surface/70 px-2 py-1 rounded-md"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        transition={{ delay: 0.1 }}
                      >
                        {item.label}
                      </motion.span>
                    </motion.div>
                  );
                })}
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Menu mobile/tablette - panneau coulissant en grille */}
        <AnimatePresence>
          {menuOpen && (
            <motion.div
              className="fixed inset-x-0 bottom-0 lg:hidden z-50"
              initial={{ y: '100%' }}
              animate={{ y: 0 }}
              exit={{ y: '100%' }}
              transition={{ type: 'spring', damping: 25, stiffness: 300 }}
            >
              <div className="bg-surface-muted/95 backdrop-blur-xl border-t border-border rounded-t-3xl p-4 pb-8 max-h-[70vh] overflow-y-auto">
                {/* Indicateur de glissement */}
                <div className="flex justify-center mb-4">
                  <div className="w-12 h-1 bg-border-strong rounded-full" />
                </div>

                {/* Grille de navigation */}
                <div className="grid grid-cols-4 gap-3">
                  {navigationItems.map((item) => {
                    const isLogoutButton = item.isLogout === true;
                    const isActive = activeModule === item.path;

                    return (
                      <motion.button
                        key={item.path}
                        whileHover={{ scale: 1.05 }}
                        whileTap={{ scale: 0.95 }}
                        onClick={() => handleNavigation(item.path, item.isLogout)}
                        className={`flex flex-col items-center justify-center p-3 rounded-xl transition-colors ${
                          isLogoutButton
                            ? 'bg-rose-600/20 text-rose-300'
                            : isActive
                              ? 'bg-indigo-600 text-white'
                              : 'bg-surface/50 text-text-secondary hover:bg-surface-strong/50'
                        }`}
                      >
                        <span className="text-xl mb-1">{item.icon}</span>
                        <span className="text-xs font-medium truncate w-full text-center">
                          {item.label}
                        </span>
                      </motion.button>
                    );
                  })}
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>

      {/* Contenu principal avec effets de transition - CORRIGÉ */}
      <main className="flex-1 overflow-auto p-2 sm:p-4 lg:p-6 pb-0">
        <AnimatePresence mode="wait">
          <motion.div
            key={location.pathname}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            transition={{ duration: 0.3 }}
            className="h-full flex flex-col"
          >
            {children}
          </motion.div>
        </AnimatePresence>
      </main>
    </div>
  );
};

export default Layout;