const test = require("node:test");
const assert = require("node:assert/strict");
const { createEdApi, MOBILE_USER_AGENT } = require("../src/main/auth/ed-api");

function makeApi(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (next.headers || {})[name.toLowerCase()] ?? null },
      json: async () => next.body,
    };
  };
  const api = createEdApi({
    fetchImpl,
    readGtkCookie: async () => "GTKVALUE",
    apiVersion: "4.101.2",
    userAgent: "UA",
    warn: () => {},
  });
  return { api, calls };
}

const OK_BODY = { code: 200, token: "T", data: { accounts: [] } };

// La page ne doit jamais recevoir de jeton mobile : le serveur ne repond
// pas pareil a l'app (cahier de texte « a venir » avec les jours passes).
test("login appelle gtk puis login en mode navigateur et transmet X-Gtk", async () => {
  const { api, calls } = makeApi([{ body: {} }, { body: OK_BODY }]);
  const res = await api.login({ identifiant: "u", motdepasse: "p", uuid: "U1" });

  assert.match(calls[0].url, /login\.awp\?gtk=1/);
  assert.match(calls[1].url, /v=4\.101\.2/);
  assert.equal(calls[1].init.headers["User-Agent"], "UA");
  assert.equal(calls[1].init.headers["X-Gtk"], "GTKVALUE");
  assert.equal(res.mode, "browser");
  assert.equal(calls.length, 2);
});

test("loginMobile se presente comme l'application mobile", async () => {
  const { api, calls } = makeApi([{ body: {} }, { body: OK_BODY }]);
  const res = await api.loginMobile({ identifiant: "u", motdepasse: "p", uuid: "U1" });

  assert.match(calls[1].url, /v=8\.0\.0/);
  assert.equal(calls[0].init.headers["User-Agent"], MOBILE_USER_AGENT);
  assert.equal(calls[1].init.headers["User-Agent"], MOBILE_USER_AGENT);
  assert.equal(res.mode, "mobile");
});

// Repli si EcoleDirecte change la version mobile attendue.
test("loginMobile retente en mode navigateur si le mode mobile est refuse", async () => {
  const { api, calls } = makeApi([
    { body: {} }, { body: { code: 517, message: "Aucun compte", data: {} } },
    { body: {} }, { body: OK_BODY },
  ]);
  const res = await api.loginMobile({ identifiant: "u", motdepasse: "p", uuid: "U1" });

  assert.equal(res.code, 200);
  assert.equal(res.mode, "browser");
  assert.match(calls[3].url, /v=4\.101\.2/);
  assert.equal(calls[3].init.headers["User-Agent"], "UA");
});

test("loginMobile ne se replie pas sur une 2FA demandee en mode mobile", async () => {
  const { api, calls } = makeApi([{ body: {} }, { body: { code: 250, token: "TF", data: {} } }]);
  const res = await api.loginMobile({ identifiant: "u", motdepasse: "p", uuid: "U1" });
  assert.equal(res.code, 250);
  assert.equal(res.mode, "mobile");
  assert.equal(calls.length, 2);
});

test("login encode le corps en data= urlencode", async () => {
  const { api, calls } = makeApi([{ body: {} }, { body: OK_BODY }]);
  await api.login({ identifiant: "u", motdepasse: "p", uuid: "U1" });

  const payload = JSON.parse(new URLSearchParams(calls[1].init.body).get("data"));
  assert.equal(payload.identifiant, "u");
  assert.equal(payload.motdepasse, "p");
  assert.equal(payload.isReLogin, false);
  assert.equal(payload.uuid, "U1");
});

test("login joint les cles fa quand elles existent", async () => {
  const { api, calls } = makeApi([{ body: {} }, { body: OK_BODY }]);
  await api.login({ identifiant: "u", motdepasse: "p", uuid: "U1", fa: [{ cn: "c", cv: "v" }] });

  const payload = JSON.parse(new URLSearchParams(calls[1].init.body).get("data"));
  assert.deepEqual(payload.fa, [{ cn: "c", cv: "v" }]);
});

