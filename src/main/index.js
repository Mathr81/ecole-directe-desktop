const { app, ipcMain, Menu, powerMonitor, safeStorage, session } = require("electron");
const { ElectronChromeExtensions } = require("electron-chrome-extensions");
const path = require("path");

const { resolveUserDataPath } = require("./lib/paths");
const { initLogger } = require("./lib/logger");
const { loadCustomExtension } = require("./features/extensions");
const { setupAutoUpdater } = require("./features/updater");
const { startBadgePolling, stopBadgePolling, applyBadge } = require("./features/badge");
const { setupDownloads } = require("./features/downloads");
const { setupTray, showWindow, startedHidden } = require("./features/tray");
const {
  setupOfflineRecovery,
  waitBeforeRetry,
  describeOutage,
  isRetryableStatus,
} = require("./features/offline");
const { setupSleep, HAS_DRAFT } = require("./features/sleep");
const { showNotice, clearNotice } = require("./features/page-notice");
const { createMainWindow } = require("./windows/main-window");
const { createLoginWindow } = require("./windows/login-window");
const { createTwoFaWindow } = require("./windows/twofa-window");
const { setPaletteActions } = require("./windows/palette-window");
const { createEdApi } = require("./auth/ed-api");
const { createAuthFlow } = require("./auth/auth-flow");
const { createReloginGuard } = require("./auth/relogin-guard");
const { createExpiryWatcher, readApiCode, GRACE_MS } = require("./auth/expiry-watcher");
const { createCredentialsStore } = require("./auth/credentials-store");
const { createSiteCookies } = require("./auth/site-cookies");
const {
  toSessionStorageEntries,
  toLocalStorageEntries,
  messagerieBadgeCount,
} = require("./auth/session-payload");
const {
  readBadgeFromPage,
  readBadgeFromApi,
  showModuleBadges,
  rememberCounts,
} = require("./features/badge-sources");
const { paletteActions } = require("./features/palette-actions");

const ED_ORIGIN = "https://www.ecoledirecte.com/";
// Code de /v3/login.awp pour « identifiant et/ou mot de passe invalide ».
const CODE_BAD_CREDENTIALS = 505;
const LOADING_PAGE = path.join(__dirname, "..", "renderer", "loading", "loading.html");
const HOME_URL = "https://www.ecoledirecte.com/Accueil";
const LOGIN_URL = "https://www.ecoledirecte.com/login?cameFrom=%2FAccueil";

// =========================
// CHEMINS ET LOGGING
// =========================

console.log("NODE_ENV =", process.env.NODE_ENV);

const userDataPath = resolveUserDataPath();
initLogger(userDataPath);

console.log("userData =", userDataPath);

// =========================
// AMORCAGE DE SESSION (lu par src/preload/ed-session.js)
// =========================

let currentSessionSeed = null;
// Session renouvelee au reveil : a imposer au prochain chargement, meme si
// la page a deja une session (perimee) dans son sessionStorage.
let forceNextSeed = false;

function setSessionSeed(state, faKeys) {
  currentSessionSeed = state
    ? { session: toSessionStorageEntries(state), local: toLocalStorageEntries(faKeys) }
    : null;
}

// Le preload filtre deja l'origine ; on le reverifie ici, cote confiance :
// la session ne doit sortir que vers le site lui-meme.
ipcMain.on("ed:session-seed", (event, wanted) => {
  const frameUrl = event.senderFrame ? event.senderFrame.url : "";
  if (!frameUrl.startsWith(ED_ORIGIN) || !(wanted || forceNextSeed)) {
    event.returnValue = null;
    return;
  }
  forceNextSeed = false;
  event.returnValue = currentSessionSeed;
});

// Au reveil la page va etre rechargee : on renouvelle la session avant, pour
// qu'elle reparte avec un jeton valide plutot que d'echouer au premier clic.
// Connexion du site (mode navigateur, mot de passe) : la page ne doit pas
// recevoir de jeton mobile, voir ed-api.js. Sans fenetre : un echec, ou une
// 2FA demandee, laisse la reprise habituelle (setupExpiryRecovery) agir.
async function renewSessionBeforeWake(deps) {
  const result = await deps.authFlow.authenticate();
  if (result.status !== "ok") {
    console.warn(`Renouvellement au réveil impossible (${result.code || result.status}), la reprise prendra le relais.`);
    return;
  }
  setSessionSeed(result.state, deps.credentialsStore.read().faKeys);
  forceNextSeed = true;
  console.log("Session renouvelée au réveil.");
}

// =========================
// ECRAN D'ATTENTE
// =========================

