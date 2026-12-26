import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const script = fileURLToPath(
  new URL("full-dependency-audit.mjs", import.meta.url),
);
const manifest = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
const productionPackage = "audit-runtime-fixture";
const developmentPackage = "audit-dev-fixture";
const transitivePackage = "audit-transitive-fixture";
const optionalPackage = "audit-optional-fixture";
const optionalLeaf = "audit-optional-transitive-fixture";
const quick = "/-/npm/v1/security/audits/quick";
const fallback = "/-/npm/v1/security/audits";

const lockfile = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:
  .:
    dependencies:
      ${productionPackage}:
        specifier: 1.0.0
        version: 1.0.0
    devDependencies:
      ${developmentPackage}:
        specifier: 1.0.0
        version: 1.0.0

packages:
  ${productionPackage}@1.0.0:
    resolution: {integrity: sha512-YQ==}
  ${developmentPackage}@1.0.0:
    resolution: {integrity: sha512-Yg==}

snapshots:
  ${productionPackage}@1.0.0: {}
  ${developmentPackage}@1.0.0: {}
`;

const devSnapshot = `  ${developmentPackage}@1.0.0:
    dependencies:
      ${transitivePackage}: 1.0.0
`;
const transitiveSnapshot = `  ${transitivePackage}@1.0.0: {}
`;
const transitiveLockfile = lockfile
  .replace(
    "\nsnapshots:\n",
    `  ${transitivePackage}@1.0.0:
    resolution: {integrity: sha512-Yw==}

snapshots:
`,
  )
  .replace(
    `  ${developmentPackage}@1.0.0: {}\n`,
    devSnapshot + transitiveSnapshot,
  );
const optionalLeafSnapshot = `  ${optionalLeaf}@1.0.0:
    optional: true
`;
const fullSelectionLockfile = transitiveLockfile
  .replace(
    "\npackages:\n",
    `    optionalDependencies:
      ${optionalPackage}:
        specifier: 1.0.0
        version: 1.0.0

packages:
`,
  )
  .replace(
    "\nsnapshots:\n",
    `  ${optionalPackage}@1.0.0:
    resolution: {integrity: sha512-ZA==}
  ${optionalLeaf}@1.0.0:
    resolution: {integrity: sha512-ZQ==}

snapshots:
`,
  )
  .concat(
    `  ${optionalPackage}@1.0.0:
    dependencies:
      ${optionalLeaf}: 1.0.0
    optional: true
`,
    optionalLeafSnapshot,
  );

const runtimeOnlyLockfile = lockfile
  .replace(
    `    devDependencies:
      ${developmentPackage}:
        specifier: 1.0.0
        version: 1.0.0
`,
    "",
  )
  .replace(
    `  ${developmentPackage}@1.0.0:
    resolution: {integrity: sha512-Yg==}
