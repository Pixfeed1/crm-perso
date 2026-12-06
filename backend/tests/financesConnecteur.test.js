// Abonnements (Finances) et contrats de maintenance par le connecteur Claude : simulation par défaut, mêmes règles que
// l'interface, aucune action Stripe, verrous quand un prélèvement Stripe est en cours.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { hasDb, withSchema } = require('./helpers/db');
const { DATABASE_SCHEMA } = require('../scripts/autoInitDatabase');

async function createFromSchema(pool, name) {
  const cols = Object.entries(DATABASE_SCHEMA[name].columns).map(([c, d]) => `${c} ${d.replace(/REFERENCES [a-z_]+\(id\)( ON DELETE [A-Z ]+)?/g, '')}`).join(', ');
  await pool.query(`CREATE TABLE ${name} (${cols})`);
}

test('abonnements et contrats de maintenance par le connecteur', { skip: !hasDb() && 'TEST_DATABASE_URL absent' }, async () => {
  await withSchema('finances_conn', async ({ pool }) => {
    const db = { pool, query: (t, p) => pool.query(t, p) };
    for (const t of ['crm_clients', 'subscriptions', 'maintenance_contracts']) await createFromSchema(pool, t);
    // Colonnes ajoutées par migration dans la vraie base (autoInitDatabase).
    await pool.query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS first_billing_date DATE, ADD COLUMN IF NOT EXISTS link_sent_at TIMESTAMP, ADD COLUMN IF NOT EXISTS link_sent_to VARCHAR(255),
      ADD COLUMN IF NOT EXISTS welcome_sent_at TIMESTAMP, ADD COLUMN IF NOT EXISTS welcome_sent_to VARCHAR(255), ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP`);
    await pool.query('ALTER TABLE maintenance_contracts ADD COLUMN IF NOT EXISTS welcome_sent_at TIMESTAMP, ADD COLUMN IF NOT EXISTS welcome_sent_to VARCHAR(255)');
    const cli = (await pool.query("INSERT INTO crm_clients (name, email) VALUES ('Boulangerie Martin', 'contact@martin.fr') RETURNING id")).rows[0].id;
    const F = require('../services/financesConnecteur');
    const n = async (t) => (await pool.query(`SELECT COUNT(*)::int AS n FROM ${t}`)).rows[0].n;

    // ---- abonnements ----
    const sim = await F.gererAbonnement(db, { action: 'creer', client_id: cli, label: 'Hébergement', amount_eur: 25, interval: 'month' });
    assert.deepEqual([sim.simulation, sim.client, await n('subscriptions')], [true, 'Boulangerie Martin', 0], 'simulation : rien écrit');
    await assert.rejects(F.gererAbonnement(db, { action: 'creer', client_id: 999, label: 'x', amount_eur: 10, simulation: false }), /client 999 introuvable/);
    await assert.rejects(F.gererAbonnement(db, { action: 'creer', client_id: cli, label: 'x', amount_eur: 10, interval: 'week', simulation: false }), /interval : month ou year/);
    const cree = await F.gererAbonnement(db, { action: 'creer', client_id: cli, label: 'Hébergement', amount_eur: 25, first_billing_date: '2027-01-05', simulation: false });
    const id = cree.cree.id;
    assert.deepEqual([cree.cree.label, Number(cree.cree.amount_eur), cree.cree.interval, cree.cree.first_billing_date, cree.cree.billing_status], ['Hébergement', 25, 'month', '2027-01-05', 'none']);
    // Modification : aperçu des changements seulement ; puis écriture.
    const m1 = await F.gererAbonnement(db, { action: 'modifier', id, amount_eur: 30, label: 'Hébergement et sauvegardes' });
    assert.deepEqual(m1.changements.map((c) => [c.champ, c.apres]), [['label', 'Hébergement et sauvegardes'], ['amount_eur', 30]]);
    assert.equal(Number((await pool.query('SELECT amount_eur FROM subscriptions WHERE id = $1', [id])).rows[0].amount_eur), 25);
    await F.gererAbonnement(db, { action: 'modifier', id, amount_eur: 30, label: 'Hébergement et sauvegardes', simulation: false });
    assert.deepEqual(Object.values((await pool.query('SELECT label, amount_eur::float AS a FROM subscriptions WHERE id = $1', [id])).rows[0]), ['Hébergement et sauvegardes', 30]);
    await assert.rejects(F.gererAbonnement(db, { action: 'modifier', id, amount_eur: 30 }), /rien à modifier/, '30 et « 30.00 » : même valeur');
    // Prélèvement Stripe actif : montant et périodicité verrouillés, conditions modifiables, suppression refusée.
    await pool.query("UPDATE subscriptions SET billing_status = 'active' WHERE id = $1", [id]);
    await assert.rejects(F.gererAbonnement(db, { action: 'modifier', id, amount_eur: 35, simulation: false }), /prélèvement Stripe active, amount_eur verrouillé/);
    await assert.rejects(F.gererAbonnement(db, { action: 'supprimer', id, simulation: false }), /le résilier d'abord dans Finances/);
    await F.gererAbonnement(db, { action: 'modifier', id, cond_modalites: 'Prélèvement le 5 du mois', simulation: false });
    assert.equal((await pool.query('SELECT cond_modalites FROM subscriptions WHERE id = $1', [id])).rows[0].cond_modalites, 'Prélèvement le 5 du mois');
    const l = await F.listerAbonnements(db, { client_id: cli });
    assert.match(l.abonnements[0].verrou, /prélèvement Stripe en cours/);
    // Résilié : suppression possible (simulation puis écriture).
    await pool.query("UPDATE subscriptions SET billing_status = 'canceled' WHERE id = $1", [id]);
    assert.equal((await F.gererAbonnement(db, { action: 'supprimer', id })).simulation, true);
    assert.equal(await n('subscriptions'), 1);
    await F.gererAbonnement(db, { action: 'supprimer', id, simulation: false });
    assert.equal(await n('subscriptions'), 0);

    // ---- contrats de maintenance ----
    await assert.rejects(F.gererContratMaintenance(db, { action: 'supprimer', id: 1 }), /creer ou modifier/);
    await assert.rejects(F.gererContratMaintenance(db, { action: 'creer', site_name: 'x', plan: 'Premium' }), /plan : Essentiel, Professionnel, Sur mesure/);
    const cs = await F.gererContratMaintenance(db, { action: 'creer', client_id: cli, site_name: 'Boulangerie Martin', site_url: 'boulangerie-martin.fr', plan: 'Essentiel', monthly_amount: 150, billing_day: 5 });
    assert.deepEqual([cs.simulation, cs.contrat.site_url, await n('maintenance_contracts')], [true, 'https://boulangerie-martin.fr', 0]);
    const c = await F.gererContratMaintenance(db, { action: 'creer', client_id: cli, site_name: 'Boulangerie Martin', site_url: 'boulangerie-martin.fr', plan: 'Essentiel', monthly_amount: 150, billing_day: 5, simulation: false });
    const cid = c.cree.id;
    assert.deepEqual([c.cree.plan, Number(c.cree.monthly_amount), c.cree.status], ['Essentiel', 150, 'active']);
    await F.gererContratMaintenance(db, { action: 'modifier', id: cid, plan: 'Professionnel', monthly_amount: 300, simulation: false });
    assert.deepEqual(Object.values((await pool.query('SELECT plan, monthly_amount::float AS m FROM maintenance_contracts WHERE id = $1', [cid])).rows[0]), ['Professionnel', 300]);
    await pool.query("UPDATE maintenance_contracts SET billing_status = 'active' WHERE id = $1", [cid]);
    await assert.rejects(F.gererContratMaintenance(db, { action: 'modifier', id: cid, monthly_amount: 350, simulation: false }), /monthly_amount impossible ici/);
    await assert.rejects(F.gererContratMaintenance(db, { action: 'modifier', id: cid, status: 'cancelled', simulation: false }), /annulation impossible ici/);
    await F.gererContratMaintenance(db, { action: 'modifier', id: cid, notes: 'Accès FTP reçu', status: 'paused', simulation: false });
    assert.deepEqual(Object.values((await pool.query('SELECT notes, status FROM maintenance_contracts WHERE id = $1', [cid])).rows[0]), ['Accès FTP reçu', 'paused']);

    // ---- par la route du connecteur (secret partagé) ----
    process.env.OUTILS_MCP_SECRET = 'sssssssssssssssssssssssssssssssssssssss';
    const app = express(); app.use(express.json()); app.locals.db = db;
    app.use('/api/campagnes-connecteur', require('../routes/campagneConnecteurRoutes'));
    const srv = http.createServer(app); await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
    try {
      const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/campagnes-connecteur/abonnements-lister`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Outils-Secret': 'sssssssssssssssssssssssssssssssssssssss' }, body: '{}' });
      const j = await r.json();
      assert.equal(r.status, 200);
      assert.deepEqual([j.abonnements.length, j.contrats_maintenance.length, j.contrats_maintenance[0].site_name], [0, 1, 'Boulangerie Martin']);
    } finally { srv.close(); }
  });
});
