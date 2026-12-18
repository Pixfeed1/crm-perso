"""Pages supprimées / redirigées et adresses canoniques (barre finale, http/www).

Partie pure : toujours exécutée. Partie base de données : seulement si SEO_PGTEST est défini
(ex. SEO_PGTEST=postgres://postgres@127.0.0.1:55432) ; une base jetable est créée avec le schéma réel
(ensureSeoTables du backend, via node). Aucun appel réseau : wp.fetch_html est remplacé.

Lancement : cd seo_worker && python -m unittest discover -s tests -v
"""
import json
import os
import subprocess
import sys
import unittest
import uuid
from urllib.parse import urlparse

ICI = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(ICI))

import wp  # noqa: E402
import run  # noqa: E402

SITE = "https://jurojin.net"
CANON = ("https", "jurojin.net")


def meta(status, final=None, hops=0, loop=False, chain=None):
    return {"status": status, "final_url": final, "hops": hops, "loop": loop, "error": None, "chain": chain or []}


class EtatHttp(unittest.TestCase):
    def test_404_et_410_supprimee(self):
        for st in (404, 410):
            e = run.etat_http(SITE + "/x", meta(st, SITE + "/x"))
            self.assertEqual(e["etat"], "supprimee")
            self.assertEqual(e["http_status"], st)

    def test_redirection_vers_autre_adresse(self):
        u = SITE + "/3ds-max-histoire-innovations-et-position-en-2024"
        e = run.etat_http(u, meta(200, SITE + "/logiciels/3ds-max/", hops=1, chain=[{"url": u, "status": 301}]))
        self.assertEqual(e["etat"], "redirigee")
        self.assertEqual(e["http_status"], 301)
        self.assertEqual(e["redirige_vers"], SITE + "/logiciels/3ds-max/")
        self.assertIsNone(e["url_finale"])

    def test_redirection_vers_accueil(self):
        e = run.etat_http(SITE + "/zone-telechargement-un-clone-legal-apparait", meta(200, SITE + "/", hops=1))
        self.assertEqual(e["etat"], "redirigee")
        self.assertEqual(e["redirige_vers"], SITE + "/")

    def test_barre_finale_seule_reste_active(self):
        e = run.etat_http(SITE + "/ctqui", meta(200, SITE + "/ctqui/", hops=1))
        self.assertEqual(e["etat"], "active")
        self.assertEqual(e["url_finale"], SITE + "/ctqui/")

    def test_http_ou_www_vers_meme_page_reste_active(self):
        e = run.etat_http("http://www.jurojin.net/ctqui", meta(200, SITE + "/ctqui/", hops=2))
        self.assertEqual(e["etat"], "active")

    def test_sans_redirection(self):
        e = run.etat_http(SITE + "/ctqui", meta(200, SITE + "/ctqui/"))
        self.assertEqual((e["etat"], e["url_finale"]), ("active", SITE + "/ctqui/"))

    def test_non_concluant_garde_etat_precedent(self):
        self.assertIsNone(run.etat_http(SITE + "/x", meta(None)))          # délai dépassé
        self.assertIsNone(run.etat_http(SITE + "/x", meta(503, SITE + "/x")))
        self.assertIsNone(run.etat_http(SITE + "/x", meta(403, SITE + "/x")))
        self.assertIsNone(run.etat_http(SITE + "/x", meta(429, SITE + "/x")))
        self.assertIsNone(run.etat_http(SITE + "/x", meta(None, loop=True)))


class AdresseCanonique(unittest.TestCase):
    def test_variantes_du_domaine(self):
        self.assertEqual(wp.canonical_link("http://jurojin.net/a", "jurojin.net", CANON), SITE + "/a")
        self.assertEqual(wp.canonical_link("https://www.jurojin.net/a", "jurojin.net", CANON), SITE + "/a")
        self.assertEqual(wp.canonical_link("http://www.jurojin.net", "jurojin.net", CANON), SITE + "/")
        self.assertEqual(wp.canonical_link(SITE + "/a", "jurojin.net", CANON), SITE + "/a")

    def test_autres_hotes_intacts(self):
        self.assertEqual(wp.canonical_link("https://boutique.jurojin.net/a", "jurojin.net", CANON),
                         "https://boutique.jurojin.net/a")
        self.assertEqual(wp.canonical_link("https://exemple.fr/a", "jurojin.net", CANON), "https://exemple.fr/a")

    def test_extract_links_ramene_les_variantes(self):
        html = """<main><p>
          <a href="http://jurojin.net/a/">un</a> <a href="https://www.jurojin.net/b">deux</a>
          <a href="/c/">trois</a></p></main>"""
        liens = sorted(u for u, _ in wp.extract_links(html, SITE + "/page", "jurojin.net", CANON))
        self.assertEqual(liens, [SITE + "/a", SITE + "/b", SITE + "/c"])


URL_PG = os.environ.get("SEO_PGTEST")