`,
    "",
  )
  .replace(`  ${developmentPackage}@1.0.0: {}\n`, "");

before(async () => {
  const { stdout } = await run("pnpm", ["--version"]);
  assert.equal(stdout.trim(), "10.33.0", "Use the repository's pinned pnpm");
});

function findDependency(dependencies, name) {
  for (const [alias, dependency] of Object.entries(dependencies ?? {})) {
    if (alias === name) return dependency;
    const nested = findDependency(dependency.dependencies, name);
    if (nested) return nested;
  }
}

function registryReport(tree, ...findings) {
  const advisories = {};
  const vulnerabilities = {
    info: 0,
    low: 0,
    moderate: 0,
    high: 0,
    critical: 0,
  };
  const dependencies = tree.dependencies["."].dependencies;
  for (const [index, finding] of findings.entries()) {
    const dependency = findDependency(dependencies, finding.name);
    if (!dependency) continue;
    vulnerabilities[finding.severity]++;
    const id = 90001 + index;
    advisories[id] = {
      id,
      title: "Synthetic fixture advisory",
      module_name: finding.name,
      severity: finding.severity,
      github_advisory_id: finding.reference ?? "GHSA-2345-6789-cfgh",
      url: "https://example.invalid/audit-fixture",
      vulnerable_versions: "<1.0.1",
      patched_versions: ">=1.0.1",
      cves: [],
      findings: [
        {
          version: dependency.version,
          paths: [`.>${finding.name}`],
          dev: dependency.dev,
          optional: false,
          bundled: false,
        },
      ],
    };
  }
  return JSON.stringify({
    actions: [],
    advisories,
    muted: [],
    metadata: {
      vulnerabilities,
      totalDependencies: Object.keys(dependencies).length,
    },
  });
}

async function fixture(
  t,
  respond = ({ tree }) => [200, registryReport(tree)],
  {
    extraDevelopmentDependencies = {},
    lockfileContent = lockfile,
    alternateLockfile,
    optionalDependencies = {},
    npmrcContent = "",
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "full-audit-fixture-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const summaryFile = join(directory, "summary.md");
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const entry = {
      method: request.method,
      url: request.url,
      tree: JSON.parse(Buffer.concat(chunks)),
    };
    requests.push(entry);
    const [status, body] = respond(entry, requests.length);
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(body);
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const lockfilePath = join(directory, "pnpm-lock.yaml");
  const manifestPath = join(directory, "package.json");
  const fixtureManifest = JSON.stringify({
    name: "audit-fixture",
    version: "0.0.0",
    private: true,
    packageManager: manifest.packageManager,
    scripts: { "audit:prod": manifest.scripts["audit:prod"] },
    dependencies: { [productionPackage]: "1.0.0" },
    devDependencies: {
      [developmentPackage]: "1.0.0",
      ...extraDevelopmentDependencies,
    },
    optionalDependencies,
  });
  await Promise.all([
    writeFile(lockfilePath, lockfileContent),
    writeFile(manifestPath, fixtureManifest),
  ]);

  const npmrc = alternateLockfile
    ? `lockfile-dir=alternate-lockfile\n${npmrcContent}`
    : npmrcContent;
  if (alternateLockfile) {
    const alternate = join(directory, "alternate-lockfile");
    await mkdir(alternate);
    await writeFile(join(alternate, "pnpm-lock.yaml"), alternateLockfile);
  }
  if (npmrc) await writeFile(join(directory, ".npmrc"), npmrc);

  async function command(executable, args) {
    try {
      const { stdout } = await run(executable, args, {
        cwd: directory,
        env: {
          ...process.env,
          GITHUB_STEP_SUMMARY: summaryFile,
          npm_config_registry: `http://127.0.0.1:${server.address().port}/`,
          NO_PROXY: "127.0.0.1",
          no_proxy: "127.0.0.1",
        },
        timeout: 45_000,
      });
      return { status: 0, output: stdout };
    } catch (error) {
      if (typeof error.code !== "number") throw error;
      return { status: error.code, output: `${error.stdout}\n${error.stderr}` };
    }
  }

  return {
    requests,
    async assertWorkspaceUnchanged() {
      assert.equal(await readFile(lockfilePath, "utf8"), lockfileContent);
      assert.equal(await readFile(manifestPath, "utf8"), fixtureManifest);
      assert.deepEqual((await readdir(directory)).sort(), [
        ...(npmrc ? [".npmrc"] : []),
        ...(alternateLockfile ? ["alternate-lockfile"] : []),
        "package.json",
        "pnpm-lock.yaml",
        "summary.md",
      ]);
      if (alternateLockfile) {
        assert.equal(
          await readFile(
            join(directory, "alternate-lockfile", "pnpm-lock.yaml"),
            "utf8",
          ),
          alternateLockfile,
        );
      }
      if (npmrc) {
        assert.equal(await readFile(join(directory, ".npmrc"), "utf8"), npmrc);
      }
    },
    async full() {
      const outcome = await command(process.execPath, [script]);
      return { ...outcome, summary: await readFile(summaryFile, "utf8") };
    },
    production: () => command("pnpm", ["audit:prod"]),
  };
}

test("a complete report with no advisories passes", async (t) => {
  const registry = await fixture(t);
  const result = await registry.full();
  assert.equal(result.status, 0, result.output);
  assert.match(result.summary, /\*\*Clean\.\*\*/);
  assert.equal(registry.requests.length, 1);
  assert.equal(registry.requests[0].method, "POST");
  assert.equal(registry.requests[0].url, quick);
  await registry.assertWorkspaceUnchanged();
});

