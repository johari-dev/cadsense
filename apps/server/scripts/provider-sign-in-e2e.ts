// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * node apps/server/scripts/provider-sign-in-e2e.ts --out .cadsense/e2e/sign-in
 * Uses the installed CLIs with isolated homes. Only remote login is simulated so we can
 * finish the code exchange without accounts. No sign-in page leaves the test browser.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { isolatedCliEnv, parseE2eArgs, runE2e, waitFor } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const env = isolatedCliEnv(out);
const bin = NodePath.join(out, "bin");
NodeFS.mkdirSync(bin);
const stub = (name: string, script: string) =>
  NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });

for (const name of ["xdg-open", "wslview", "sensible-browser", "x-www-browser", "open"])
  stub(name, "exit 0");
stub(
  "claude",
  `
if [ "$1 $2" = "auth login" ] && [ "$BROWSER" = "true" ]; then
  echo 'https://claude.ai.example.org/not-a-login'
  echo 'https://claude.ai/oauth/authorize?state=test-only'
  IFS= read -r code || exit 1
  [ "$code" = "fixture-code" ] || { echo "rejected $code" >&2; exit 1; }
  echo '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-test","refreshToken":"sk-ant-ort01-test","expiresAt":4102444800000,"scopes":["user:inference","user:profile"],"subscriptionType":"pro"}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
  exit 0
fi
PATH="$ORIGINAL_PATH" exec claude "$@"`,
);
stub(
  "codex",
  `
if [ "$1 $2" = "login --device-auth" ]; then
  if [ -f "$CODEX_HOME/reject-login" ]; then exit 1; fi
  printf '   \\033[34mhttps://auth.openai.com/codex/device\\033[0m\\n'
  printf '   \\033[34mABCD-EFGH\\033[0m\\n'
  sleep 90
  exit 1
fi
PATH="$ORIGINAL_PATH" exec codex "$@"`,
);
const userdata = NodePath.join(out, "home", "userdata");
NodeFS.mkdirSync(userdata, { recursive: true });
NodeFS.writeFileSync(
  NodePath.join(userdata, "settings.json"),
  JSON.stringify({
    providers: {
      codex: { binaryPath: NodePath.join(bin, "codex") },
      claudeAgent: { binaryPath: NodePath.join(bin, "claude") },
    },
  }),
);
Object.assign(env, {
  ORIGINAL_PATH: env.PATH,
  PATH: `${bin}:${env.PATH}`,
  BROWSER: NodePath.join(bin, "xdg-open"),
  HTTP_PROXY: "http://127.0.0.1:9",
  HTTPS_PROXY: "http://127.0.0.1:9",
  ALL_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "localhost,127.0.0.1,::1",
});

