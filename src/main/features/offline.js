// Hors ligne ou EcoleDirecte en panne : plutot qu'une page d'erreur, l'ecran
// d'attente dit ce qui se passe, et l'on repart seul des que possible.
const { net } = require("electron");

// Codes reseau de Chromium qui signifient « pas de reseau » ou « serveur
// injoignable ». ERR_ABORTED (-3) n'en fait pas partie : c'est une
// navigation annulee, par le SPA lui-meme ou par un telechargement.
const OFFLINE_ERRORS = new Set([
  -7,   // ERR_TIMED_OUT
  -21,  // ERR_NETWORK_CHANGED
  -100, // ERR_CONNECTION_CLOSED
  -101, // ERR_CONNECTION_RESET
  -102, // ERR_CONNECTION_REFUSED
  -103, // ERR_CONNECTION_ABORTED
  -104, // ERR_CONNECTION_FAILED
  -105, // ERR_NAME_NOT_RESOLVED
  -106, // ERR_INTERNET_DISCONNECTED
  -109, // ERR_ADDRESS_UNREACHABLE
  -118, // ERR_CONNECTION_TIMED_OUT
  -137, // ERR_NAME_RESOLUTION_FAILED
  -324, // ERR_EMPTY_RESPONSE
  -331, // ERR_NETWORK_IO_SUSPENDED (sortie de veille du PC)
  -337, // ERR_HTTP2_PROTOCOL_ERROR
  -352, // ERR_HTTP2_PING_FAILED
  -356, // ERR_QUIC_PROTOCOL_ERROR
  -379, // ERR_HTTP_RESPONSE_CODE_FAILURE (erreur HTTP sans contenu)
  -803, // ERR_DNS_TIMED_OUT
]);

const POLL_MS = 3000;
// Reseau present mais EcoleDirecte muet (maintenance, panne) : on ne
// martele pas le serveur.
const RETRY_MS = 30 * 1000;

function isOfflineError(code) {
  return OFFLINE_ERRORS.has(code);
}

// Reponses HTTP du site qui valent une nouvelle tentative. 400 et 431 en
// font partie : c'est ce que donnent des cookies trop gros, effaces avant de
// reessayer. Un 403 ou un 404 ne changerait pas en insistant.
function isRetryableStatus(status) {
  return [400, 408, 429, 431].includes(status) || status >= 500;
}

/** Dit ce qui ne va pas. `httpStatus` vaut 0 si rien n'a repondu. */
function describeOutage(httpStatus, online = net.isOnline()) {
  if (!online) return "Pas de connexion à Internet.";
  if (httpStatus >= 500) return `ÉcoleDirecte est en panne ou en maintenance (erreur ${httpStatus}).`;
  if (httpStatus >= 400) return `ÉcoleDirecte a refusé la demande (erreur ${httpStatus}).`;
  if (httpStatus > 0) return "ÉcoleDirecte a renvoyé une réponse inattendue.";
  return "ÉcoleDirecte ne répond pas.";
}

// net.isOnline() ne voit que la connexion locale : un EcoleDirecte en panne
// est traite a part, par waitBeforeRetry.
function waitUntilOnline(pollMs = POLL_MS) {
  return new Promise((resolve) => {
    if (net.isOnline()) return resolve();
    const timer = setInterval(() => {
      if (!net.isOnline()) return;
      clearInterval(timer);
      resolve();
    }, pollMs);
  });
}

/**
 * Attend le moment de reessayer, en disant pourquoi : retour du reseau s'il
 * est coupe, sinon un delai fixe.
 */
async function waitBeforeRetry(showStatus, httpStatus = 0) {
  if (!net.isOnline()) {
    showStatus(`${describeOutage(httpStatus, false)} Reprise automatique dès son retour…`);
    await waitUntilOnline();
    return;
  }
  showStatus(`${describeOutage(httpStatus, true)} Nouvelle tentative dans 30 secondes…`);
  await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
}

/**
 * Sur un echec du document principal (reseau ou erreur HTTP), affiche l'ecran
 * d'attente puis recharge l'URL perdue des que possible.
 *
 * `clearCookies` efface les cookies de session du site et renvoie leur
 * nombre : trop gros, ils suffisent a rendre le site injoignable.
 */
function setupOfflineRecovery(mainWindow, { loadingPage, showStatus, clearCookies }) {
  let waiting = false;
  // Statut HTTP de la derniere page du site, 0 si rien n'a repondu.
  let httpStatus = 0;

  async function recover(url) {
    if (waiting) return;
    waiting = true;
    try {
      for (let attempt = 1; ; attempt += 1) {
        await mainWindow.loadFile(loadingPage);
        const cleared = await clearCookies();
        // La cause est peut-etre levee : on reessaie sans attendre. Une seule
        // fois, car le site peut reposer un cookie a chaque reponse.
        if (attempt === 1 && cleared > 0) showStatus("Reconnexion à ÉcoleDirecte…");
        else await waitBeforeRetry(showStatus, httpStatus);
        if (mainWindow.isDestroyed()) return;

        httpStatus = 0;
        try {
          await mainWindow.loadURL(url);
          if (!isRetryableStatus(httpStatus)) return;
          console.warn(`Toujours en erreur (HTTP ${httpStatus}).`);
        } catch (err) {
          // Seul un nouvel echec reseau justifie de recommencer : une
          // navigation annulee par le site lui-meme n'en est pas un.
          if (!isOfflineError(err.errno)) return;
          console.warn(`Toujours injoignable (${err.errno}).`);
        }
      }
    } catch (err) {
      console.error("Reprise après échec de chargement impossible :", err.message);
    } finally {
      waiting = false;
    }
  }

  mainWindow.webContents.on("did-fail-load", (_event, code, _desc, url, isMainFrame) => {
    if (!isMainFrame || !isOfflineError(code) || !url.startsWith("https://")) return;
    httpStatus = 0;
    if (!waiting) console.warn(`Hors ligne (${code}) en chargeant ${url.slice(0, 110)}`);
    recover(url);
  });

  // Une erreur HTTP est un chargement reussi pour Chromium : pas de
  // did-fail-load, la page d'erreur du serveur resterait affichee.
  mainWindow.webContents.on("did-navigate", (_event, url, status) => {
    if (!url.startsWith("https://")) return;
    httpStatus = status;
    if (!isRetryableStatus(status)) return;
    if (!waiting) console.warn(`Erreur HTTP ${status} en chargeant ${url.slice(0, 110)}`);
    recover(url);
  });
}

module.exports = {
  isOfflineError,
  isRetryableStatus,
  describeOutage,
  waitUntilOnline,
  waitBeforeRetry,
  setupOfflineRecovery,
  OFFLINE_ERRORS,
};