for (const severity of ["low", "moderate", "high", "critical"]) {
  test(`a ${severity} development-only finding is visible and follows the threshold`, async (t) => {
    const finding = { name: developmentPackage, severity };
    const registry = await fixture(t, ({ tree }) => [
      200,
      registryReport(tree, finding),
    ]);
    const result = await registry.full();
    const blocking = severity === "high" || severity === "critical";
    assert.equal(result.status, Number(blocking), result.output);
    assert.match(
      result.summary,
      blocking ? /Blocking findings/ : /Advisory findings/,
    );
    assert.ok(
      result.summary.includes(
        `| ${developmentPackage} | ${severity} | GHSA-2345-6789-cfgh |`,
      ),
    );
    assert.equal(
      registry.requests.length,
      1,
      "A finding must not trigger a retry",
    );
    assert.equal(
      registry.requests[0].tree.dependencies["."].dependencies[
        developmentPackage
      ].dev,
      true,
    );

    const prod = await registry.production();
    assert.equal(prod.status, 0, prod.output);
    assert.match(prod.output, /No known vulnerabilities found/);
    assert.equal(
      registry.requests[1].tree.dependencies["."].dependencies[
        developmentPackage
      ],
      undefined,
    );
  });
}

test("a moderate production finding still fails the existing production audit", async (t) => {
  const finding = { name: productionPackage, severity: "moderate" };
  const registry = await fixture(t, ({ tree }) => [
    200,
    registryReport(tree, finding),
  ]);
  const result = await registry.full();
  assert.equal(result.status, 0, result.output);
  assert.match(result.summary, /Advisory findings/);
  assert.ok(result.summary.includes(`| ${productionPackage} | moderate |`));

  const prod = await registry.production();
  assert.equal(prod.status, 1, prod.output);
  assert.match(prod.output, /audit-runtime-fixture/);
  assert.equal(
    registry.requests[1].tree.dependencies["."].dependencies[productionPackage]
      .dev,
    false,
  );
});

test("a transient registry failure retries and can pass", async (t) => {
  const registry = await fixture(t, ({ tree }, count) =>
    count <= 2 ? [503, "{}"] : [200, registryReport(tree)],
  );
  const result = await registry.full();
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /HTTP 503, 503.+Retrying/);
  assert.match(result.summary, /\*\*Clean\.\*\*/);
  assert.deepEqual(
    registry.requests.map(({ url }) => url),
    [quick, fallback, quick],
  );
});

test("exhausted retries fail with a scan-unavailable summary", async (t) => {
  const registry = await fixture(t, () => [503, "{}"]);
  const result = await registry.full();
  assert.equal(result.status, 2, result.output);
  assert.match(result.summary, /Scan unavailable/);
  assert.match(result.summary, /HTTP 503, 503/);
  assert.match(result.summary, /Attempts: 3/);
  assert.match(result.summary, /Rerun the workflow/);
  assert.deepEqual(
    registry.requests.map(({ url }) => url),
    [quick, fallback, quick, fallback, quick, fallback],
  );
});

test("retired endpoints fail immediately without exposing their response bodies", async (t) => {
  const registry = await fixture(t, () => [410, '{"message":"fixture-body"}']);
  const result = await registry.full();
  assert.equal(result.status, 2, result.output);
  assert.match(result.summary, /Scan unavailable/);
  assert.match(result.summary, /HTTP 410, 410/);
  assert.match(result.summary, /Attempts: 1/);
  assert.doesNotMatch(result.output, /fixture-body/);
  assert.deepEqual(
    registry.requests.map(({ url }) => url),
    [quick, fallback],
  );
});

test("a malformed registry response fails without a clean result", async (t) => {
  const registry = await fixture(t, () => [200, "not-json"]);
  const result = await registry.full();
  assert.equal(result.status, 2, result.output);
  assert.match(result.summary, /Scan unavailable/);
  assert.match(result.summary, /did not return a valid audit report/);
  assert.equal(registry.requests.length, 1);
});

test("a report with summary counts that disagree with its advisories fails", async (t) => {
  const registry = await fixture(t, ({ tree }) => {
    const report = JSON.parse(registryReport(tree));
    report.metadata.vulnerabilities.high = 1;
    return [200, JSON.stringify(report)];
  });
  const result = await registry.full();
  assert.equal(result.status, 2, result.output);
  assert.match(result.summary, /Scan unavailable/);
  assert.doesNotMatch(result.summary, /\*\*Clean\.\*\*/);
  assert.equal(registry.requests.length, 1);
});