// La fenetre principale est sandboxee : elle n'a pas ipcRenderer. On pilote
// donc le texte depuis ici.
function setLoadingStatus(mainWindow, text) {
  if (mainWindow.isDestroyed()) return;
  mainWindow.webContents.executeJavaScript(`
    (() => {
      const el = document.getElementById('status');
      if (el) el.textContent = ${JSON.stringify(text)};
    })()
  `).catch(() => {});
}

// =========================
// BANDEAUX D'AUTHENTIFICATION
// =========================

// Non bloquant : le formulaire EcoleDirecte reste utilisable en dessous.
const AUTH_BANNER_ID = "ed-auth-banner";
// Information, pas une panne : sans lui, la page se rechargerait sans
// explication au milieu de la session. Le rechargement l'emporte avec la
// page ; on ne l'efface a la main que si la reprise echoue.
const AUTH_NOTICE_ID = "ed-auth-notice";

function showAuthBanner(mainWindow, code) {
  // Pendant une panne, se connecter a la main echouerait aussi.
  const outage = code !== "TROP_DE_TENTATIVES" && lastAuthFailure && lastAuthFailure.unavailable;
  showNotice(
    mainWindow,
    AUTH_BANNER_ID,
    outage
      ? `${describeOutage(lastAuthFailure.httpStatus)} Rechargez la page (Ctrl+R) dans quelques minutes.`
      : `Connexion automatique impossible (${code}). ` +
        "Connectez-vous manuellement ci-dessous. Détails dans app.log.",
    { tone: "error" }
  );
}

// =========================
// FENETRES D'IDENTIFICATION
// =========================

// Renvoie true si des identifiants ont ete saisis, false si la fenetre a
// ete fermee sans valider.
async function promptCredentials(parent, credentialsStore, errorMessage = null) {
  const loginWindow = await createLoginWindow(parent);
  if (errorMessage) loginWindow.webContents.send("login-error", errorMessage);

  let submitted = false;
  const onSubmit = (event, credentials) => {
    if (event.sender !== loginWindow.webContents) return;
    const { username, password } = credentials || {};
    if (typeof username !== "string" || typeof password !== "string") return;
    credentialsStore.writeCredentials(username, password);
    submitted = true;
    console.log("Identifiants enregistrés.");
    if (!loginWindow.isDestroyed()) loginWindow.close();
  };
  ipcMain.on("submit-credentials", onSubmit);

  await new Promise((resolve) => loginWindow.on("closed", resolve));
  // Sans ce retrait, une fenetre fermee sans valider laissait son ecouteur
  // en place, et il s'ajoutait a celui de la fenetre suivante.
  ipcMain.removeListener("submit-credentials", onSubmit);
  return submitted;
}

async function promptTwoFa(parent, { question, propositions }) {
  const twoFaWindow = await createTwoFaWindow(parent, { question, propositions });

  return new Promise((resolve) => {
    let answered = false;

    ipcMain.once("twofa-answer", (event, answer) => {
      answered = true;
      if (!twoFaWindow.isDestroyed()) twoFaWindow.close();
      resolve(answer);
    });

    twoFaWindow.on("closed", () => {
      if (answered) return;
      ipcMain.removeAllListeners("twofa-answer");
      resolve(null);
    });
  });
}

// =========================
// AUTHENTIFICATION
// =========================

// Dernier echec d'authentification (voir auth-flow.js), ou null apres un succes.
let lastAuthFailure = null;

async function ensureAuthenticated(mainWindow, deps) {
  const { authFlow, credentialsStore, reloginGuard } = deps;

  let result = await authFlow.authenticate();

  if (result.status === "failed" && result.code === "NO_CREDENTIALS") {
    await promptCredentials(mainWindow, credentialsStore);
    result = await authFlow.authenticate();
  }

  // Mot de passe change depuis l'enregistrement : sans cette invite,
  // l'application echouait a chaque demarrage jusqu'a ce qu'on supprime
  // credentials.json a la main. Une seule invite par appel : le reloginGuard
  // borne deja le nombre d'appels.
  if (result.status === "failed" && result.code === CODE_BAD_CREDENTIALS) {
    console.warn("Identifiants refusés par ÉcoleDirecte, nouvelle saisie demandée.");
    const submitted = await promptCredentials(
      mainWindow,
      credentialsStore,
      "Identifiant ou mot de passe refusé par ÉcoleDirecte. Vérifiez-les."
    );
    if (submitted) result = await authFlow.authenticate();
  }

  if (result.status === "needs2fa") {
    console.log("Double authentification demandée.");
    const answer = await promptTwoFa(mainWindow, result);

    result = answer === null
      ? { status: "failed", code: "2FA_ANNULEE", message: "Fenêtre 2FA fermée." }
      : await authFlow.submit2faAnswer(answer);
  }

  if (result.status === "ok") {
    setSessionSeed(result.state, credentialsStore.read().faKeys);
    reloginGuard.reset();
    lastAuthFailure = null;
    console.log(`Authentification réussie (${result.state.accounts.length} compte(s)).`);
    return result.state;
  }

  console.error(`Authentification échouée (${result.code}) : ${result.message}`);
  lastAuthFailure = result;
  setSessionSeed(null, []);
  return null;
}

