// Menage des cookies d'EcoleDirecte.
//
// Chaque GET gtk=1 pose, a cote de GTK, un cookie jumeau dont le NOM change
// avec le temps : il s'ajoute aux precedents au lieu de les remplacer, ~1 Ko
// a chaque connexion. Au-dela de 8 Ko, www.ecoledirecte.com repond 400, puis
// coupe la connexion, jusqu'au redemarrage de l'application (ce sont des
// cookies de session). Mesures dans docs/ecoledirecte-api.md.

const DOMAIN = "ecoledirecte.com";

function isGtkTwin(cookie) {
  return cookie.session === true && /^[0-9a-f]{100,}$/i.test(cookie.name);
}

// `jar` est session.cookies, injecte pour les tests.
function createSiteCookies(jar) {
  let previousTwins = new Set();

  async function remove(cookies) {
    for (const { domain, path, name } of cookies) {
      await jar.remove(`https://${domain.replace(/^\./, "")}${path}`, name);
    }
  }

  // A appeler avant chaque GET gtk=1. On n'efface que les jumeaux deja la a
  // l'appel precedent : celui d'une connexion en cours en parallele survit.
  async function dropStaleTwins() {
    const twins = (await jar.get({ domain: DOMAIN })).filter(isGtkTwin);
    await remove(twins.filter((cookie) => previousTwins.has(cookie.name)));
    previousTwins = new Set(twins.map((cookie) => cookie.name));
  }

  // Meme effet qu'un redemarrage. Renvoie le nombre de cookies effaces, 0 en
  // cas d'echec : le menage ne doit pas interrompre la reprise qui l'appelle.
  async function clearSessionCookies() {
    try {
      const cookies = (await jar.get({ domain: DOMAIN })).filter((cookie) => cookie.session);
      await remove(cookies);
      return cookies.length;
    } catch (err) {
      console.warn("Effacement des cookies impossible :", err.message);
      return 0;
    }
  }

  return { dropStaleTwins, clearSessionCookies };
}

module.exports = { createSiteCookies };