test("login omet fa quand il n'y a pas de cles", async () => {
  const { api, calls } = makeApi([{ body: {} }, { body: OK_BODY }]);
  await api.login({ identifiant: "u", motdepasse: "p", uuid: "U1", fa: [] });

  const payload = JSON.parse(new URLSearchParams(calls[1].init.body).get("data"));
  assert.equal("fa" in payload, false);
});

// Verifie sur l'API reelle : sur un 250 le jeton exploitable est celui du
// CORPS de reponse. L'entete x-token en porte un autre, que doubleauth
// rejette avec un code 520.
test("login prend le token 2FA dans le corps, pas dans l'entete x-token", async () => {
  const { api } = makeApi([
    { body: {} },
    { body: { code: 250, token: "TWOFA_BODY", data: {} }, headers: { "x-token": "AUTRE_JETON" } },
  ]);
  const res = await api.login({ identifiant: "u", motdepasse: "p", uuid: "U1" });
  assert.equal(res.code, 250);
  assert.equal(res.twoFaToken, "TWOFA_BODY");
});

test("login ne remonte pas de token 2FA quand la connexion reussit", async () => {
  const { api } = makeApi([{ body: {} }, { body: OK_BODY }]);
  const res = await api.login({ identifiant: "u", motdepasse: "p", uuid: "U1" });
  assert.equal(res.twoFaToken, "");
});

test("login remonte le code 505 sans lever d'exception", async () => {
  const { api } = makeApi([
    { body: {} },
    { body: { code: 505, token: "", message: "Mot de passe invalide !", data: {} } },
  ]);
  const res = await api.login({ identifiant: "u", motdepasse: "bad", uuid: "U1" });
  assert.equal(res.code, 505);
  assert.equal(res.message, "Mot de passe invalide !");
});

test("get2faQuestion decode le base64", async () => {
  const { api } = makeApi([
    {
      body: {
        code: 200,
        data: {
          question: Buffer.from("Question ?").toString("base64"),
          propositions: [Buffer.from("Oui").toString("base64")],
        },
      },
    },
  ]);
  const res = await api.get2faQuestion("TWOFA");
  assert.equal(res.question, "Question ?");
  assert.deepEqual(res.propositions, ["Oui"]);
});

// L'API rejette X-Token sur doubleauth (code 520) : seul 2FA-Token passe.
test("get2faQuestion envoie le jeton dans l'entete 2FA-Token", async () => {
  const { api, calls } = makeApi([{ body: { code: 200, data: { question: "", propositions: [] } } }]);
  await api.get2faQuestion("TWOFA");
  assert.equal(calls[0].init.headers["2FA-Token"], "TWOFA");
  assert.equal("X-Token" in calls[0].init.headers, false);
});

test("send2faAnswer envoie le jeton dans l'entete 2FA-Token", async () => {
  const { api, calls } = makeApi([{ body: { code: 200, data: { cn: "C", cv: "V" } } }]);
  await api.send2faAnswer("Oui", "TWOFA");
  assert.equal(calls[0].init.headers["2FA-Token"], "TWOFA");
  assert.equal("X-Token" in calls[0].init.headers, false);
});

test("send2faAnswer encode le choix en base64 et renvoie cn/cv", async () => {
  const { api, calls } = makeApi([{ body: { code: 200, data: { cn: "C", cv: "V" } } }]);
  const res = await api.send2faAnswer("Oui", "TWOFA");

  const payload = JSON.parse(new URLSearchParams(calls[0].init.body).get("data"));
  assert.equal(payload.choix, Buffer.from("Oui").toString("base64"));
  assert.deepEqual(res, { cn: "C", cv: "V" });
});