// La connexion a reussi : un echec de chargement n'est pas un echec
// d'authentification, et c'est la reprise (offline.js) qui s'en charge.
async function loadOrLeaveToRecovery(mainWindow, url) {
  await mainWindow.loadURL(url).catch((err) => {
    console.warn("Chargement du site échoué :", err.message);
  });
}

// =========================
// RE-LOGIN SUR REDIRECTION
// =========================

function setupReloginOnRedirect(mainWindow, deps) {
  let inProgress = false;

  mainWindow.webContents.on("did-navigate", async (event, navUrl, httpStatus) => {
    if (!navUrl.includes("/login") || inProgress) return;
    // Page d'erreur du serveur : c'est a la reprise (offline.js) d'agir.
    if (isRetryableStatus(httpStatus)) return;

    if (!deps.reloginGuard.shouldRetry()) {
      console.error("Reconnexion automatique abandonnée après trop de tentatives.");
      showAuthBanner(mainWindow, "TROP_DE_TENTATIVES");
      return;
    }

    inProgress = true;
    try {
      const delay = deps.reloginGuard.nextDelay();
      deps.reloginGuard.recordAttempt();
      console.log(`Redirection login détectée, nouvelle tentative dans ${delay} ms.`);
      await new Promise((resolve) => setTimeout(resolve, delay));

      const state = await ensureAuthenticated(mainWindow, deps);
      if (state) {
        clearNotice(mainWindow, AUTH_BANNER_ID);
        await loadOrLeaveToRecovery(mainWindow, HOME_URL);
        applyBadge(messagerieBadgeCount(state), mainWindow);
      } else {
        showAuthBanner(mainWindow, "AUTH_ECHOUEE");
      }
    } finally {
      inProgress = false;
    }
  });
}

// =========================
// REPRISE SUR SESSION EXPIREE
// =========================

// EcoleDirecte est un SPA : quand le jeton meurt pendant une periode
// d'inactivite, il n'y a aucune navigation a intercepter. Le site affiche sa
// propre modale « Votre session est invalide ou expiree, identifiez-vous a
// nouveau », qui redemande le mot de passe. On la devance.

// Ecrit la session fraiche dans la page avant de la recharger. Le
// sessionStorage survit a un rechargement dans le meme onglet : au reboot
// d'Angular, l'hydratation trouve donc le nouveau jeton. Le preload voit une
// session valide et n'a rien a re-semer.
async function writeSessionIntoPage(mainWindow, state, faKeys) {
  const seed = {
    session: toSessionStorageEntries(state),
    local: toLocalStorageEntries(faKeys),
  };

  await mainWindow.webContents.executeJavaScript(`
    (() => {
      const seed = ${JSON.stringify(seed)};
      for (const [key, value] of Object.entries(seed.session)) {
        sessionStorage.setItem(key, value);
      }
      for (const [key, value] of Object.entries(seed.local)) {
        localStorage.setItem(key, value);
      }
    })()
  `);
}