@unittest.skipUnless(URL_PG, "SEO_PGTEST non défini : tests base de données sautés")
class BaseDeDonnees(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import psycopg2
        cls.nom = "seo_etat_" + uuid.uuid4().hex[:8]
        admin = psycopg2.connect(URL_PG.rstrip("/") + "/postgres")
        admin.autocommit = True
        admin.cursor().execute(f'CREATE DATABASE "{cls.nom}" ENCODING \'UTF8\' LC_COLLATE \'C\' LC_CTYPE \'C\' TEMPLATE template0')
        admin.close()
        cls.url = URL_PG.rstrip("/") + "/" + cls.nom
        racine = os.path.dirname(os.path.dirname(ICI))
        script = (
            "const {Pool}=require('pg');const {ensureSeoTables}=require('./scripts/autoInitDatabase');"
            "(async()=>{const p=new Pool({connectionString:process.env.U});const c=await p.connect();"
            "try{await ensureSeoTables(c)}finally{c.release();await p.end()}})()"
            ".catch(e=>{console.error(e);process.exit(1)})"
        )
        subprocess.run(["node", "-e", script], cwd=os.path.join(racine, "backend"), check=True,
                       env={**os.environ, "U": cls.url}, stdout=subprocess.DEVNULL)
        cls.conn = psycopg2.connect(cls.url)

    @classmethod
    def tearDownClass(cls):
        import psycopg2
        cls.conn.close()
        admin = psycopg2.connect(URL_PG.rstrip("/") + "/postgres")
        admin.autocommit = True
        admin.cursor().execute(f'DROP DATABASE IF EXISTS "{cls.nom}"')
        admin.close()

    def setUp(self):
        self.conn.rollback()
        cur = self.conn.cursor()
        cur.execute("TRUNCATE seo_sites RESTART IDENTITY CASCADE")
        cur.execute("INSERT INTO seo_sites (domain, wp_base_url) VALUES ('jurojin.net', %s) RETURNING id", (SITE,))
        self.site_id = cur.fetchone()[0]
        self.site = {"id": self.site_id, "domain": "jurojin.net", "wp_base_url": SITE}
        pages = ["", "/a", "/b", "/3ds-max-histoire", "/zone-telechargement", "/disparue"]
        for p in pages:
            cur.execute("INSERT INTO seo_pages (site_id, url, type, category) VALUES (%s, %s, 'post', 'blog')",
                        (self.site_id, wp.normalize_url(SITE + (p or "/"))))
        liens = [("", "/a"), ("", "/b"), ("/a", "/b"), ("/b", "/a"),
                 ("", "/3ds-max-histoire"), ("/a", "/3ds-max-histoire"),
                 ("/b", "/zone-telechargement"), ("/zone-telechargement", "/a"), ("/a", "/disparue")]
        for f, t in liens:
            cur.execute("INSERT INTO seo_links (site_id, from_url, to_url, anchor) VALUES (%s, %s, %s, 'x')",
                        (self.site_id, wp.normalize_url(SITE + (f or "/")), wp.normalize_url(SITE + t)))
        self.conn.commit()

    def page(self, chemin):
        cur = self.conn.cursor()
        cur.execute("""SELECT etat, health, inlinks_count, redirige_vers, url_finale, http_status
                         FROM seo_pages WHERE site_id = %s AND url = %s""", (self.site_id, SITE + chemin))
        return cur.fetchone()

    def marquer(self, chemin, e):
        cur = self.conn.cursor()
        run.maj_etat(cur, self.site_id, SITE + chemin, e)
        self.conn.commit()

    def test_pages_mortes_hors_du_calcul_de_sante(self):
        self.marquer("/3ds-max-histoire", run.etat_http(SITE + "/3ds-max-histoire", meta(200, SITE + "/logiciels/3ds-max/", 1)))
        self.marquer("/zone-telechargement", run.etat_http(SITE + "/zone-telechargement", meta(200, SITE + "/", 1)))
        self.marquer("/disparue", run.etat_http(SITE + "/disparue", meta(404, SITE + "/disparue")))
        run.recalculer_sante(self.conn, self.site_id, SITE + "/")

        for chemin, etat in (("/3ds-max-histoire", "redirigee"), ("/zone-telechargement", "redirigee"), ("/disparue", "supprimee")):
            e, health, inlinks, *_ = self.page(chemin)
            self.assertEqual((e, health, inlinks), (etat, None, 0), chemin)
        self.assertEqual(self.page("/3ds-max-histoire")[3], SITE + "/logiciels/3ds-max/")
        # /a : liens de l'accueil et de /b ; celui de la page redirigée /zone-telechargement ne compte plus.
        self.assertEqual(self.page("/a")[2], 2)
        self.assertIsNotNone(self.page("/a")[1])
        # La page redirigée n'a plus de liens sortants ; les liens qui pointent vers elle restent (signalés).
        cur = self.conn.cursor()
        cur.execute("SELECT count(*) FROM seo_links WHERE site_id = %s AND from_url = %s", (self.site_id, SITE + "/zone-telechargement"))
        self.assertEqual(cur.fetchone()[0], 0)
        cur.execute("SELECT count(*) FROM seo_links WHERE site_id = %s AND to_url = %s", (self.site_id, SITE + "/3ds-max-histoire"))
        self.assertEqual(cur.fetchone()[0], 2)

    def test_page_qui_revit(self):
        self.marquer("/disparue", run.etat_http(SITE + "/disparue", meta(404)))
        self.marquer("/disparue", run.etat_http(SITE + "/disparue", meta(200, SITE + "/disparue/", 1)))
        run.recalculer_sante(self.conn, self.site_id, SITE + "/")
        etat, health, inlinks, cible, finale, st = self.page("/disparue")
        self.assertEqual((etat, inlinks, cible, finale, st), ("active", 1, None, SITE + "/disparue/", 200))
        self.assertIsNotNone(health)

    def test_fusion_des_variantes_de_liens(self):
        cur = self.conn.cursor()
        for to in ("http://jurojin.net/a", "https://www.jurojin.net/a", "http://www.jurojin.net/b"):
            cur.execute("INSERT INTO seo_links (site_id, from_url, to_url, anchor) VALUES (%s, %s, %s, 'x')",
                        (self.site_id, SITE + "/", to))
        cur.execute("INSERT INTO seo_links (site_id, from_url, to_url, anchor) VALUES (%s, %s, 'https://boutique.jurojin.net/a', 'x')",
                    (self.site_id, SITE + "/"))
        run.fusionner_variantes_liens(cur, self.site_id, "jurojin.net", CANON)
        self.conn.commit()
        cur.execute("SELECT to_url FROM seo_links WHERE site_id = %s AND from_url = %s ORDER BY to_url", (self.site_id, SITE + "/"))
        self.assertEqual([r[0] for r in cur.fetchall()],
                         ["https://boutique.jurojin.net/a", SITE + "/3ds-max-histoire", SITE + "/a", SITE + "/b"])

    def _job(self, url):
        cur = self.conn.cursor()
        cur.execute("""INSERT INTO seo_jobs (site_id, job_type, status, target_url) VALUES (%s, 'crawl_page', 'running', %s)
                       RETURNING id""", (self.site_id, url))
        jid = cur.fetchone()[0]
        self.conn.commit()
        return jid

    def _resultat(self, jid):
        cur = self.conn.cursor()
        cur.execute("UPDATE seo_jobs SET status = 'done' WHERE id = %s RETURNING result", (jid,))
        r = cur.fetchone()[0]
        self.conn.commit()
        return r if isinstance(r, dict) else json.loads(r)

    def test_crawl_page_redirigee(self):
        appels = []

        def faux_fetch(url):
            appels.append(url)
            return "<main><a href='/a'>piège : contenu de la cible</a></main>", meta(200, SITE + "/logiciels/3ds-max/", 1)
        orig, wp.fetch_html = wp.fetch_html, faux_fetch
        try:
            jid = self._job(SITE + "/3ds-max-histoire/")
            run.crawl_page(self.conn, self.site, SITE + "/3ds-max-histoire/", jid)
        finally:
            wp.fetch_html = orig
        r = self._resultat(jid)
        self.assertEqual((r["etat"], r["redirige_vers"], r["sante"], r["liens_entrants"]),
                         ("redirigee", SITE + "/logiciels/3ds-max/", None, 0))
        self.assertEqual(appels, [SITE + "/3ds-max-histoire"])

    def test_crawl_page_vivante_relit_les_liens(self):
        def faux_fetch(url):
            return ("<main><a href='http://www.jurojin.net/a/'>a</a> <a href='/disparue/'>d</a></main>",
                    meta(200, SITE + "/b/", 1))
        orig, wp.fetch_html = wp.fetch_html, faux_fetch
        try:
            jid = self._job("http://jurojin.net/b")
            run.crawl_page(self.conn, self.site, "http://jurojin.net/b", jid)
        finally:
            wp.fetch_html = orig
        r = self._resultat(jid)
        self.assertEqual((r["url"], r["etat"], r["liens_sortants"]), (SITE + "/b/", "active", 2))
        cur = self.conn.cursor()
        cur.execute("SELECT to_url FROM seo_links WHERE site_id = %s AND from_url = %s ORDER BY to_url", (self.site_id, SITE + "/b"))
        self.assertEqual([x[0] for x in cur.fetchall()], [SITE + "/a", SITE + "/disparue"])

    def test_crawl_page_inconnue(self):
        jid = self._job(SITE + "/nouvelle")
        run.crawl_page(self.conn, self.site, SITE + "/nouvelle", jid)
        self.assertIn("inconnue", self._resultat(jid)["erreur"])


if __name__ == "__main__":
    unittest.main()
