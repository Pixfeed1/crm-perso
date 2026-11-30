// Messagerie : une boîte de réception (phase 1 : chat du site). Conversations, fil, réponse (vers le widget, puis par
// email si le visiteur est parti), notes internes, réponses enregistrées, disponibilité et réglages.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FiMessageSquare, FiSettings, FiBookmark, FiGlobe, FiTrash2, FiUser, FiExternalLink, FiSend, FiPhone, FiMail, FiSearch } from 'react-icons/fi';
import { messagerieAPI } from '../services/api';
import { abonnerMessagerie } from '../services/messagerieLive';
import { useToast } from '../hooks/useToast';

const CANAUX = { site: 'Chat du site', whatsapp: 'WhatsApp', messenger: 'Messenger', instagram: 'Instagram' };
const STATUTS = { ouverte: 'Ouverte', en_attente: 'En attente', close: 'Close' };
const STATUT_CLS = { ouverte: 'bg-warning-bg text-warning-text', en_attente: 'bg-neutral-bg text-neutral-text', close: 'bg-surface-strong text-text-muted' };
const JOURS = [['lun', 'Lundi'], ['mar', 'Mardi'], ['mer', 'Mercredi'], ['jeu', 'Jeudi'], ['ven', 'Vendredi'], ['sam', 'Samedi'], ['dim', 'Dimanche']];
const bouton = 'px-3 py-1.5 rounded-lg text-sm inline-flex items-center gap-1.5 disabled:opacity-50';
const champ = 'w-full bg-surface border border-border rounded-lg px-3 py-2 text-sm text-text-primary';
const heure = (d) => {
  if (!d) return '';
  const x = new Date(d);
  return x.toDateString() === new Date().toDateString() ? x.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : x.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
};
const qui = (c) => c.nom || c.lead_nom || c.email || (c.telephone ? c.telephone : 'Visiteur');

function Disponibilite() {
  const { toast } = useToast();
  const [r, setR] = useState(null);
  useEffect(() => { messagerieAPI.reglages().then(setR).catch(() => {}); }, []);
  if (!r) return null;
  const changer = async (mode) => {
    try { setR(await messagerieAPI.enregistrerReglages({ disponibilite: { mode } })); toast.success(mode === 'auto' ? 'Disponibilité selon vos plages horaires' : mode === 'disponible' ? 'Vous êtes disponible' : 'Vous êtes indisponible'); }
    catch (e) { toast.error(e.message); }
  };
  return (
    <div className="flex items-center gap-2 flex-wrap text-sm">
      <span className={`w-2.5 h-2.5 rounded-full ${r.disponible_maintenant ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'}`} />
      <span className="text-text-secondary">{r.disponible_maintenant ? 'Disponible' : 'Indisponible'}</span>
      <select value={r.disponibilite.mode} onChange={(e) => changer(e.target.value)} className="bg-surface border border-border rounded-lg px-2 py-1 text-sm text-text-primary">
        <option value="auto">Selon mes plages horaires</option>
        <option value="disponible">Disponible</option>
        <option value="indisponible">Indisponible</option>
      </select>
    </div>
  );
}

