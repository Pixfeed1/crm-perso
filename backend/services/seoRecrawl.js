// Recrawl d'UNE page à la demande (après un lien posé, un article remplacé, une suppression), sans attendre le
// crawl de nuit : une tâche « crawl_page » est mise en file pour le worker SEO, qui relit le code HTTP final de
// la page (supprimée, redirigée), son contenu et ses liens sortants, puis recalcule PageRank et santé du site.
// Le CRM n'écrit que dans seo_jobs (règle du module SEO : seul le worker écrit seo_pages et seo_links).
const err = (status, message) => Object.assign(new Error(message), { status });
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

/**
 * site_id, url (avec ou sans barre finale). attendre : secondes d'attente du résultat (60 par défaut, 0 = ne pas
 * attendre). job_id seul : relit le résultat d'une demande précédente.
 */
async function recrawlerPage(db, { site_id: siteId, url = null, job_id: jobId = null, attendre = 60 } = {}, { intervalle = 2000 } = {}) {
  let job;
  if (jobId) {
    job = (await db.pool.query('SELECT id, site_id, status, target_url FROM seo_jobs WHERE id = $1 AND job_type = $2', [Number(jobId), 'crawl_page'])).rows[0];
    if (!job) throw err(404, `demande de recrawl ${jobId} introuvable`);
  } else {
    const sid = Number(siteId);
    if (!Number.isInteger(sid) || sid <= 0) throw err(400, 'site_id requis');
    if (!url || !/^https?:\/\//i.test(String(url))) throw err(400, 'url complète requise (https://…)');
    const page = (await db.pool.query("SELECT url FROM seo_pages WHERE site_id = $1 AND rtrim(url, '/') = rtrim($2, '/') LIMIT 1", [sid, String(url).split('#')[0].split('?')[0]])).rows[0];
    if (!page) throw err(404, `${url} : page inconnue du crawl (une page nouvelle est ajoutée au crawl de nuit)`);
    try {
      job = (await db.pool.query("INSERT INTO seo_jobs (site_id, job_type, status, target_url, source) VALUES ($1, 'crawl_page', 'pending', $2, 'ui') RETURNING id, site_id, status, target_url", [sid, page.url])).rows[0];
    } catch (e) {
      if (e.code !== '23505') throw e;
      const actif = (await db.pool.query("SELECT id, job_type, status FROM seo_jobs WHERE site_id = $1 AND status IN ('pending','running','cancel_requested') ORDER BY created_at DESC LIMIT 1", [sid])).rows[0];
      throw err(409, `une tâche SEO est déjà en cours sur ce site${actif ? ` (n° ${actif.id}, ${actif.job_type}, ${actif.status})` : ''} : réessayer quand elle est finie`);
    }
  }
  const fin = Date.now() + Math.max(0, Math.min(Number(attendre) || 0, 120)) * 1000;
  for (;;) {
    const j = (await db.pool.query('SELECT id, status, error, result, target_url FROM seo_jobs WHERE id = $1', [job.id])).rows[0];
    if (['done', 'failed', 'cancelled'].includes(j.status)) {
      return { job_id: j.id, statut: j.status === 'done' ? 'fait' : j.status === 'failed' ? 'échec' : 'annulé', ...(j.error ? { erreur: j.error } : {}), ...(j.result || {}) };
    }
    if (Date.now() >= fin) return { job_id: j.id, statut: j.status === 'running' ? 'en cours' : 'en file', url: j.target_url, suite: 'relire le résultat avec recrawler_page { job_id } dans un instant' };
    await pause(intervalle);
  }
}

module.exports = { recrawlerPage };
