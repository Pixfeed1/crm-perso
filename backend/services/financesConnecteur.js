// Abonnements (Finances) et contrats de maintenance par le connecteur Claude : lister, créer, modifier ; supprimer un
// abonnement. Les écritures passent par les mêmes fonctions que les boutons de l'interface (mêmes contrôles).
// - Simulation par défaut : aperçu avant → après, rien n'est écrit (simulation=false pour enregistrer).
// - Aucune action Stripe : jamais de lien de paiement, de prélèvement, de résiliation, ni d'email au client.
// - Prélèvement Stripe en cours (en attente, actif, impayé, résiliation programmée) : ce que Stripe prélève est
//   verrouillé (abonnement : montant, périodicité, date du premier prélèvement ; contrat : montant, jour de
//   prélèvement), un abonnement n'est pas supprimable, un contrat n'est pas annulé : résilier d'abord dans le CRM.
const S = require('../controllers/subscriptionController');
const M = require('../controllers/maintenanceContractController');
const { appel } = require('./portefeuilleConnecteur');

const err = (status, message) => Object.assign(new Error(message), { status });
const STRIPE_EN_COURS = ['pending', 'active', 'past_due', 'canceling'];
const PLANS = ['Essentiel', 'Professionnel', 'Sur mesure'];
const FREQUENCES = ['mensuel', 'trimestriel', 'aucun'];
const STATUTS_CONTRAT = ['active', 'paused', 'cancelled'];
const ACTIONS = ['creer', 'modifier', 'supprimer'];

const entier = (v, nom) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw err(400, `${nom} : nombre entier attendu`); return n; };
const montant = (v, nom = 'montant') => { const n = Number(v); if (!Number.isFinite(n) || n < 0) throw err(400, `${nom} : nombre positif attendu`); return Math.round(n * 100) / 100; };
const dateIso = (v, nom) => { if (v === null || v === '') return null; const s = String(v).slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(Date.parse(`${s}T00:00:00Z`))) throw err(400, `${nom} : date AAAA-MM-JJ attendue`); return s; };
const fourni = (o, k) => o[k] !== undefined;
// Égalité : 150 et « 150.00 » (numeric de PostgreSQL) sont la même valeur.
const egal = (a, b) => {
  if (a !== null && b !== null && a !== undefined && b !== undefined && a !== '' && b !== '' && typeof a !== 'boolean' && Number.isFinite(Number(a)) && Number.isFinite(Number(b))) return Number(a) === Number(b);
  return String(a ?? '') === String(b ?? '');
};
// Différences avant → après (seulement les champs qui changent).
function diff(avant, apres, champs) {
  return champs.filter((k) => apres[k] !== undefined && !egal(avant ? avant[k] : undefined, apres[k])).map((k) => ({ champ: k, avant: avant ? avant[k] ?? null : null, apres: apres[k] }));
}
async function client(db, id) {
  const c = (await db.pool.query('SELECT id, name FROM crm_clients WHERE id = $1', [entier(id, 'client_id')])).rows[0];
  if (!c) throw err(404, `client ${id} introuvable (lister_clients pour l'identifiant)`);
  return c;
}

// ---------- lecture ----------
async function listerAbonnements(db, { client_id: cid = null } = {}) {
  const f = cid ? entier(cid, 'client_id') : null;
  const abonnements = (await db.pool.query(
    `SELECT s.id, s.client_id, c.name AS client, s.label, s.amount_eur, s.billing_interval AS interval, s.interval_count,
            to_char(s.first_billing_date, 'YYYY-MM-DD') AS first_billing_date, s.billing_status, s.billing_cancel_at, s.created_at
       FROM subscriptions s LEFT JOIN crm_clients c ON c.id = s.client_id WHERE ($1::int IS NULL OR s.client_id = $1) ORDER BY s.created_at DESC`, [f])).rows;
  const contrats = (await db.pool.query(
    `SELECT m.id, m.client_id, c.name AS client, m.site_name, m.site_url, m.plan, m.monthly_amount, m.billing_day, m.report_frequency, m.status,
            to_char(m.contract_start_date, 'YYYY-MM-DD') AS contract_start_date, m.billing_status, m.notes
       FROM maintenance_contracts m LEFT JOIN crm_clients c ON c.id = m.client_id WHERE ($1::int IS NULL OR m.client_id = $1) ORDER BY m.id DESC`, [f])).rows;
  const verrou = (b) => (STRIPE_EN_COURS.includes(b) ? 'prélèvement Stripe en cours : montant et échéances verrouillés' : undefined);
  return {
    abonnements: abonnements.map((a) => ({ ...a, verrou: verrou(a.billing_status) })),
    contrats_maintenance: contrats.map((m) => ({ ...m, verrou: verrou(m.billing_status) })),
  };
}

