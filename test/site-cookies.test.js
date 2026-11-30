const test = require("node:test");
const assert = require("node:assert/strict");
const { createSiteCookies } = require("../src/main/auth/site-cookies");

const cookie = (name, session = true) => ({ name, session, domain: ".ecoledirecte.com", path: "/" });
const twin = (digit) => cookie(digit.repeat(460));

function makeJar(initial = []) {
  let cookies = initial;
  return {
    add: (c) => { cookies = [...cookies.filter((o) => o.name !== c.name), c]; },
    names: () => cookies.map((c) => c.name[0]),
    get: async () => cookies,
    remove: async (url, name) => {
      assert.equal(url, "https://ecoledirecte.com/");
      cookies = cookies.filter((c) => c.name !== name);
    },
  };
}

test("les jumeaux du GTK ne s'accumulent pas au fil des connexions", async () => {
  const jar = makeJar([cookie("GTK"), cookie("preference", false)]);
  const { dropStaleTwins } = createSiteCookies(jar);

  for (const digit of "0123456789abcdef") {
    await dropStaleTwins();
    jar.add(twin(digit));
  }

  // Le dernier, et celui d'avant : une connexion en parallele peut s'en servir.
  assert.deepEqual(jar.names(), ["G", "p", "e", "f"]);
});

test("clearSessionCookies garde les cookies persistants", async () => {
  const jar = makeJar([cookie("GTK"), twin("a"), cookie("preference", false)]);
  assert.equal(await createSiteCookies(jar).clearSessionCookies(), 2);
  assert.deepEqual(jar.names(), ["p"]);
});