test("a report missing one of two moderate advisories is unavailable", async (t) => {
  const registry = await fixture(t, ({ tree }) => {
    const report = JSON.parse(
      registryReport(tree, { name: developmentPackage, severity: "moderate" }),
    );
    report.metadata.vulnerabilities.moderate = 2;
    return [200, JSON.stringify(report)];
  });
  const result = await registry.full();
  assert.equal(result.status, 2, result.output);
  assert.match(result.summary, /Scan unavailable/);
  assert.equal(registry.requests.length, 1);
});

test("a top-level registry error prevents an otherwise clean result", async (t) => {
  const registry = await fixture(t, ({ tree }) => {
    const report = JSON.parse(registryReport(tree));
    report.error = { message: "fixture-error-body" };
    return [200, JSON.stringify(report)];
  });
  const result = await registry.full();
  assert.equal(result.status, 2, result.output);
  assert.match(result.summary, /Scan unavailable/);
  assert.doesNotMatch(result.output, /fixture-error-body/);
  assert.equal(registry.requests.length, 1);
});

test("a valid report with two advisories for one development package passes", async (t) => {
  const registry = await fixture(t, ({ tree }) => [
    200,
    registryReport(
      tree,
      { name: developmentPackage, severity: "moderate" },
      {
        name: developmentPackage,
        severity: "moderate",
        reference: "GHSA-2345-6789-jmpq",
      },
    ),
  ]);
  const result = await registry.full();
  assert.equal(result.status, 0, result.output);
  assert.match(result.summary, /Advisory findings/);
  assert.ok(
    result.summary.includes(
      `| ${developmentPackage} | moderate | GHSA-2345-6789-cfgh |`,
    ),
  );
  assert.ok(
    result.summary.includes(
      `| ${developmentPackage} | moderate | GHSA-2345-6789-jmpq |`,
    ),
  );
  assert.equal(registry.requests.length, 1);
});

test("an empty registry graph cannot report the workspace clean", async (t) => {
  const registry = await fixture(t, ({ tree }) => {
    const report = JSON.parse(registryReport(tree));
    report.metadata.totalDependencies = 0;
    return [200, JSON.stringify(report)];
  });
  const result = await registry.full();
  assert.equal(result.status, 2, result.output);
  assert.match(result.summary, /Scan unavailable/);
  assert.equal(registry.requests.length, 1);
});

test("manifest-only development dependency drift prevents any registry request", async (t) => {
  const registry = await fixture(t, undefined, {
    extraDevelopmentDependencies: { "unlocked-dev-fixture": "1.0.0" },
  });
  const result = await registry.full();
  assert.equal(result.status, 2, result.output);
  assert.match(result.summary, /Scan unavailable/);
  assert.match(result.summary, /pnpm install --lockfile-only/);
  assert.equal(registry.requests.length, 0);
  await registry.assertWorkspaceUnchanged();
});

function transitiveReport({ tree }) {
  return [
    200,
    registryReport(tree, { name: transitivePackage, severity: "high" }),
  ];
}

test("a complete graph reports a high transitive development finding", async (t) => {
  const registry = await fixture(t, transitiveReport, {
    lockfileContent: transitiveLockfile,
  });
  const result = await registry.full();
  assert.equal(result.status, 1, result.output);
  assert.match(result.summary, /Blocking findings/);
  assert.ok(result.summary.includes(`| ${transitivePackage} | high |`));
  assert.equal(registry.requests.length, 1);
  const dev =
    registry.requests[0].tree.dependencies["."].dependencies[
      developmentPackage
    ];
  assert.equal(dev.dev, true);
  assert.equal(dev.dependencies[transitivePackage].version, "1.0.0");
  await registry.assertWorkspaceUnchanged();
});