// ---------- abonnements (Finances) ----------
const CHAMPS_ABO = ['client_id', 'label', 'amount_eur', 'interval', 'interval_count', 'first_billing_date', 'cond_intro', 'cond_included', 'cond_excluded', 'cond_modalites'];
const VERROU_ABO = ['amount_eur', 'interval', 'interval_count', 'first_billing_date'];
function lireAbo(b) {
  const o = {};
  if (fourni(b, 'client_id')) o.client_id = entier(b.client_id, 'client_id');
  if (fourni(b, 'label')) { o.label = String(b.label).trim().slice(0, 200); if (!o.label) throw err(400, 'libellé vide'); }
  if (fourni(b, 'amount_eur')) { o.amount_eur = montant(b.amount_eur, 'amount_eur'); if (!o.amount_eur) throw err(400, 'amount_eur : supérieur à 0'); }
  if (fourni(b, 'interval')) { if (!['month', 'year'].includes(b.interval)) throw err(400, 'interval : month ou year'); o.interval = b.interval; }
  if (fourni(b, 'interval_count')) o.interval_count = entier(b.interval_count, 'interval_count');
  if (fourni(b, 'first_billing_date')) o.first_billing_date = dateIso(b.first_billing_date, 'first_billing_date');
  for (const k of ['cond_intro', 'cond_included', 'cond_excluded', 'cond_modalites']) if (fourni(b, k)) o[k] = b[k] === null ? null : String(b[k]).slice(0, 5000);
  return o;
}
async function abonnement(db, id) {
  const a = (await db.pool.query(`SELECT s.*, s.billing_interval AS interval, to_char(s.first_billing_date, 'YYYY-MM-DD') AS first_billing_date, c.name AS client
    FROM subscriptions s LEFT JOIN crm_clients c ON c.id = s.client_id WHERE s.id = $1`, [entier(id, 'id')])).rows[0];
  if (!a) throw err(404, `abonnement ${id} introuvable (lister_abonnements)`);
  return a;
}
async function gererAbonnement(db, b = {}) {
  const action = b.action;
  if (!ACTIONS.includes(action)) throw err(400, `action : ${ACTIONS.join(', ')}`);
  const simulation = b.simulation !== false;
  if (action === 'creer') {
    const o = lireAbo(b);
    if (!o.client_id || !o.label || !o.amount_eur) throw err(400, 'client_id, label et amount_eur requis');
    const c = await client(db, o.client_id);
    const apres = { interval: 'month', interval_count: 1, ...o };
    if (simulation) return { simulation: true, action, client: c.name, abonnement: apres, note: 'aucun prélèvement : le lien de paiement Stripe s\'envoie depuis Finances' };
    const r = await appel(S.createSubscription, db, { body: apres });
    return { simulation: false, action, cree: { id: r.id, client: r.client_name, label: r.label, amount_eur: r.amount_eur, interval: r.interval, interval_count: r.interval_count, first_billing_date: r.first_billing_date, billing_status: r.billing_status } };
  }
  const avant = await abonnement(db, b.id);
  const enCours = STRIPE_EN_COURS.includes(avant.billing_status);
  if (action === 'supprimer') {
    if (enCours) throw err(409, `abonnement ${avant.id} : prélèvement Stripe ${avant.billing_status} ; le résilier d'abord dans Finances, puis supprimer`);
    if (simulation) return { simulation: true, action, supprime: { id: avant.id, client: avant.client, label: avant.label, amount_eur: avant.amount_eur, billing_status: avant.billing_status } };
    await appel(S.deleteSubscription, db, { params: { id: String(avant.id) } });
    return { simulation: false, action, supprime: { id: avant.id, label: avant.label } };
  }
  const o = lireAbo(b);
  if (o.client_id) await client(db, o.client_id);
  const changes = diff(avant, o, CHAMPS_ABO);
  if (!changes.length) throw err(400, 'rien à modifier (valeurs identiques ou aucun champ fourni)');
  const bloques = changes.filter((c) => VERROU_ABO.includes(c.champ));
  if (enCours && bloques.length) throw err(409, `abonnement ${avant.id} : prélèvement Stripe ${avant.billing_status}, ${bloques.map((c) => c.champ).join(', ')} verrouillé(s) (ce que Stripe prélève) ; seuls client, libellé et conditions se modifient`);
  if (simulation) return { simulation: true, action, id: avant.id, client: avant.client, changements: changes };
  const corps = { client_id: avant.client_id, label: avant.label, cond_intro: avant.cond_intro, cond_included: avant.cond_included, cond_excluded: avant.cond_excluded, cond_modalites: avant.cond_modalites, ...o };
  const r = await appel(S.updateSubscription, db, { params: { id: String(avant.id) }, body: corps });
  return { simulation: false, action, id: avant.id, changements: changes, abonnement: { label: r.label, amount_eur: r.amount_eur, interval: r.interval, interval_count: r.interval_count, first_billing_date: r.first_billing_date, billing_status: r.billing_status } };
}