function setupExpiryRecovery(mainWindow, deps) {
  const watcher = createExpiryWatcher();
  let timer = null;
  let inProgress = false;

  const cancelTimer = () => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };

  // `quiet` : reprise anticipee, l'utilisateur n'est pas devant l'ecran.
  // Pas d'annonce, la page se recharge simplement.
  async function recover({ quiet = false } = {}) {
    cancelTimer();
    if (inProgress || mainWindow.isDestroyed()) return;

    if (!deps.reloginGuard.shouldRetry()) {
      console.error("Session expirée : trop de tentatives, reprise abandonnée.");
      showAuthBanner(mainWindow, "TROP_DE_TENTATIVES");
      return;
    }

    inProgress = true;
    try {
      // On revient sur la page ou l'utilisateur se trouvait, pas sur
      // l'accueil. Si l'on n'est pas sur le site — ecran d'attente encore
      // affiche, par exemple — l'accueil est le seul repli sensé.
      const current = mainWindow.webContents.getURL();
      const target = current.startsWith(ED_ORIGIN) ? current : HOME_URL;

      console.log(`Session expirée détectée${quiet ? " (en votre absence)" : ""}, réauthentification par API.`);
      if (!quiet) showNotice(mainWindow, AUTH_NOTICE_ID, "Session expirée, reconnexion…");
      deps.reloginGuard.recordAttempt();

      const state = await ensureAuthenticated(mainWindow, deps);
      if (!state) {
        clearNotice(mainWindow, AUTH_NOTICE_ID);
        showAuthBanner(mainWindow, "SESSION_EXPIREE");
        return;
      }

      await writeSessionIntoPage(mainWindow, state, deps.credentialsStore.read().faKeys);
      await loadOrLeaveToRecovery(mainWindow, target);

      clearNotice(mainWindow, AUTH_BANNER_ID);
      applyBadge(messagerieBadgeCount(state), mainWindow);
      console.log("Session rétablie sans intervention.");
    } catch (err) {
      console.error("Reprise sur session expirée impossible :", err.message);
      clearNotice(mainWindow, AUTH_NOTICE_ID);
      showAuthBanner(mainWindow, "SESSION_EXPIREE");
    } finally {
      inProgress = false;
      watcher.reset();
    }
  }

  session.defaultSession.webRequest.onHeadersReceived(
    { urls: ["*://api.ecoledirecte.com/*"] },
    (details, callback) => {
      // Rendre la main tout de suite : la reponse ne doit pas attendre.
      callback({});

      // Seul le trafic de la page dit si SA session expire. Nos propres
      // appels (badge par le jeton de la page, connexions dediees) passent
      // par ce meme session.fetch, sans webContents : un 520 de leur part
      // ne doit pas recharger la page.
      if (mainWindow.isDestroyed() || details.webContentsId !== mainWindow.webContents.id) return;

      const action = watcher.note({ url: details.url, code: readApiCode(details.responseHeaders) });

      if (action === "arm") {
        cancelTimer();
        timer = setTimeout(() => {
          if (watcher.graceElapsed() === "fire") recover();
        }, GRACE_MS);
      } else if (action === "cancel") {
        cancelTimer();
      } else if (action === "fire") {
        recover();
      }
    }
  );

  mainWindow.on("closed", cancelTimer);
  return { recover };
}

// Le jeton de la page est mort (repere par le badge) alors que la fenetre
// reste ouverte. Si l'utilisateur est absent, on renouvelle et recharge tout
// de suite : a son retour, la page marche. S'il est la, on ne recharge pas
// sous ses yeux ; la reprise au premier echec de la page s'en chargera.
const IDLE_BEFORE_RENEW_S = 60;