function Fil({ id, reponses, onChange }) {
  const { toast } = useToast();
  const navigate = useNavigate();
  const [d, setD] = useState(null);
  const [texte, setTexte] = useState('');
  const [note, setNote] = useState(false);
  const [busy, setBusy] = useState(false);
  const bas = useRef(null);
  const charger = useCallback(() => messagerieAPI.detail(id).then(setD).catch((e) => toast.error(e.message)), [id, toast]);
  useEffect(() => { setD(null); charger(); }, [charger]);
  useEffect(() => abonnerMessagerie(() => { if (!document.hidden) charger(); }), [charger]);
  useEffect(() => { bas.current && bas.current.scrollIntoView({ block: 'end' }); }, [d && d.messages.length]);
  if (!d) return <div className="p-6 text-sm text-text-muted">Chargement…</div>;
  const c = d.conversation;
  const envoyer = async () => {
    if (!texte.trim()) return;
    setBusy(true);
    try { await messagerieAPI.repondre(id, texte, note); setTexte(''); setNote(false); await charger(); onChange(); }
    catch (e) { toast.error(e.message); } finally { setBusy(false); }
  };
  const action = async (fn, ok) => { try { await fn(); if (ok) toast.success(ok); await charger(); onChange(); } catch (e) { toast.error(e.message); } };
  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="px-4 py-3 border-b border-border flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <div className="font-medium text-text-primary flex items-center gap-2">
            {qui(c)}
            <span className={`w-2 h-2 rounded-full ${c.visiteur_present ? 'bg-emerald-500' : 'bg-slate-400'}`} title={c.visiteur_present ? 'Sur la page en ce moment' : 'Parti'} />
          </div>
          <div className="text-xs text-text-muted mt-0.5 flex flex-wrap gap-x-3">
            <span>{CANAUX[c.canal]}{c.source ? ` · ${c.source}` : ''}</span>
            {c.email && <span className="inline-flex items-center gap-1"><FiMail size={11} />{c.email}</span>}
            {c.telephone && <span className="inline-flex items-center gap-1"><FiPhone size={11} />{c.telephone}</span>}
            {c.page_url && <a href={c.page_url} target="_blank" rel="noreferrer" className="text-accent inline-flex items-center gap-1">page <FiExternalLink size={11} /></a>}
          </div>
          {c.a_rappeler && <div className="text-xs text-warning-text mt-1">Téléphone seulement : la réponse ne peut pas lui être envoyée par email, rappelez-le s'il est parti.</div>}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <select value={c.statut} onChange={(e) => action(() => messagerieAPI.statut(id, e.target.value))} className="bg-surface border border-border rounded-lg px-2 py-1 text-sm text-text-primary">
            {Object.entries(STATUTS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          {c.lead_id
            ? <button onClick={() => navigate(`/portefeuille?tab=prospects&lead=${c.lead_id}`)} className={`${bouton} bg-surface-strong text-text-primary`}><FiUser size={14} /> {c.lead_nom || 'Fiche prospect'}</button>
            : c.email && <button onClick={() => action(() => messagerieAPI.fiche(id), 'Fiche prospect rattachée')} className={`${bouton} bg-surface-strong text-text-primary`}><FiUser size={14} /> Créer la fiche</button>}
          <button onClick={async () => {
            if (!window.confirm('Supprimer cette conversation et tous ses messages (demande du visiteur) ? La fiche prospect éventuelle reste.')) return;
            try { await messagerieAPI.supprimer(id); toast.success('Conversation supprimée'); onChange(null); } catch (e) { toast.error(e.message); }
          }} className={`${bouton} text-danger-text`} title="Supprimer"><FiTrash2 size={14} /></button>
        </div>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 space-y-3 bg-surface-strong/30">
        {d.messages.map((m) => {
          const moi = m.auteur === 'moi';
          if (m.type === 'note') return (
            <div key={m.id} className="mx-auto max-w-[85%] rounded-lg bg-warning-bg text-warning-text px-3 py-2 text-sm whitespace-pre-wrap">
              <div className="text-[11px] uppercase tracking-wide opacity-80 mb-1">Note interne · {heure(m.cree_le)}</div>{m.texte}
            </div>
          );
          return (
            <div key={m.id} className={`flex ${moi ? 'justify-end' : 'justify-start'}`}>
              <div className={`max-w-[80%] rounded-2xl px-3.5 py-2 text-sm whitespace-pre-wrap break-words ${moi ? 'bg-purple-700 text-white rounded-br-sm' : m.auteur === 'auto' ? 'bg-surface border border-dashed border-border text-text-secondary' : 'bg-surface border border-border text-text-primary rounded-bl-sm'}`}>
                {m.auteur === 'auto' && <div className="text-[11px] uppercase tracking-wide opacity-70 mb-0.5">Réponse automatique</div>}
                {m.texte}
                <div className={`text-[11px] mt-1 ${moi ? 'text-purple-200' : 'text-text-muted'}`}>
                  {heure(m.cree_le)}{moi && (m.lu_le ? ' · lu' : m.email_envoye_le ? ' · envoyé par email' : m.livraison && m.livraison.includes('échec') ? ' · email en échec' : ' · non lu')}
                </div>
              </div>
            </div>
          );
        })}
        <div ref={bas} />
      </div>
      <div className="border-t border-border p-3 space-y-2">
        <div className="flex items-center gap-3 flex-wrap text-sm">
          <label className="inline-flex items-center gap-1.5 text-text-secondary"><input type="checkbox" checked={note} onChange={(e) => setNote(e.target.checked)} /> Note interne (jamais visible du visiteur)</label>
          {reponses.length > 0 && (
            <select value="" onChange={(e) => { const r = reponses.find((x) => String(x.id) === e.target.value); if (r) setTexte((t) => (t ? `${t}\n${r.texte}` : r.texte)); }} className="bg-surface border border-border rounded-lg px-2 py-1 text-sm text-text-primary">
              <option value="">Réponse enregistrée…</option>
              {reponses.map((r) => <option key={r.id} value={r.id}>{r.titre}</option>)}
            </select>
          )}
        </div>
        <div className="flex gap-2 items-end">
          <textarea value={texte} onChange={(e) => setTexte(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) envoyer(); }} rows={3} maxLength={4000}
            placeholder={note ? 'Note pour vous seulement' : c.canal === 'site' ? 'Votre réponse (Ctrl+Entrée pour envoyer)' : 'Réponse sur ce canal : phase 2 ou 3'} className={`${champ} resize-y ${note ? 'bg-warning-bg' : ''}`} />
          <button onClick={envoyer} disabled={busy || !texte.trim()} className={`${bouton} ${note ? 'bg-warning-bg text-warning-text' : 'bg-purple-700 text-white'} py-2`}><FiSend size={14} /> {note ? 'Noter' : 'Envoyer'}</button>
        </div>
        {!note && c.canal === 'site' && !c.visiteur_present && (
          <div className="text-xs text-text-muted">{c.email ? `Visiteur parti : la réponse lui sera envoyée par email (${c.email}) si elle n'est pas lue dans les minutes qui viennent.` : 'Visiteur parti et sans email : il verra la réponse en revenant sur la page.'}</div>
        )}
      </div>
    </div>
  );
}

function Boite() {
  const { toast } = useToast();
  const [filtres, setFiltres] = useState({ canal: '', statut: '', q: '' });
  const [liste, setListe] = useState(null);
  const [sel, setSel] = useState(null);
  const [reponses, setReponses] = useState([]);
  const charger = useCallback(() => messagerieAPI.lister(filtres).then(setListe).catch((e) => toast.error(e.message)), [filtres, toast]);
  useEffect(() => { charger(); }, [charger]);
  useEffect(() => abonnerMessagerie(() => charger()), [charger]);
  useEffect(() => { messagerieAPI.reponses().then(setReponses).catch(() => {}); }, []);
  const t = liste ? liste.totaux : {};
  return (
    <div className="flex h-full min-h-0 border border-border rounded-xl overflow-hidden bg-surface">
      <div className={`w-full md:w-96 shrink-0 border-r border-border flex flex-col min-h-0 ${sel ? 'hidden md:flex' : 'flex'}`}>
        <div className="p-3 border-b border-border space-y-2">
          <div className="relative"><FiSearch className="absolute left-2.5 top-2.5 text-text-muted" size={14} /><input value={filtres.q} onChange={(e) => setFiltres({ ...filtres, q: e.target.value })} placeholder="Rechercher" className={`${champ} pl-8`} /></div>
          <div className="flex gap-2">
            <select value={filtres.statut} onChange={(e) => setFiltres({ ...filtres, statut: e.target.value })} className={champ}>
              <option value="">Tous les statuts</option>
              {Object.entries(STATUTS).map(([k, v]) => <option key={k} value={k}>{v}{t[k] ? ` (${t[k]})` : ''}</option>)}
            </select>
            <select value={filtres.canal} onChange={(e) => setFiltres({ ...filtres, canal: e.target.value })} className={champ}>
              <option value="">Tous les canaux</option>
              {Object.entries(CANAUX).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto">
          {liste && liste.conversations.length === 0 && <div className="p-4 text-sm text-text-muted">Aucune conversation.</div>}
          {liste && liste.conversations.map((c) => (
            <button key={c.id} onClick={() => setSel(c.id)} className={`w-full text-left px-3 py-2.5 border-b border-border/60 hover:bg-surface-strong/50 ${sel === c.id ? 'bg-surface-strong' : ''}`}>
              <div className="flex items-center gap-2">
                <FiGlobe size={13} className="text-text-muted shrink-0" title={CANAUX[c.canal]} />
                <span className={`truncate text-sm ${c.non_lus ? 'font-semibold text-text-primary' : 'text-text-primary'}`}>{qui(c)}</span>
                {c.visiteur_present && <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" title="Sur la page en ce moment" />}
                <span className="ml-auto text-[11px] text-text-muted shrink-0">{heure(c.dernier_message_le)}</span>
              </div>
              <div className="flex items-center gap-2 mt-0.5">
                <span className="truncate text-xs text-text-secondary">{c.dernier_apercu}</span>
                {c.non_lus > 0 && <span className="ml-auto shrink-0 bg-rose-500 text-white text-[11px] font-bold rounded-full min-w-[20px] h-5 px-1.5 flex items-center justify-center">{c.non_lus}</span>}
              </div>
              <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                <span className={`px-1.5 py-0.5 rounded text-[11px] ${STATUT_CLS[c.statut]}`}>{STATUTS[c.statut]}</span>
                {c.source && <span className="text-[11px] text-text-muted">{c.source}</span>}
                {c.a_rappeler && <span className="px-1.5 py-0.5 rounded text-[11px] bg-warning-bg text-warning-text">à rappeler</span>}
              </div>
            </button>
          ))}
        </div>
      </div>
      <div className={`flex-1 min-w-0 min-h-0 ${sel ? 'flex' : 'hidden md:flex'} flex-col`}>
        {sel ? (
          <>
            <button onClick={() => setSel(null)} className="md:hidden text-left px-4 py-2 text-sm text-accent border-b border-border">← Conversations</button>
            <div className="flex-1 min-h-0"><Fil key={sel} id={sel} reponses={reponses} onChange={(v) => { if (v === null) setSel(null); charger(); }} /></div>
          </>
        ) : <div className="m-auto text-sm text-text-muted p-6">Choisissez une conversation.</div>}
      </div>
    </div>
  );
}

function Reponses() {
  const { toast } = useToast();
  const [liste, setListe] = useState([]);
  const [edition, setEdition] = useState({ id: null, titre: '', texte: '' });
  const charger = useCallback(() => messagerieAPI.reponses().then(setListe).catch((e) => toast.error(e.message)), [toast]);
  useEffect(() => { charger(); }, [charger]);
  const enregistrer = async () => {
    try {
      if (edition.id) await messagerieAPI.modifierReponse(edition.id, edition); else await messagerieAPI.creerReponse(edition);
      setEdition({ id: null, titre: '', texte: '' }); charger(); toast.success('Réponse enregistrée');
    } catch (e) { toast.error(e.message); }
  };
  return (
    <div className="max-w-3xl space-y-4">
      <div className="bg-surface border border-border rounded-xl p-4 space-y-2">
        <input value={edition.titre} onChange={(e) => setEdition({ ...edition, titre: e.target.value })} placeholder="Titre (ex. Délai de migration)" className={champ} />
        <textarea value={edition.texte} onChange={(e) => setEdition({ ...edition, texte: e.target.value })} rows={4} placeholder="Texte de la réponse" className={champ} />
        <div className="flex gap-2">
          <button onClick={enregistrer} className={`${bouton} bg-purple-700 text-white`}>{edition.id ? 'Modifier' : 'Ajouter'}</button>
          {edition.id && <button onClick={() => setEdition({ id: null, titre: '', texte: '' })} className={`${bouton} bg-surface-strong text-text-primary`}>Annuler</button>}
        </div>
      </div>
      {liste.map((r) => (
        <div key={r.id} className="bg-surface border border-border rounded-xl p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="font-medium text-text-primary">{r.titre}</div>
            <div className="flex gap-2">
              <button onClick={() => setEdition({ id: r.id, titre: r.titre, texte: r.texte })} className={`${bouton} bg-surface-strong text-text-primary`}>Modifier</button>
              <button onClick={async () => { if (window.confirm('Supprimer cette réponse ?')) { try { await messagerieAPI.supprimerReponse(r.id); charger(); } catch (e) { toast.error(e.message); } } }} className={`${bouton} text-danger-text`}><FiTrash2 size={14} /></button>
            </div>
          </div>
          <div className="text-sm text-text-secondary whitespace-pre-wrap mt-1">{r.texte}</div>
        </div>
      ))}
    </div>
  );
}

const versTexte = (plages) => (plages || []).map(([a, b]) => `${a}-${b}`).join(', ');
const lirePlages = (t) => String(t || '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => x.split('-').map((y) => y.trim()));

function Reglages() {
  const { toast } = useToast();
  const [r, setR] = useState(null);
  const [plages, setPlages] = useState({});
  useEffect(() => { messagerieAPI.reglages().then((x) => { setR(x); setPlages(Object.fromEntries(JOURS.map(([j]) => [j, versTexte(x.disponibilite.plages[j])]))); }).catch((e) => toast.error(e.message)); }, [toast]);
  const origines = useMemo(() => (r ? (r.origines || []).join('\n') : ''), [r]);
  const [originesTexte, setOriginesTexte] = useState(null);
  if (!r) return null;
  const enregistrer = async () => {
    try {
      const x = await messagerieAPI.enregistrerReglages({
        disponibilite: { mode: r.disponibilite.mode, plages: Object.fromEntries(JOURS.map(([j]) => [j, lirePlages(plages[j])])) },
        textes: r.textes, canaux: r.canaux, origines: String(originesTexte ?? origines).split('\n').map((s) => s.trim()).filter(Boolean),
        conservation_mois: Number(r.conservation_mois), politique_url: r.politique_url, email_visiteur_apres_min: Number(r.email_visiteur_apres_min), son: r.son,
      });
      setR(x); toast.success('Réglages enregistrés');
    } catch (e) { toast.error(e.message); }
  };
  const texte = (k, label) => (
    <label className="block text-sm"><span className="text-text-secondary">{label}</span>
      <input value={r.textes[k]} onChange={(e) => setR({ ...r, textes: { ...r.textes, [k]: e.target.value } })} className={`${champ} mt-1`} /></label>
  );
  return (
    <div className="max-w-3xl space-y-4">
      <section className="bg-surface border border-border rounded-xl p-4 space-y-2">
        <h3 className="font-semibold text-text-primary">Plages de disponibilité (heure de Paris)</h3>
        <p className="text-xs text-text-muted">Utilisées quand la disponibilité est « selon mes plages horaires ». Format : 09:00-12:30, 14:00-18:30 ; vide = indisponible ce jour-là.</p>
        {JOURS.map(([j, nom]) => (
          <div key={j} className="flex items-center gap-3"><span className="w-24 text-sm text-text-secondary">{nom}</span>
            <input value={plages[j] || ''} onChange={(e) => setPlages({ ...plages, [j]: e.target.value })} className={champ} /></div>
        ))}
      </section>
      <section className="bg-surface border border-border rounded-xl p-4 space-y-3">
        <h3 className="font-semibold text-text-primary">Textes du widget</h3>
        {texte('titre', 'Titre')}{texte('accueil', "Message d'accueil (remplacé par data-welcome sur la balise)")}
        {texte('dispo', 'Sous le titre, disponible')}{texte('hors_dispo', 'Sous le titre, indisponible')}{texte('demande_contact', 'Réponse automatique après le premier message')}
      </section>
      <section className="bg-surface border border-border rounded-xl p-4 space-y-3">
        <h3 className="font-semibold text-text-primary">Autres canaux (« Ou écrivez-nous sur »)</h3>
        <p className="text-xs text-text-muted">Un canal inactif n'apparaît pas dans le widget. Exemples : https://wa.me/33600000000, https://m.me/votrepage, https://ig.me/m/pixfeed05.</p>
        {['whatsapp', 'messenger', 'instagram'].map((k) => (
          <div key={k} className="flex items-center gap-3">
            <label className="w-32 text-sm text-text-secondary inline-flex items-center gap-2"><input type="checkbox" checked={!!r.canaux[k].actif} onChange={(e) => setR({ ...r, canaux: { ...r.canaux, [k]: { ...r.canaux[k], actif: e.target.checked } } })} /> {CANAUX[k]}</label>
            <input value={r.canaux[k].lien || ''} onChange={(e) => setR({ ...r, canaux: { ...r.canaux, [k]: { ...r.canaux[k], lien: e.target.value } } })} placeholder="https://…" className={champ} />
          </div>
        ))}
      </section>
      <section className="bg-surface border border-border rounded-xl p-4 space-y-3">
        <h3 className="font-semibold text-text-primary">Sites, emails et données</h3>
        <label className="block text-sm"><span className="text-text-secondary">Autres domaines autorisés à afficher le widget (un par ligne, https://…). Déjà autorisés : {(r.origines_effectives || []).join(', ')}</span>
          <textarea value={originesTexte ?? origines} onChange={(e) => setOriginesTexte(e.target.value)} rows={2} className={`${champ} mt-1`} /></label>
        <div className="grid sm:grid-cols-3 gap-3">
          <label className="block text-sm"><span className="text-text-secondary">Conservation (mois)</span><input type="number" min="1" max="60" value={r.conservation_mois} onChange={(e) => setR({ ...r, conservation_mois: e.target.value })} className={`${champ} mt-1`} /></label>
          <label className="block text-sm"><span className="text-text-secondary">Email au visiteur parti après (min)</span><input type="number" min="1" max="120" value={r.email_visiteur_apres_min} onChange={(e) => setR({ ...r, email_visiteur_apres_min: e.target.value })} className={`${champ} mt-1`} /></label>
          <label className="block text-sm inline-flex items-center gap-2 mt-6"><input type="checkbox" checked={!!r.son} onChange={(e) => setR({ ...r, son: e.target.checked })} /> <span className="text-text-secondary">Son à l'arrivée d'un message</span></label>
        </div>
        <label className="block text-sm"><span className="text-text-secondary">Politique de confidentialité</span><input value={r.politique_url} onChange={(e) => setR({ ...r, politique_url: e.target.value })} className={`${champ} mt-1`} /></label>
      </section>
      <button onClick={enregistrer} className={`${bouton} bg-purple-700 text-white`}>Enregistrer les réglages</button>
    </div>
  );
}

const ONGLETS = [['boite', 'Conversations', FiMessageSquare], ['reponses', 'Réponses enregistrées', FiBookmark], ['reglages', 'Réglages', FiSettings]];
export default function Messagerie() {
  const [onglet, setOnglet] = useState('boite');
  return (
    <div className="h-full flex flex-col p-2 sm:p-4 lg:p-6 pt-16 sm:pt-16 lg:pt-6 lg:pl-72 gap-3">
      <div className="flex items-center justify-between gap-3 flex-wrap lg:pr-52">
        <div className="flex gap-1 flex-wrap">
          {ONGLETS.map(([k, label, Icon]) => (
            <button key={k} onClick={() => setOnglet(k)} className={`${bouton} ${onglet === k ? 'bg-purple-700 text-white' : 'text-text-muted hover:text-text-primary'}`}><Icon size={15} /> {label}</button>
          ))}
        </div>
        <Disponibilite />
      </div>
      <div className={`flex-1 min-h-0 ${onglet === 'boite' ? '' : 'overflow-y-auto'}`}>
        {onglet === 'boite' && <Boite />}
        {onglet === 'reponses' && <Reponses />}
        {onglet === 'reglages' && <Reglages />}
      </div>
    </div>
  );
}