for (const [name, snapshot] of [
  ["direct development", devSnapshot],
  ["transitive", transitiveSnapshot],
]) {
  test(`a missing ${name} snapshot prevents a registry request`, async (t) => {
    const registry = await fixture(t, transitiveReport, {
      lockfileContent: transitiveLockfile.replace(snapshot, ""),
    });
    const result = await registry.full();
    assert.equal(result.status, 2, result.output);
    assert.match(result.summary, /Scan unavailable/);
    assert.match(result.summary, /snapshot/);
    assert.equal(registry.requests.length, 0);
    await registry.assertWorkspaceUnchanged();
  });
}

test("an alternate lockfile cannot hide a high finding in the root lockfile", async (t) => {
  const registry = await fixture(t, transitiveReport, {
    lockfileContent: transitiveLockfile,
    alternateLockfile: runtimeOnlyLockfile,
  });
  const result = await registry.full();
  assert.equal(result.status, 1, result.output);
  assert.match(result.summary, /Blocking findings/);
  assert.ok(result.summary.includes(`| ${transitivePackage} | high |`));
  assert.equal(registry.requests.length, 1);
  await registry.assertWorkspaceUnchanged();
});

test("an informational count without an advisory is unavailable", async (t) => {
  const registry = await fixture(t, ({ tree }) => {
    const report = JSON.parse(registryReport(tree));
    report.metadata.vulnerabilities.info = 1;
    return [200, JSON.stringify(report)];
  });
  const result = await registry.full();
  assert.equal(result.status, 2, result.output);
  assert.match(result.summary, /Scan unavailable/);
  assert.equal(registry.requests.length, 1);
});

for (const [settings, finding] of [
  ["production=true", transitivePackage],
  ["dev=true", productionPackage],
  ["only=prod", transitivePackage],
  ["only=dev", productionPackage],
  ["optional=false", optionalLeaf],
  ["only=dev\nproduction=true\noptional=false", optionalLeaf],
]) {
  test(`the full audit includes every dependency type with ${settings.replaceAll("\n", ", ")}`, async (t) => {
    const registry = await fixture(
      t,
      ({ tree }) => [
        200,
        registryReport(tree, { name: finding, severity: "high" }),
      ],
      {
        lockfileContent: fullSelectionLockfile,
        optionalDependencies: { [optionalPackage]: "1.0.0" },
        npmrcContent: `${settings}\n`,
      },
    );
    const result = await registry.full();
    assert.equal(result.status, 1, result.output);
    assert.match(result.summary, /Blocking findings/);
    assert.ok(result.summary.includes(`| ${finding} | high |`));
    assert.equal(registry.requests.length, 1);
    const dependencies =
      registry.requests[0].tree.dependencies["."].dependencies;
    assert.equal(dependencies[productionPackage].version, "1.0.0");
    assert.equal(
      dependencies[developmentPackage].dependencies[transitivePackage].version,
      "1.0.0",
    );
    assert.equal(
      dependencies[optionalPackage].dependencies[optionalLeaf].version,
      "1.0.0",
    );
    await registry.assertWorkspaceUnchanged();
  });
}

test("preflight finds a missing optional snapshot even with optional=false", async (t) => {
  const registry = await fixture(t, undefined, {
    lockfileContent: fullSelectionLockfile.replace(optionalLeafSnapshot, ""),
    optionalDependencies: { [optionalPackage]: "1.0.0" },
    npmrcContent: "optional=false\n",
  });
  const result = await registry.full();
  assert.equal(result.status, 2, result.output);
  assert.match(result.summary, /missing snapshot/);
  assert.equal(registry.requests.length, 0);
  await registry.assertWorkspaceUnchanged();
});

test("the full audit workflow covers PRs retargeted to main", async () => {
  const workflow = await readFile(
    new URL("../.github/workflows/full-dependency-audit.yml", import.meta.url),
    "utf8",
  );
  assert.match(workflow, /^name: Full dependency audit$/m);
  const trigger = workflow.match(/^on:\n((?: +[^\n]+\n)+)/m)?.[1];
  assert.ok(trigger, "Expected a workflow trigger block");
  assert.match(trigger, /^  pull_request:\n/m);
  assert.match(trigger, /^    branches:\n      - main$/m);
  const activities = trigger.match(/^    types: \[([^\]]+)\]$/m)?.[1];
  assert.deepEqual(activities?.split(", "), [
    "opened",
    "synchronize",
    "reopened",
    "edited",
  ]);
});
