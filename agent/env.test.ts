// Rule 5: the harness's environment is built from a short allow list, so the person's secrets are not inherited.
import { test } from "node:test";
import assert from "node:assert/strict";
import { harnessEnvironment, baseAllowList } from "./env.ts";

const parent = {
  PATH: "/usr/bin", HOME: "/home/me", LANG: "en_US.UTF-8", LC_ALL: "C", TMPDIR: "/tmp", HTTPS_PROXY: "http://proxy:3128",
  AWS_SECRET_ACCESS_KEY: "aws-secret", GITHUB_TOKEN: "gh-secret", ANTHROPIC_API_KEY: "anthropic-secret", SQUID_API_KEY: "squid-secret",
  SSH_AUTH_SOCK: "/tmp/agent.sock", NODE_OPTIONS: "--require /evil.js", GEMINI_API_KEY: "gemini-secret"
};

test("secrets and unknown variables are not passed on", () => {
  const env = harnessEnvironment(parent, []);

  for (const name of ["AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "ANTHROPIC_API_KEY", "SQUID_API_KEY", "SSH_AUTH_SOCK", "NODE_OPTIONS", "GEMINI_API_KEY"])
    assert.equal(name in env, false, `${name} must not reach the harness`);
});

test("what a harness needs to run is passed on: path, home, locale, temp, proxy", () => {
  const env = harnessEnvironment(parent, []);

  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/home/me", LANG: "en_US.UTF-8", LC_ALL: "C", TMPDIR: "/tmp", HTTPS_PROXY: "http://proxy:3128" });
});

test("a harness's own descriptor can name extra variables it needs", () => {
  const env = harnessEnvironment(parent, ["GEMINI_API_KEY"]);

  assert.equal(env.GEMINI_API_KEY, "gemini-secret");
  assert.equal("GITHUB_TOKEN" in env, false);
});

test("names match without regard to case on Windows-style environments", () => {
  const env = harnessEnvironment({ Path: "C:\\x", SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\me", githubtoken: "x" }, []);

  assert.deepEqual(Object.keys(env).sort(), ["Path", "SystemRoot", "USERPROFILE"]);
});

test("the allow list is short and holds no secret-shaped name", () => {
  assert.ok(baseAllowList.length < 60);
  for (const name of baseAllowList) assert.doesNotMatch(name, /TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL/i);
});

test("undefined values are dropped", () => {
  assert.deepEqual(harnessEnvironment({ PATH: undefined, HOME: "/h" }, []), { HOME: "/h" });
});

test("on Linux the Secret Service can be reached: the session bus address is passed on", () => {
  assert.equal(harnessEnvironment({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", XDG_RUNTIME_DIR: "/run/user/1000" }, []).DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/1000/bus");
});