await runE2e(out, async (run) => {
  const { url } = await run.startDevApp({ home: NodePath.join(out, "home"), env });
  const browser = await run.launchChromium();
  const context = await browser.newContext({ viewport: { width: 1220, height: 820 } });
  const page = await context.newPage();
  const step = run.screenshotSteps(page);
  const opened: string[] = [];
  await page.context().route("https://**/*", async (route) => {
    opened.push(route.request().url());
    await route.fulfill({ body: "Test browser" });
  });
  const settings = page.locator("#providers");
  const settingsButton = (name: string) => settings.getByRole("button", { name, exact: true });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const signIn = (name: string) =>
    page
      .locator("[data-settings-row]")
      .filter({
        has: page.getByRole("switch", { name: `Enable ${name}` }),
      })
      .getByRole("button", { name: "Sign in", exact: true });
  const field = page.getByLabel("Code from Claude");
  const remote = url.replace("localhost", "remote.localhost");
  await step("local-claude", async () => {
    await page.goto(`${url}?settings=providers`, { waitUntil: "networkidle" });
    await signIn("Claude").click();
    await settingsButton("Open sign-in page").waitFor();
    run.check(
      "local Claude has no code controls",
      (await field.count()) === 0 && (await settingsButton("Verify").count()) === 0,
    );
    await settingsButton("Open sign-in page").click();
    await waitFor(
      "both Claude browser launches",
      () =>
        opened.filter((u) => /^https:\/\/claude\.(ai|com)\//.test(u)).length >= 2
          ? true
          : undefined,
      5000,
    );
    const links = opened.filter((u) => /^https:\/\/claude\.(ai|com)\//.test(u));
    run.check(
      "reopening keeps the original callback link",
      links.length === 2 &&
        links[0] === links[1] &&
        new URL(links[0]!).searchParams.has("redirect_uri"),
    );
  });
  await step("local-codex", async () => {
    await settingsButton("Cancel").click();
    await signIn("Claude").waitFor();
    await signIn("Codex").click();
    await settingsButton("Open sign-in page").click();
    await waitFor(
      "Codex browser login",
      () => opened.find((u) => u.startsWith("https://auth.openai.com/")),
      5000,
    );
    run.check(
      "local Codex reopens the CLI login without a code",
      opened.some((u) => u.startsWith("https://auth.openai.com/")) &&
        !(await settingsButton("Copy code").count()),
    );
    await settingsButton("Cancel").click();
    await signIn("Codex").waitFor();
  });
  await step("device-code", async () => {
    await page.goto(`${remote}?settings=providers`, { waitUntil: "networkidle" });
    await signIn("Codex").click();
    await settings.getByText("ABCD-EFGH").waitFor();
    run.check(
      "remote Codex shows a copyable device code and no paste field",
      (await settingsButton("Copy code").isVisible()) && !(await field.count()),
    );
    await context.grantPermissions(["clipboard-write"], { origin: remote });
    await page.bringToFront();
    await settingsButton("Copy code").click();
    await settingsButton("Copied").waitFor({ timeout: 4000 });
    await settingsButton("Open ChatGPT").click();
    await waitFor(
      "Codex device login",
      () => opened.find((u) => u.endsWith("/codex/device")),
      5000,
    );
    run.check(
      "device link opens on the client",
      opened.includes("https://auth.openai.com/codex/device"),
    );
  });
  await step("failed-device-login", async () => {
    await settingsButton("Cancel").click();
    await signIn("Codex").waitFor();
    await page.goto(remote, { waitUntil: "networkidle" });
    NodeFS.writeFileSync(NodePath.join(out, "codex-home", "reject-login"), "");
    await button("Sign in to ChatGPT").click();
    await button("Try again").waitFor();
    run.check(
      "the CLI failure appears once",
      !(await page.getByText("Cadsense could not set up ChatGPT. Try again.").count()),
    );
  });
  await step("restart-in-another-tab", async () => {
    await button("Choose a different AI").click();
    await button("Use Claude").click();
    await field.waitFor();
    await field.fill("first-draft");
    const other = await context.newPage();
    await other.goto(remote, { waitUntil: "networkidle" });
    const replacement = other.getByLabel("Code from Claude");
    const restart = other.getByRole("button", { name: "Restart sign-in" });
    await restart.waitFor();
    run.check("a separate tab cannot see the code prompt", !(await replacement.count()));
    await restart.click();
    await replacement.waitFor();
    await button("Restart sign-in").waitFor();
    run.check(
      "restarting moves the prompt without showing a failure in the first tab",
      !(await field.count()) &&
        !(await page.getByText("Cadsense could not set up Claude. Try again.").count()) &&
        (await replacement.inputValue()) === "",
    );
    await other.close();
  });
  await step("paste-code", async () => {
    await button("Restart sign-in").click();
    await field.waitFor();
    run.check("restart clears the old code", (await field.inputValue()) === "");
    await page.reload({ waitUntil: "networkidle" });
    await field.waitFor();
    await button("Open Claude").click();
    await waitFor("Claude code link", () => opened.find((u) => u.includes("test-only")), 5000);
    run.check(
      "reload retains the valid Claude link",
      opened.includes("https://claude.ai/oauth/authorize?state=test-only"),
    );
  });
  await step("rejected-code", async () => {
    await field.fill("bad-code");
    await button("Verify").click();
    await button("Try again").waitFor();
    const text = await page.locator("main").first().innerText();
    run.check(
      "the latest failure stays on Claude without exposing the URL or pasted code",
      text.includes("Claude Code installed") &&
        !text.includes("test-only") &&
        !text.includes("bad-code"),
    );
  });
  await step("verified", async () => {
    await button("Try again").click();
    await field.waitFor();
    run.check("retry has a fresh input", (await field.inputValue()) === "");
    await field.fill("fixture-code");
    await button("Verify").click();
    await page.getByText("File on this computer", { exact: true }).waitFor();
    await field.waitFor({ state: "detached" });
    run.check("Claude received the code and onboarding advanced", !(await field.count()));
  });
});
