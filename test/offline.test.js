const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  isOfflineError,
  isRetryableStatus,
  describeOutage,
  setupOfflineRecovery,
} = require("../src/main/features/offline");

test("une coupure reseau est reconnue", () => {
  assert.equal(isOfflineError(-106), true); // ERR_INTERNET_DISCONNECTED
  assert.equal(isOfflineError(-105), true); // ERR_NAME_NOT_RESOLVED
  assert.equal(isOfflineError(-337), true); // ERR_HTTP2_PROTOCOL_ERROR
});

test("une navigation annulee n'est pas une coupure", () => {
  assert.equal(isOfflineError(-3), false); // ERR_ABORTED
  assert.equal(isOfflineError(0), false);
});

test("seules les erreurs HTTP passageres sont reessayees", () => {
  for (const status of [400, 429, 431, 500, 502, 503]) assert.equal(isRetryableStatus(status), true);
  for (const status of [-1, 0, 200, 302, 403, 404]) assert.equal(isRetryableStatus(status), false);
});

test("le message distingue la coupure, la panne et le refus", () => {
  assert.match(describeOutage(503, false), /Pas de connexion/);
  assert.match(describeOutage(503, true), /maintenance \(erreur 503\)/);
  assert.match(describeOutage(400, true), /refusé la demande \(erreur 400\)/);
  assert.match(describeOutage(200, true), /inattendue/);
  assert.match(describeOutage(0, true), /ne répond pas/);
});

// Le cas reel : trop de cookies, le site repond 400 ou coupe la connexion
// jusqu'a ce qu'on les efface.
test("la page revient sans attendre une fois les cookies effaces", async () => {
  const url = "https://www.ecoledirecte.com/Accueil";
  for (const fail of [
    (contents) => contents.emit("did-navigate", {}, url, 400),
    (contents) => contents.emit("did-fail-load", {}, -100, "", url, true),
  ]) {
    const steps = [];
    const webContents = new EventEmitter();
    await new Promise((resolve) => {
      setupOfflineRecovery({
        webContents,
        isDestroyed: () => false,
        loadFile: async () => { steps.push("attente"); },
        loadURL: async (target) => {
          steps.push(target);
          webContents.emit("did-navigate", {}, target, 200);
          resolve();
        },
      }, {
        loadingPage: "loading.html",
        showStatus: () => {},
        clearCookies: async () => { steps.push("cookies"); return 12; },
      });
      fail(webContents);
    });
    assert.deepEqual(steps, ["attente", "cookies", url]);
  }
});
