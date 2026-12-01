/*!
 * Chat PixFeed : widget autonome, servi par le CRM (https://crm.pixfeed.net/widget/chat.js).
 * Intégration : <script src="https://crm.pixfeed.net/widget/chat.js" data-source="migration-prestashop" defer></script>
 * Attributs : data-source (page d'origine), data-welcome (message d'accueil), data-api (adresse du CRM, facultatif).
 * Aucune dépendance, aucun secret, CSS isolé (préfixe pfc- sous #pfc-root), au-dessus de tout élément du site
 * (z-index 2147483000 : menus fixes, barre d'administration WordPress). Les textes reçus sont affichés tels
 * quels (textContent) : aucun HTML n'est jamais interprété.
 */
(function () {
  'use strict';
  if (window.__pfcCharge) return;
  window.__pfcCharge = true;

  var script = document.currentScript || (function () {
    var s = document.getElementsByTagName('script');
    for (var i = s.length - 1; i >= 0; i--) if (/\/widget\/chat\.js/.test(s[i].src || '')) return s[i];
    return null;
  })();
  var attr = function (n) { return script ? script.getAttribute(n) : null; };
  var BASE = (attr('data-api') || (script && script.src ? new URL(script.src, location.href).origin : 'https://crm.pixfeed.net')).replace(/\/+$/, '');
  var API = BASE + '/api/public/chat';
  var SOURCE = attr('data-source') || location.pathname;
  var ACCUEIL = attr('data-welcome');
  var CLE = 'pfc_visiteur';

  // Identifiant anonyme : localStorage, sinon en mémoire (navigation privée, stockage bloqué).
  var stock = (function () {
    try { var k = '__pfc_t'; localStorage.setItem(k, '1'); localStorage.removeItem(k); return localStorage; } catch (e) {
      var m = {};
      return { getItem: function (k) { return m[k] || null; }, setItem: function (k, v) { m[k] = String(v); }, removeItem: function (k) { delete m[k]; } };
    }
  })();

  var etat = { visiteur: stock.getItem(CLE), dernier: 0, ouvert: false, nonLus: 0, contactConnu: false, aEcrit: false, config: null, tempsReel: null, vus: {}, luTimer: null, envoi: false };

  // ---------- styles (maquette « migration PrestaShop ») ----------
  var P = '#pfc-root ';
  var CSS = [
    '#pfc-root,#pfc-root *{box-sizing:border-box}',
    P + 'button,' + P + 'textarea,' + P + 'input{text-transform:none;letter-spacing:normal;min-height:0;box-shadow:none;margin:0}',
    P + '.pfc-ico{display:none}',
    P + '.pfc-launch{position:fixed;right:24px;bottom:24px;z-index:2147483000;display:flex;align-items:center;gap:10px;background:#8e44ad;color:#fff;border:0;border-radius:60px;padding:14px 22px 14px 16px;font:600 15px "Plus Jakarta Sans",system-ui,sans-serif;line-height:1.2;cursor:pointer;box-shadow:0 10px 30px rgba(142,68,173,.35)}',
    P + '.pfc-launch .dot{position:relative;width:10px;height:10px;border-radius:50%;background:#22c55e;flex:none}',
    P + '.pfc-launch .dot::before,' + P + '.pfc-launch .dot::after{content:"";position:absolute;inset:0;border-radius:50%;background:#22c55e;animation:pfcPulse 2s cubic-bezier(.2,.6,.4,1) infinite}',
    P + '.pfc-launch .dot::after{animation-delay:1s}',
    P + '.pfc-launch.pfc-off .dot,' + P + '.pfc-launch.pfc-off .dot::before,' + P + '.pfc-launch.pfc-off .dot::after{background:#94a3b8;animation:none}',
    '@keyframes pfcPulse{0%{transform:scale(1);opacity:.7}100%{transform:scale(3.2);opacity:0}}',
    '@media (prefers-reduced-motion:reduce){' + P + '.pfc-launch .dot::before,' + P + '.pfc-launch .dot::after{animation:none}}',
    P + '.pfc-badge{position:absolute;top:-6px;left:-6px;min-width:22px;height:22px;padding:0 6px;border-radius:11px;background:#e11d48;color:#fff;font:700 12px/22px "Plus Jakarta Sans",system-ui,sans-serif;text-align:center}',
    P + '.pfc-panel{position:fixed;right:24px;bottom:24px;z-index:2147483001;width:380px;max-height:min(640px,calc(100vh - 48px));max-height:min(640px,calc(100dvh - 48px));display:none;flex-direction:column;background:#fff;border-radius:22px;box-shadow:0 24px 60px rgba(15,23,42,.25);overflow:hidden;font-family:"Plus Jakarta Sans",system-ui,sans-serif;color:#0f172a;text-align:left}',
    P + '.pfc-panel.open{display:flex}',
    P + '.pfc-head{background:#0f172a;color:#fff;padding:18px 20px;display:flex;align-items:center;gap:12px}',
    P + '.pfc-av{width:40px;height:40px;border-radius:50%;background:#fff;display:flex;align-items:center;justify-content:center;flex:none;overflow:hidden}',
    P + '.pfc-av img{width:26px!important;height:26px!important;min-width:0!important;max-width:none!important;object-fit:contain!important;display:block;border:0!important;margin:0!important;padding:0!important;box-shadow:none!important;border-radius:0!important}',
    P + '.pfc-head h4{margin:0;font:600 16px "Sora",system-ui,sans-serif;color:#fff;line-height:1.3}',
    P + '.pfc-head p{margin:2px 0 0;font-size:13px;color:#cbd5e1;line-height:1.4}',
    P + '.pfc-close{margin-left:auto;background:none;border:0;color:#fff;font-size:24px;line-height:1;cursor:pointer;padding:4px}',
    P + '.pfc-body{flex:1;overflow-y:auto;padding:20px;background:#f5f0e8;display:flex;flex-direction:column;gap:14px;min-height:220px}',
    P + '.pfc-msg{max-width:85%;font-size:14.5px;line-height:1.5}',
    P + '.pfc-msg .who{display:block;font:600 11.5px "Sora",system-ui,sans-serif;letter-spacing:.04em;text-transform:uppercase;color:#64748b;margin-bottom:4px}',
    P + '.pfc-msg .bub{padding:11px 14px;border-radius:16px;white-space:pre-wrap;overflow-wrap:anywhere}',
    P + '.pfc-msg.them .bub{background:#fff;color:#0f172a;border-bottom-left-radius:4px}',
    P + '.pfc-msg.me{align-self:flex-end;text-align:right}',
    P + '.pfc-msg.me .bub{background:#8e44ad;color:#fff;border-bottom-right-radius:4px;text-align:left}',
    P + '.pfc-msg.me.pfc-attente .bub{opacity:.6}',
    P + '.pfc-contact{display:flex;gap:8px;margin-top:8px}',
    P + '.pfc-contact input{flex:1;min-width:0;border:1px solid #e2dccf;border-radius:60px;padding:9px 14px;font:14px "Plus Jakarta Sans",system-ui,sans-serif;background:#fff;color:#0f172a}',
    P + '.pfc-contact button{border:0;border-radius:60px;background:#0f172a;color:#fff;padding:9px 16px;font:600 13px "Plus Jakarta Sans",system-ui,sans-serif;cursor:pointer}',
    P + '.pfc-input{display:flex;gap:10px;padding:14px 16px;background:#fff;align-items:flex-end;margin:0}',
    // Champ sur une ligne au départ (20 px + 22 de marges + 2 de bordure = 44 px, la hauteur du bouton), sans barre de
    // défilement ; il grandit pendant la saisie jusqu'à 4 lignes, puis seulement défile (voir ajusterChamp).
    P + '.pfc-input textarea{box-sizing:border-box!important;flex:1;display:block;resize:none;border:1px solid #e2dccf;border-radius:18px;padding:11px 14px;font:14.5px "Plus Jakarta Sans",system-ui,sans-serif;line-height:20px;height:44px;min-height:44px;max-height:104px;overflow-y:hidden;overflow-x:hidden;outline:none;background:#fff;color:#0f172a;white-space:pre-wrap;overflow-wrap:break-word}',
    P + '.pfc-input textarea:focus{border-color:#8e44ad}',
    P + '.pfc-send{width:44px;height:44px;border-radius:50%;border:0;background:#8e44ad;color:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;flex:none;padding:0}',
    P + '.pfc-send:disabled{opacity:.5;cursor:default}',
    P + '.pfc-piege{position:absolute;left:-10000px;top:auto;width:1px;height:1px;overflow:hidden}',
    P + '.pfc-err{padding:0 16px 8px;background:#fff;color:#b91c1c;font-size:13px}',
    P + '.pfc-alt{padding:4px 16px 12px;background:#fff;font-size:13px;color:#64748b;display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
    P + '.pfc-alt .pfc-alt-lbl{flex-basis:100%}',
    P + '.pfc-alt a{flex:1;justify-content:center;white-space:nowrap;display:inline-flex;align-items:center;gap:6px;padding:8px 10px;border-radius:60px;background:#f5f0e8;color:#0f172a;text-decoration:none;font-weight:600;font-size:13px}',
    P + '.pfc-alt a:hover{background:#ece4d6}',
    P + '.pfc-legal{padding:0 16px 14px;background:#fff;font-size:11.5px;line-height:1.4;color:#94a3b8}',
    P + '.pfc-legal a{color:#64748b;text-decoration:underline}',
    P + '.pfc-wa-top{display:none}',
    '@media (max-width:1023px){' + P + '.pfc-launch{width:58px;height:58px;padding:0;justify-content:center;border-radius:50%}' + P + '.pfc-launch .pfc-lbl{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}' + P + '.pfc-launch .pfc-ico{display:block}' + P + '.pfc-launch .dot{position:absolute;top:3px;right:3px;width:13px;height:13px;border:2px solid #fff}}',
    '@media (max-width:640px){' + P + '.pfc-launch{right:16px;bottom:16px}' + P + '.pfc-panel{right:0;bottom:0;top:0;left:0;width:100%;max-height:none;height:100%;height:100dvh;border-radius:0}' + P + '.pfc-wa-top{display:flex;align-items:center;justify-content:center;gap:8px;margin:0 16px;padding:12px;border-radius:60px;background:#25d366;color:#fff;text-decoration:none;font-weight:600;font-size:14.5px}' + P + '.pfc-wa-top-wrap{background:#fff;padding:12px 0 0}' + P + '.pfc-alt .pfc-wa{display:none}' + P + '.pfc-input textarea{font-size:16px;line-height:22px;height:46px;min-height:46px;max-height:112px}}'
  ].join('\n');

  var ICONES = {
    bulle: '<svg class="pfc-ico" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-5A8 8 0 1 1 21 12z"/></svg>',
    logo: '<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><rect x="2" y="2" width="18" height="5" rx="1.5" fill="#8e44ad"/><rect x="2" y="9" width="12" height="5" rx="1.5" fill="#8e44ad"/><rect x="2" y="16" width="6" height="5" rx="1.5" fill="#b57edc"/></svg>',
    envoyer: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>',
    whatsapp: '<svg width="16" height="16" viewBox="0 0 24 24" fill="#25d366" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm5.3 14.1c-.2.6-1.3 1.2-1.8 1.2-.5.1-1 .2-3.3-.7-2.8-1.1-4.5-4-4.7-4.2-.1-.2-1.1-1.5-1.1-2.9s.7-2.1 1-2.4c.3-.3.6-.3.8-.3h.6c.2 0 .4 0 .6.5l.9 2.1c.1.2.1.4 0 .6l-.4.6-.4.5c-.1.1-.3.3-.1.6.2.3.8 1.3 1.7 2.1 1.1 1 2.1 1.3 2.4 1.5.3.1.5.1.6-.1l.9-1c.2-.3.4-.2.7-.1l2 1c.3.1.5.2.5.3.1.1.1.6-.1 1.2z"/></svg>',
    messenger: '<svg width="16" height="16" viewBox="0 0 24 24" fill="#0084ff" aria-hidden="true"><path d="M12 2C6.4 2 2 6.1 2 11.7c0 2.9 1.2 5.5 3.2 7.3v3.5l3-1.7c1.2.3 2.4.5 3.8.5 5.6 0 10-4.1 10-9.6S17.6 2 12 2zm1 12.9-2.5-2.7-5 2.7 5.5-5.8 2.6 2.7 4.9-2.7-5.5 5.8z"/></svg>',
    instagram: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#d62976" stroke-width="2" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r="1" fill="#d62976"/></svg>'
  };
  var NOMS = { whatsapp: 'WhatsApp', messenger: 'Messenger', instagram: 'Instagram' };

  // ---------- outils ----------
  function el(tag, cls, texte) { var e = document.createElement(tag); if (cls) e.className = cls; if (texte != null) e.textContent = texte; return e; }
  function api(methode, chemin, corps) {
    return fetch(API + chemin, { method: methode, mode: 'cors', credentials: 'omit', headers: corps ? { 'Content-Type': 'application/json' } : {}, body: corps ? JSON.stringify(corps) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.message || 'Une erreur est survenue, réessayez.'); return j; }); });
  }
  var q = function (o) { return Object.keys(o).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(o[k]); }).join('&'); };

  // ---------- interface ----------
  var ui = {};
  function construire() {
    var st = el('style'); st.textContent = CSS; document.head.appendChild(st);
    var root = el('div'); root.id = 'pfc-root';
    ui.lanceur = el('button', 'pfc-launch'); ui.lanceur.type = 'button'; ui.lanceur.setAttribute('aria-label', 'Une question ? Ouvrir le chat');
    ui.lanceur.innerHTML = ICONES.bulle;
    ui.point = el('span', 'dot'); ui.lanceur.appendChild(ui.point);
    ui.lanceur.appendChild(el('span', 'pfc-lbl', 'Une question ?'));
    ui.badge = el('span', 'pfc-badge'); ui.badge.hidden = true; ui.lanceur.appendChild(ui.badge);
    ui.lanceur.addEventListener('click', ouvrir);

    ui.panneau = el('div', 'pfc-panel'); ui.panneau.setAttribute('role', 'dialog'); ui.panneau.setAttribute('aria-label', 'Discuter avec PixFeed');
    var tete = el('div', 'pfc-head');
    // Logo PixFeed servi par le CRM (jamais depuis le WordPress) ; repli sur l'icône si l'image ne vient pas.
    var av = el('div', 'pfc-av');
    var logo = el('img'); logo.src = BASE + '/widget/logo-pixfeed.png'; logo.alt = 'PixFeed'; logo.width = 26; logo.height = 26; logo.decoding = 'async';
    logo.addEventListener('error', function () { av.innerHTML = ICONES.logo; });
    av.appendChild(logo); tete.appendChild(av);
    var t = el('div'); ui.titre = el('h4', null, "L'équipe PixFeed"); ui.entete = el('p', null, ''); t.appendChild(ui.titre); t.appendChild(ui.entete); tete.appendChild(t);
    var fermer = el('button', 'pfc-close', '×'); fermer.type = 'button'; fermer.setAttribute('aria-label', 'Fermer'); fermer.addEventListener('click', fermerPanneau); tete.appendChild(fermer);
    ui.panneau.appendChild(tete);
    ui.corps = el('div', 'pfc-body'); ui.corps.setAttribute('aria-live', 'polite'); ui.panneau.appendChild(ui.corps);
    ui.waHaut = el('div', 'pfc-wa-top-wrap'); ui.waHaut.hidden = true; ui.panneau.appendChild(ui.waHaut);

    var f = el('form', 'pfc-input'); f.setAttribute('novalidate', '');
    ui.texte = el('textarea'); ui.texte.rows = 1; ui.texte.maxLength = 2000; ui.texte.placeholder = 'Écrivez votre message'; ui.texte.setAttribute('aria-label', 'Votre message');
    ui.texte.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); envoyer(); } });
    ui.texte.addEventListener('input', ajusterChamp);
    f.appendChild(ui.texte);
    var piege = el('div', 'pfc-piege'); piege.setAttribute('aria-hidden', 'true');
    ui.piege = el('input'); ui.piege.type = 'text'; ui.piege.name = 'site_web'; ui.piege.tabIndex = -1; ui.piege.autocomplete = 'off'; piege.appendChild(ui.piege); f.appendChild(piege);
    ui.bouton = el('button', 'pfc-send'); ui.bouton.type = 'submit'; ui.bouton.setAttribute('aria-label', 'Envoyer'); ui.bouton.innerHTML = ICONES.envoyer; f.appendChild(ui.bouton);
    f.addEventListener('submit', function (e) { e.preventDefault(); envoyer(); });
    ui.panneau.appendChild(f);
    ui.erreur = el('div', 'pfc-err'); ui.erreur.hidden = true; ui.erreur.setAttribute('role', 'alert'); ui.panneau.appendChild(ui.erreur);
    ui.alt = el('div', 'pfc-alt'); ui.alt.hidden = true; ui.panneau.appendChild(ui.alt);
    ui.legal = el('div', 'pfc-legal'); ui.legal.appendChild(document.createTextNode('Ne partagez jamais de mot de passe dans ce chat. '));
    ui.politique = el('a', null, 'Confidentialité'); ui.politique.href = 'https://pixfeed.net/politique-de-confidentialite/'; ui.politique.target = '_blank'; ui.politique.rel = 'noopener';
    ui.legal.appendChild(ui.politique); ui.panneau.appendChild(ui.legal);

    root.appendChild(ui.lanceur); root.appendChild(ui.panneau);
    document.body.appendChild(root);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && etat.ouvert) fermerPanneau(); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden && etat.ouvert) marquerLu(); });
  }

  function appliquerConfig(c) {
    etat.config = c;
    ui.titre.textContent = c.titre || "L'équipe PixFeed";
    ui.entete.textContent = c.entete || '';
    ui.lanceur.classList.toggle('pfc-off', !c.disponible);
    if (c.politique_url) ui.politique.href = c.politique_url;
    ui.alt.innerHTML = ''; ui.waHaut.innerHTML = '';
    var canaux = (c.canaux || []).filter(function (x) { return NOMS[x.canal] && /^https:\/\//.test(x.lien); });
    ui.alt.hidden = !canaux.length;
    if (canaux.length) ui.alt.appendChild(el('span', 'pfc-alt-lbl', 'Ou écrivez-nous sur'));
    canaux.forEach(function (x) {
      var a = el('a', x.canal === 'whatsapp' ? 'pfc-wa' : null); a.href = x.lien; a.target = '_blank'; a.rel = 'noopener';
      a.innerHTML = ICONES[x.canal]; a.appendChild(document.createTextNode(' ' + NOMS[x.canal])); ui.alt.appendChild(a);
      if (x.canal === 'whatsapp') {
        var h = el('a', 'pfc-wa-top'); h.href = x.lien; h.target = '_blank'; h.rel = 'noopener';
        h.innerHTML = ICONES.whatsapp.replace('fill="#25d366"', 'fill="#fff"'); h.appendChild(document.createTextNode(' Écrire sur WhatsApp'));
        ui.waHaut.appendChild(h); ui.waHaut.hidden = false;
      }
    });
    if (!ui.accueil) { ui.accueil = bulle('them', 'PixFeed', ACCUEIL || c.accueil || ''); ui.corps.insertBefore(ui.accueil, ui.corps.firstChild); }
  }

  function bulle(cote, qui, texte) {
    var d = el('div', 'pfc-msg ' + cote);
    d.appendChild(el('span', 'who', qui));
    d.appendChild(el('div', 'bub', texte));
    return d;
  }
  function defiler() { ui.corps.scrollTop = ui.corps.scrollHeight; }
  // Hauteur du champ : une ligne au départ, grandit avec le texte jusqu'à 4 lignes ; au-delà seulement, il défile.
  // hauteur = scrollHeight + (offsetHeight - clientHeight) : la bordure réelle est mesurée (quel que soit le
  // box-sizing imposé par le thème), sinon il manque 2 px et Windows affiche ses flèches de défilement.
  function ajusterChamp() {
    var t = ui.texte, cs = window.getComputedStyle(t);
    var ligne = parseFloat(cs.lineHeight) || 20;
    var marges = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    t.style.overflowY = 'hidden';
    t.style.height = '0px';                       // mesure du contenu seul (scrollHeight ne descend pas sous la boîte)
    var cadre = t.offsetHeight - t.clientHeight;  // bordures (et rien d'autre : défilement masqué)
    var min = Math.ceil(ligne + marges + cadre), max = Math.ceil(4 * ligne + marges + cadre);
    var voulu = Math.max(min, t.scrollHeight + cadre);
    t.style.minHeight = min + 'px'; t.style.maxHeight = max + 'px';   // plafonds recalculés avec la vraie bordure
    t.style.height = Math.min(voulu, max) + 'px';
    t.style.overflowY = voulu > max ? 'auto' : 'hidden';
  }
  function afficher(m) {
    if (m.id && etat.vus[m.id]) return null;
    if (m.id) { etat.vus[m.id] = true; if (m.id > etat.dernier) etat.dernier = m.id; }
    var d = bulle(m.auteur === 'visiteur' ? 'me' : 'them', m.auteur === 'visiteur' ? 'Vous' : 'PixFeed', m.texte);
    ui.corps.appendChild(d); defiler();
    if (m.auto) ui.derniereAuto = d;   // la demande d'email : le champ s'y raccroche au retour du visiteur
    return d;
  }
  function formulaireContact(dans) {
    if (etat.contactConnu || ui.formContact) return;
    var hote = dans || bulle('them', 'PixFeed', 'Laissez votre email ou votre téléphone pour recevoir la réponse si vous quittez la page.');
    if (!dans) ui.corps.appendChild(hote);
    var f = el('form', 'pfc-contact'); f.setAttribute('novalidate', '');
    var i = el('input'); i.type = 'text'; i.placeholder = 'Email ou téléphone'; i.autocomplete = 'email'; i.maxLength = 200; i.setAttribute('aria-label', 'Email ou téléphone');
    var b = el('button', null, 'Valider'); b.type = 'submit';
    f.appendChild(i); f.appendChild(b);
    f.addEventListener('submit', function (e) {
      e.preventDefault();
      var v = i.value.trim(); if (!v) return;
      b.disabled = true;
      api('POST', '/contact', { visiteur_id: etat.visiteur, contact: v }).then(function (r) {
        etat.contactConnu = true; f.parentNode && f.parentNode.removeChild(f); ui.formContact = null;
        if (r.message) afficher(r.message);
      }).catch(function (x) { b.disabled = false; erreur(x.message); });
    });
    hote.querySelector('.bub').appendChild(f);
    ui.formContact = f; defiler();
  }
  function erreur(t) {
    ui.erreur.textContent = t; ui.erreur.hidden = false;
    clearTimeout(ui.erreurT); ui.erreurT = setTimeout(function () { ui.erreur.hidden = true; }, 7000);
  }
  function badge() { ui.badge.hidden = !etat.nonLus; ui.badge.textContent = etat.nonLus > 9 ? '9+' : String(etat.nonLus); }

  // ---------- échanges avec le CRM ----------
  function recevoir(liste) {
    (liste || []).forEach(function (m) {
      var d = afficher(m);
      if (d && m.auteur !== 'visiteur' && (!etat.ouvert || document.hidden)) etat.nonLus += 1;
    });
    badge();
    if (etat.ouvert && !document.hidden) marquerLu();
  }
  function marquerLu() {
    if (!etat.visiteur || !etat.dernier) return;
    clearTimeout(etat.luTimer);
    etat.luTimer = setTimeout(function () { api('POST', '/lu', { visiteur_id: etat.visiteur, jusqua: etat.dernier }).catch(function () {}); }, 800);
  }
  // Temps réel : SSE ; sans « prêt » en 5 s (proxy qui retient le flux) ou sans EventSource : attente longue.
  function tempsReel() {
    if (etat.tempsReel || !etat.visiteur) return;
    if (!window.EventSource) return attenteLongue();
    etat.tempsReel = 'sse';
    var pret = false;
    var es = new EventSource(API + '/flux?' + q({ visiteur_id: etat.visiteur, apres: etat.dernier }));
    var t = setTimeout(function () { if (!pret) { es.close(); attenteLongue(); } }, 5000);
    es.addEventListener('pret', function () { pret = true; clearTimeout(t); });
    es.addEventListener('messages', function (e) { try { recevoir(JSON.parse(e.data)); } catch (x) { /* ignoré */ } });
    es.onerror = function () { if (!pret) { clearTimeout(t); es.close(); attenteLongue(); } };
  }
  function attenteLongue() {
    etat.tempsReel = 'attente';
    var boucle = function () {
      api('GET', '/messages?' + q({ visiteur_id: etat.visiteur, apres: etat.dernier, attendre: 1 }))
        .then(function (r) { recevoir(r.messages); setTimeout(boucle, 300); })
        .catch(function () { setTimeout(boucle, 8000); });
    };
    boucle();
  }
  function charger(corps) {
    return api('POST', '/conversation', corps).then(function (r) {
      etat.visiteur = r.visiteur_id; stock.setItem(CLE, r.visiteur_id);
      (r.messages || []).forEach(function (m) { afficher(m); if (m.auteur === 'visiteur') etat.aEcrit = true; });
      etat.contactConnu = !!(r.conversation && r.conversation.contact_connu);
      // Email pas encore laissé : le champ revient sous la demande déjà affichée (jamais une seconde demande).
      if (r.conversation) { tempsReel(); if (etat.aEcrit && !etat.contactConnu) formulaireContact(ui.derniereAuto || null); }
      return r;
    });
  }
  function envoyer() {
    var v = ui.texte.value.trim();
    if (!v || etat.envoi) return;
    etat.envoi = true; ui.bouton.disabled = true;
    var d = bulle('me pfc-attente', 'Vous', v); ui.corps.appendChild(d); defiler();
    ui.texte.value = ''; ajusterChamp();
    (etat.visiteur ? Promise.resolve() : charger({}))
      .then(function () { return api('POST', '/messages', { visiteur_id: etat.visiteur, texte: v, source: SOURCE, page_url: location.href.split('#')[0], site_web: ui.piege.value }); })
      .then(function (r) {
        d.classList.remove('pfc-attente');
        if (r.message && r.message.id) { etat.vus[r.message.id] = true; if (r.message.id > etat.dernier) etat.dernier = r.message.id; }
        etat.aEcrit = true;
        if (r.auto) { var a = afficher(r.auto); if (r.demander_contact && a) formulaireContact(a); }
        tempsReel();
      })
      .catch(function (x) { d.parentNode && d.parentNode.removeChild(d); ui.texte.value = v; ajusterChamp(); erreur(x.message); })
      .then(function () { etat.envoi = false; ui.bouton.disabled = false; });
  }

  function ouvrir() {
    etat.ouvert = true; ui.panneau.classList.add('open'); ui.lanceur.style.display = 'none';
    etat.nonLus = 0; badge(); marquerLu(); defiler(); ajusterChamp();
    setTimeout(function () { ui.texte.focus(); }, 50);
  }
  function fermerPanneau() { etat.ouvert = false; ui.panneau.classList.remove('open'); ui.lanceur.style.display = ''; }

  // ---------- démarrage ----------
  function demarrer() {
    construire();
    api('GET', '/config').then(appliquerConfig).catch(function () { appliquerConfig({ titre: "L'équipe PixFeed", entete: '', disponible: false, canaux: [] }); });
    // Lien « rouvrir la conversation » reçu par email : ?pfc=jeton
    var reprise = null;
    try { var u = new URL(location.href); reprise = u.searchParams.get('pfc'); if (reprise) { u.searchParams.delete('pfc'); history.replaceState(null, '', u.pathname + u.search + u.hash); } } catch (e) { /* ignoré */ }
    if (reprise) charger({ reprise: reprise }).then(ouvrir).catch(function (x) { ouvrir(); erreur(x.message); });
    else if (etat.visiteur) charger({ visiteur_id: etat.visiteur }).catch(function () { /* hors ligne : on réessaiera au premier message */ });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', demarrer); else demarrer();
})();