test("relogin envoie isReLogin et l'accesstoken sans mot de passe", async () => {
  const { api, calls } = makeApi([{ body: {} }, { body: OK_BODY }]);
  const res = await api.relogin({ identifiant: "u", uuid: "U1", typeCompte: "E", accesstoken: "AT" });

  const payload = JSON.parse(new URLSearchParams(calls[1].init.body).get("data"));
  assert.equal(payload.isReLogin, true);
  assert.equal(payload.accesstoken, "AT");
  assert.equal(payload.typeCompte, "E");
  // Valeur envoyee par le SPA natif.
  assert.equal(payload.motdepasse, "???");
  assert.equal(calls[1].init.headers["User-Agent"], MOBILE_USER_AGENT);
  assert.equal(calls[1].init.headers["X-Gtk"], "GTKVALUE");
  assert.equal(res.mode, "mobile");
});

test("unreadMessagesCount lit le compteur avec le jeton de la page", async () => {
  const { api, calls } = makeApi([{
    body: { code: 200, data: { pagination: { messagesRecusCount: 71, messagesRecusNotReadCount: 3 } } },
  }]);
  const res = await api.unreadMessagesCount({ token: "TOK", eleveId: 5618 });

  assert.deepEqual(res, { count: 3, expired: false });
  assert.match(calls[0].url, /\/v3\/eleves\/5618\/messages\.awp\?.*verbe=get/);
  assert.match(calls[0].url, /v=4\.101\.2/);
  assert.equal(calls[0].init.headers["X-Token"], "TOK");
});

test("unreadMessagesCount signale un jeton expire", async () => {
  for (const code of [520, 525]) {
    const { api } = makeApi([{ body: { code, message: "Token invalide !" } }]);
    assert.deepEqual(await api.unreadMessagesCount({ token: "OLD", eleveId: 1 }), { count: null, expired: true });
  }
});

test("unreadMessagesCount ne prend pas une autre erreur pour une expiration", async () => {
  const { api } = makeApi([{ body: { code: 500, message: "Erreur" } }]);
  assert.deepEqual(await api.unreadMessagesCount({ token: "T", eleveId: 1 }), { count: null, expired: false });
});

test("unreadMessagesCount part avec l'UA du navigateur, celui du jeton de la page", async () => {
  const { api, calls } = makeApi([{ body: { code: 200, data: { pagination: { messagesRecusNotReadCount: 0 } } } }]);
  await api.unreadMessagesCount({ token: "TOK", eleveId: 1 });
  assert.equal(calls[0].init.headers["User-Agent"], "UA");
});

// Une page d'erreur HTML (400, maintenance) est une panne, pas un refus.
test("une reponse sans code metier leve une erreur portant le statut HTTP", async () => {
  for (const json of [
    async () => JSON.parse("<html>"),
    async () => ({ erreur: "maintenance" }),
  ]) {
    let calls = 0;
    const api = createEdApi({
      fetchImpl: async () => {
        calls += 1;
        return calls === 1 ? { ok: true, status: 200 } : { ok: false, status: 400, json };
      },
      readGtkCookie: async () => "GTK",
      userAgent: "UA",
    });
    await assert.rejects(api.login({ identifiant: "u", motdepasse: "p" }), { httpStatus: 400 });
  }
});

// Sans GTK le login repond 505 : l'app redemanderait le mot de passe a tort.
test("un GET gtk en erreur interrompt la connexion avant l'envoi du mot de passe", async () => {
  let calls = 0;
  const api = createEdApi({
    fetchImpl: async () => { calls += 1; return { ok: false, status: 503 }; },
    readGtkCookie: async () => "",
    userAgent: "UA",
  });
  await assert.rejects(api.login({ identifiant: "u", motdepasse: "p" }), { httpStatus: 503 });
  assert.equal(calls, 1);
});

test("le menage des cookies precede le GET gtk, et son echec ne bloque rien", async () => {
  const order = [];
  const api = createEdApi({
    fetchImpl: async (url) => {
      order.push(url.includes("gtk=1") ? "gtk" : "login");
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => OK_BODY };
    },
    readGtkCookie: async () => "GTK",
    dropStaleCookies: async () => { order.push("menage"); throw new Error("jar"); },
    userAgent: "UA",
    warn: () => {},
  });
  assert.equal((await api.login({ identifiant: "u", motdepasse: "p" })).code, 200);
  assert.deepEqual(order, ["menage", "gtk", "login"]);
});
