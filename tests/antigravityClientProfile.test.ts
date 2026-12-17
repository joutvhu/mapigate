process.env.NODE_ENV = "test";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ANTIGRAVITY_CLIENT_PROFILE,
  resolveClientProfile,
  getAntigravityClientBuild,
  getAntigravityUserAgent,
  parseAgyVersionJson,
  parseGoBuildInfoCl,
} from "../src/providers/runtime/antigravity/clientBuild.js";

const UA_FORMAT = /^antigravity\/hub\/[^ ]+ \(os_type=[^;]+; arch=[^;]+; cl=\d+; auth_method=oauth\)$/;

// The documented per-profile fallback pairs (from generation-ua-finding.md).
const DESKTOP = { version: "2.41.1", cl: "1044616450" };
const IDE = { version: "1.6.0", cl: "1042562424" };

function clearEnv() {
  delete process.env.MAPIGATE_ANTIGRAVITY_CLIENT_VERSION;
  delete process.env.MAPIGATE_ANTIGRAVITY_CLIENT_CL;
  delete process.env.MAPIGATE_ANTIGRAVITY_CLIENT_PATH;
  delete process.env.MAPIGATE_ANTIGRAVITY_CLIENT_PROFILE;
}

describe("Antigravity client profile (atomic fingerprint per profile)", () => {
  it("(a) default profile is desktop-hub when nothing is set", () => {
    clearEnv();
    try {
      assert.equal(DEFAULT_ANTIGRAVITY_CLIENT_PROFILE, "desktop-hub");
      assert.equal(resolveClientProfile(), "desktop-hub");
      assert.equal(resolveClientProfile(null), "desktop-hub");
      assert.equal(resolveClientProfile("not-a-real-profile"), "desktop-hub");

      const build = getAntigravityClientBuild();
      assert.equal(build.profile, "desktop-hub");
      assert.equal(build.source, "fallback");
      assert.equal(build.version, DESKTOP.version);
      assert.equal(build.cl, DESKTOP.cl);
      assert.match(getAntigravityUserAgent(), UA_FORMAT);
    } finally {
      clearEnv();
    }
  });

  it("(b) each profile resolves its OWN version+cl as a set — no cross-install mixing", () => {
    clearEnv();
    try {
      const desktop = getAntigravityClientBuild("desktop-hub");
      const ide = getAntigravityClientBuild("antigravity-ide");

      // Each profile's pair is exactly its own documented install.
      assert.equal(desktop.profile, "desktop-hub");
      assert.equal(desktop.version, DESKTOP.version);
      assert.equal(desktop.cl, DESKTOP.cl);
      assert.equal(ide.profile, "antigravity-ide");
      assert.equal(ide.version, IDE.version);
      assert.equal(ide.cl, IDE.cl);

      // Cross-install mixing is impossible: the ide version never pairs with the desktop cl and vice-versa.
      assert.notEqual(desktop.version, ide.version);
      assert.notEqual(desktop.cl, ide.cl);
      assert.notEqual(desktop.cl, ide.cl);
      assert.ok(desktop.version !== IDE.version && desktop.cl !== IDE.cl, "desktop must not carry ide fields");
      assert.ok(ide.version !== DESKTOP.version && ide.cl !== DESKTOP.cl, "ide must not carry desktop fields");

      // Both still emit the identical hub UA template.
      const desktopUa = getAntigravityUserAgent("desktop-hub");
      const ideUa = getAntigravityUserAgent("antigravity-ide");
      assert.match(desktopUa, UA_FORMAT);
      assert.match(ideUa, UA_FORMAT);
      assert.ok(desktopUa.includes(`hub/${DESKTOP.version}`) && desktopUa.includes(`cl=${DESKTOP.cl}`));
      assert.ok(ideUa.includes(`hub/${IDE.version}`) && ideUa.includes(`cl=${IDE.cl}`));
    } finally {
      clearEnv();
    }
  });

  it("(c) MAPIGATE_ANTIGRAVITY_CLIENT_PROFILE selects the profile and wins over the explicit/stored value", () => {
    clearEnv();
    try {
      process.env.MAPIGATE_ANTIGRAVITY_CLIENT_PROFILE = "antigravity-ide";
      // Zero-arg (stored value unset) resolves the env-selected profile.
      const zeroArg = getAntigravityClientBuild();
      assert.equal(zeroArg.profile, "antigravity-ide");
      assert.equal(zeroArg.version, IDE.version);
      assert.equal(zeroArg.cl, IDE.cl);

      // Env override wins even when an explicit (stored) profile says otherwise.
      const overridden = getAntigravityClientBuild("desktop-hub");
      assert.equal(overridden.profile, "antigravity-ide");
      assert.equal(overridden.version, IDE.version);
      assert.equal(overridden.cl, IDE.cl);
      assert.equal(resolveClientProfile("desktop-hub"), "antigravity-ide");

      // An invalid env value is ignored and the explicit/stored value is honored.
      process.env.MAPIGATE_ANTIGRAVITY_CLIENT_PROFILE = "garbage";
      assert.equal(resolveClientProfile("antigravity-ide"), "antigravity-ide");
      assert.equal(getAntigravityClientBuild("antigravity-ide").version, IDE.version);
    } finally {
      clearEnv();
    }
  });

  it("(d) detection failure falls back to the SAME profile's pair, never the other's", () => {
    clearEnv();
    try {
      // NODE_ENV=test disables auto-detection, so every resolution here is the documented fallback.
      const ide = getAntigravityClientBuild("antigravity-ide");
      assert.equal(ide.source, "fallback");
      assert.equal(ide.version, IDE.version);
      assert.equal(ide.cl, IDE.cl);
      // Must never leak the desktop fallback into the ide profile on detection failure.
      assert.notEqual(ide.version, DESKTOP.version);
      assert.notEqual(ide.cl, DESKTOP.cl);

      const desktop = getAntigravityClientBuild("desktop-hub");
      assert.equal(desktop.source, "fallback");
      assert.equal(desktop.version, DESKTOP.version);
      assert.equal(desktop.cl, DESKTOP.cl);
      assert.notEqual(desktop.version, IDE.version);
      assert.notEqual(desktop.cl, IDE.cl);
    } finally {
      clearEnv();
    }
  });

  it("(c) env _VERSION/_CL still override within the selected profile", () => {
    clearEnv();
    try {
      process.env.MAPIGATE_ANTIGRAVITY_CLIENT_PROFILE = "antigravity-ide";
      process.env.MAPIGATE_ANTIGRAVITY_CLIENT_VERSION = "9.9.9-test";
      process.env.MAPIGATE_ANTIGRAVITY_CLIENT_CL = "1234567890";
      const build = getAntigravityClientBuild();
      assert.equal(build.profile, "antigravity-ide");
      assert.equal(build.source, "config");
      assert.equal(build.version, "9.9.9-test");
      assert.equal(build.cl, "1234567890");
      assert.match(getAntigravityUserAgent(), UA_FORMAT);
    } finally {
      clearEnv();
    }
  });

  it("agy.version.json and Go build-info parsers are pure and fail-open", () => {
    assert.equal(parseAgyVersionJson(JSON.stringify({ version: "1.6.0" })), "1.6.0");
    assert.equal(parseAgyVersionJson('{"version":"  1.14.0  "}'), "1.14.0");
    assert.equal(parseAgyVersionJson("not json"), null);
    assert.equal(parseAgyVersionJson("{}"), null);

    assert.equal(parseGoBuildInfoCl("build\tcl/1042562424\tother"), "1042562424");
    assert.equal(parseGoBuildInfoCl("no changelist here"), null);
    assert.equal(parseGoBuildInfoCl(""), null);
  });
});