// ---------- contrats de maintenance ----------
const CHAMPS_CONTRAT = ['client_id', 'site_name', 'site_url', 'contract_start_date', 'monthly_amount', 'plan', 'report_frequency', 'billing_day', 'status', 'hosting_provider', 'admin_url', 'wordpress_version', 'php_version', 'notes'];
const VERROU_CONTRAT = ['monthly_amount', 'billing_day'];
function lireContrat(b) {
  const o = {};
  if (fourni(b, 'client_id')) o.client_id = entier(b.client_id, 'client_id');
  for (const k of ['site_name', 'site_url', 'hosting_provider', 'admin_url', 'wordpress_version', 'php_version']) if (fourni(b, k)) o[k] = String(b[k]).trim().slice(0, 300);
  if (fourni(b, 'notes')) o.notes = String(b.notes).slice(0, 5000);
  if (fourni(b, 'contract_start_date')) o.contract_start_date = dateIso(b.contract_start_date, 'contract_start_date');
  if (fourni(b, 'monthly_amount')) o.monthly_amount = montant(b.monthly_amount, 'monthly_amount');
  if (fourni(b, 'plan')) { if (!PLANS.includes(b.plan)) throw err(400, `plan : ${PLANS.join(', ')}`); o.plan = b.plan; }
  if (fourni(b, 'report_frequency')) { if (!FREQUENCES.includes(b.report_frequency)) throw err(400, `report_frequency : ${FREQUENCES.join(', ')}`); o.report_frequency = b.report_frequency; }
  if (fourni(b, 'billing_day')) { const j = entier(b.billing_day, 'billing_day'); if (j > 28) throw err(400, 'billing_day : de 1 à 28'); o.billing_day = j; }
  if (fourni(b, 'status')) { if (!STATUTS_CONTRAT.includes(b.status)) throw err(400, `status : ${STATUTS_CONTRAT.join(', ')}`); o.status = b.status; }
  if (o.site_url && !/^https?:\/\//i.test(o.site_url)) o.site_url = `https://${o.site_url}`;
  return o;
}
async function gererContratMaintenance(db, b = {}) {
  const action = b.action;
  if (!['creer', 'modifier'].includes(action)) throw err(400, 'action : creer ou modifier (la suppression d\'un contrat se fait dans le CRM)');
  const simulation = b.simulation !== false;
  const o = lireContrat(b);
  if (o.client_id) await client(db, o.client_id);
  if (action === 'creer') {
    if (!o.site_name) throw err(400, 'site_name requis');
    const apres = { status: 'active', report_frequency: 'mensuel', ...o };
    if (simulation) return { simulation: true, action, contrat: apres, note: 'aucun prélèvement : le mandat SEPA s\'envoie depuis l\'onglet Maintenance' };
    const r = await appel(M.createContract, db, { body: apres });
    return { simulation: false, action, cree: { id: r.id, site_name: r.site_name, client_id: r.client_id, plan: r.plan, monthly_amount: r.monthly_amount, status: r.status, billing_status: r.billing_status } };
  }
  const avant = (await db.pool.query("SELECT *, to_char(contract_start_date, 'YYYY-MM-DD') AS contract_start_date FROM maintenance_contracts WHERE id = $1", [entier(b.id, 'id')])).rows[0];
  if (!avant) throw err(404, `contrat ${b.id} introuvable (lister_abonnements)`);
  const changes = diff(avant, o, CHAMPS_CONTRAT);
  if (!changes.length) throw err(400, 'rien à modifier (valeurs identiques ou aucun champ fourni)');
  const enCours = STRIPE_EN_COURS.includes(avant.billing_status);
  const bloques = changes.filter((c) => VERROU_CONTRAT.includes(c.champ) || (c.champ === 'status' && c.apres === 'cancelled'));
  if (enCours && bloques.length) throw err(409, `contrat ${avant.id} : prélèvement Stripe ${avant.billing_status}, ${bloques.map((c) => (c.champ === 'status' ? 'annulation' : c.champ)).join(', ')} impossible ici (résilier d'abord le prélèvement dans l'onglet Maintenance)`);
  if (simulation) return { simulation: true, action, id: avant.id, site_name: avant.site_name, changements: changes };
  const r = await appel(M.updateContract, db, { params: { id: String(avant.id) }, body: o });
  return { simulation: false, action, id: avant.id, changements: changes, contrat: { site_name: r.site_name, plan: r.plan, monthly_amount: r.monthly_amount, billing_day: r.billing_day, status: r.status, billing_status: r.billing_status } };
}

module.exports = { listerAbonnements, gererAbonnement, gererContratMaintenance, STRIPE_EN_COURS };