async function renewIfIdle(mainWindow, recover) {
  if (mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
  if (powerMonitor.getSystemIdleTime() < IDLE_BEFORE_RENEW_S) return;
  const hasDraft = await mainWindow.webContents.executeJavaScript(HAS_DRAFT).catch(() => true);
  if (hasDraft) return;
  await recover({ quiet: true });
}

// =========================
// MAIN
// =========================

let mainWindowRef = null;

async function main() {
  const credentialsStore = createCredentialsStore(
    path.join(userDataPath, "credentials.json"),
    safeStorage
  );

  const ses = session.defaultSession;
  const siteCookies = createSiteCookies(ses.cookies);

  const edApi = createEdApi({
    fetchImpl: (url, init) => ses.fetch(url, init),
    readGtkCookie: async () => {
      const cookies = await ses.cookies.get({ name: "GTK" });
      return cookies.length > 0 ? cookies[0].value : "";
    },
    dropStaleCookies: siteCookies.dropStaleTwins,
    userAgent: ses.getUserAgent(),
  });

  const deps = {
    edApi,
    authFlow: createAuthFlow({ edApi, credentialsStore }),
    credentialsStore,
    reloginGuard: createReloginGuard(),
  };

  const extensions = new ElectronChromeExtensions({ session: ses, license: "GPL-3.0" });
  await loadCustomExtension(ses, userDataPath);

  const mainWindow = createMainWindow();
  mainWindowRef = mainWindow;
  extensions.addTab(mainWindow.webContents, mainWindow);

  Menu.setApplicationMenu(null);
  setupTray(mainWindow);
  setupSleep(mainWindow, {
    loadingPage: LOADING_PAGE,
    showStatus: (text) => setLoadingStatus(mainWindow, text),
    beforeWake: () => renewSessionBeforeWake(deps),
  });
  if (startedHidden()) mainWindow.hide();

  setupReloginOnRedirect(mainWindow, deps);
  const { recover } = setupExpiryRecovery(mainWindow, deps);

  // Sans cela la fenetre reste blanche pendant toute l'authentification puis
  // le chargement du site, soit environ trois secondes ou l'application
  // parait figee. L'ecran sert aussi d'arriere-plan aux fenetres de
  // connexion et de double authentification.
  await mainWindow.loadFile(LOADING_PAGE);
  setupOfflineRecovery(mainWindow, {
    loadingPage: LOADING_PAGE,
    showStatus: (text) => setLoadingStatus(mainWindow, text),
    clearCookies: siteCookies.clearSessionCookies,
  });

  setLoadingStatus(mainWindow, "Authentification…");

  // L'authentification a lieu AVANT toute navigation vers le site : le
  // preload trouve ainsi la session prete et l'ecrit avant le boot d'Angular.
  let state = await ensureAuthenticated(mainWindow, deps);

  // Pas de reseau, ou EcoleDirecte muet : on reessaie en le disant, plutot
  // que d'ouvrir un site qui ne chargera pas.
  while (!state && lastAuthFailure.unavailable) {
    await waitBeforeRetry((text) => setLoadingStatus(mainWindow, text), lastAuthFailure.httpStatus);
    if (mainWindow.isDestroyed()) return;
    await siteCookies.clearSessionCookies();
    setLoadingStatus(mainWindow, "Authentification…");
    state = await ensureAuthenticated(mainWindow, deps);
  }

  setLoadingStatus(mainWindow, "Chargement d'ÉcoleDirecte…");
  // Un echec de chargement ne doit pas interrompre la suite (badge, mises a
  // jour, telechargements) : la reprise hors ligne rechargera la page.
  await loadOrLeaveToRecovery(mainWindow, state ? HOME_URL : LOGIN_URL);

  // Si l'injection de session avait echoue, le SPA nous renverrait ici
  // vers /login : cette ligne est le temoin le plus direct.
  console.log("URL après chargement :", mainWindow.webContents.getURL());

  if (state) {
    // Le compteur du badge est deja dans la reponse de login, inutile
    // d'attendre le premier scrutage du DOM.
    applyBadge(messagerieBadgeCount(state), mainWindow);
    showModuleBadges(mainWindow, state);
    rememberCounts(state);
  } else {
    showAuthBanner(mainWindow, "AUTH_ECHOUEE");
  }

  startBadgePolling({
    mainWindow,
    readLocalCount: () => readBadgeFromPage(mainWindow, deps.edApi, () => {
      renewIfIdle(mainWindow, recover).catch((err) => console.warn("Renouvellement anticipé échoué :", err.message));
    }),
    refreshRemoteCount: () => readBadgeFromApi(deps, mainWindow),
    initialCount: state ? messagerieBadgeCount(state) : 0,
  });
  const updater = setupAutoUpdater(mainWindow);
  setPaletteActions(paletteActions(mainWindow, deps, { updater, logFile: path.join(userDataPath, "app.log") }));

  // Les pieces jointes d'EcoleDirecte partent directement dans le dossier
  // Telechargements, sans boite de dialogue, avec l'avancement en bas a
  // droite — comme dans un navigateur.
  setupDownloads(session.defaultSession, mainWindow);
}

// =========================
// APP LIFECYCLE
// =========================

// Deux processus Chromium sur un meme profil ne peuvent plus ecrire le
// cache ni la base des service workers : l'extension cesse silencieusement
// de fonctionner. Le verrou empeche ce cas, y compris lorsqu'on lance
// l'application installee deux fois.
if (!app.requestSingleInstanceLock()) {
  console.warn("Une autre instance utilise déjà ce profil, fermeture.");
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindowRef || mainWindowRef.isDestroyed()) return;
    // La fenetre peut etre cachee dans la zone de notification.
    showWindow(mainWindowRef);
  });

  // Meme identifiant que l'installeur (build.appId) : sous Windows, les
  // notifications sont rattachees a l'application par cet identifiant.
  // En developpement, Electron cree un raccourci « Electron » vers
  // electron.exe pour l'identifiant : partage avec l'app installee, il lui
  // volait ses notifications (icone d'Electron, clic qui lance electron.exe).
  if (process.platform === "win32") {
    app.setAppUserModelId(app.isPackaged ? "desktop.ecole-directe.app" : "desktop.ecole-directe.app.dev");
  }

  app.whenReady().then(() => {
    main().catch((err) => {
      console.error("Erreur lors du lancement :", err);
    });
  });
}

app.on("window-all-closed", () => {
  stopBadgePolling();
  if (process.platform !== "darwin") app.quit();
});

app.on("will-quit", () => {
  stopBadgePolling();
});
