import { execFile } from "node:child_process";
import {
  appendFile,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const severities = ["low", "moderate", "high", "critical"];
const transientStatuses = new Set(["408", "429", "500", "502", "503", "504"]);
const maxAttempts = 3;
const attemptTimeout = 12_000;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readAdvisories(stdout, status) {
  const report = JSON.parse(stdout);
  const metadata = report?.metadata;
  const counts = metadata?.vulnerabilities;
  if (
    !isRecord(report?.advisories) ||
    Object.hasOwn(report, "error") ||
    !isRecord(counts) ||
    counts.info !== 0 ||
    !Number.isSafeInteger(metadata.totalDependencies) ||
    metadata.totalDependencies <= 0 ||
    !severities.every(
      (level) => Number.isSafeInteger(counts[level]) && counts[level] >= 0,
    )
  ) {
    throw new Error("Unexpected audit report format.");
  }

  const advisoryCounts = Object.fromEntries(
    severities.map((level) => [level, 0]),
  );
  const advisories = Object.entries(report.advisories).map(([id, advisory]) => {
    if (
      !severities.includes(advisory?.severity) ||
      typeof advisory.module_name !== "string" ||
      !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(advisory.module_name)
    ) {
      throw new Error("Unexpected advisory format.");
    }

    advisoryCounts[advisory.severity]++;
    const ghsa = advisory.github_advisory_id;
    const npmReference = /^\d+$/.test(id) ? `npm ${id}` : "Unavailable";
    const reference =
      typeof ghsa === "string" && /^GHSA(?:-[a-z0-9]{4}){3}$/i.test(ghsa)
        ? ghsa
        : npmReference;
    return {
      name: advisory.module_name,
      severity: advisory.severity,
      reference,
    };
  });

  if (
    status !== Number(advisories.length > 0) ||
    severities.some((level) => counts[level] !== advisoryCounts[level])
  ) {
    throw new Error("Audit report and command status disagree.");
  }
  return advisories;
}

function scanFailure(error, diagnostic) {
  if (error?.killed && error.signal === "SIGKILL") {
    return {
      reason: `The audit timed out after ${attemptTimeout / 1000} seconds.`,
      retry: true,
    };
  }
  if (/\bERR_PNPM_AUDIT_BAD_RESPONSE\b/.test(diagnostic)) {
    const statuses = [
      ...diagnostic.matchAll(
        /(?:The audit|Fallback) endpoint \(at [^)\r\n]+\) responded with (\d{3}):/g,
      ),
    ].map(([, status]) => status);
    const reason = statuses.length
      ? `The registry rejected the audit request (HTTP ${statuses.join(", ")}).`
      : "The registry returned an invalid audit response.";
    return {
      reason,
      retry: statuses.some((status) => transientStatuses.has(status)),
    };
  }
  if (/\bERR_PNPM_AUDIT_ENDPOINT_NOT_EXISTS\b/.test(diagnostic)) {
    return { reason: "The registry has no supported audit endpoint." };
  }
  const networkError = diagnostic.match(
    /\b(?:EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ESOCKETTIMEDOUT)\b/,
  );
  if (networkError) {
    return {
      reason: `Registry connection failed (${networkError[0]}).`,
      retry: true,
    };
  }
  if (error?.code === "ENOENT") {
    return { reason: "The pnpm executable could not be found." };
  }
  if (/\bERR_PNPM_AUDIT_NO_LOCKFILE\b/.test(diagnostic)) {
    return { reason: "pnpm could not find the workspace lockfile." };
  }
  return {
    reason: "pnpm did not return a valid audit report and exit status.",
  };
}

function lockedPnpm(directory, args, env = process.env) {
  return run(
    "pnpm",
    [
      `--config.lockfile-dir=${directory}`,
      "--config.ignore-pnpmfile=true",
      // pnpm defaults to both production and development when neither is selected.
      "--config.only=",
      "--config.production=false",
      "--config.dev=false",
      "--config.optional=true",
      ...args,
    ],
    {
      cwd: directory,
      encoding: "utf8",
      env,
      killSignal: "SIGKILL",
      maxBuffer: 4 * 1024 * 1024,
      timeout: attemptTimeout,
    },
  );
}

function hasUnresolvedDependencies(projects) {
  const workspacePaths = new Set(projects.map(({ path }) => path));
  const remaining = [...projects];
  while (remaining.length) {
    const node = remaining.pop();
    for (const field of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
    ]) {
      for (const dependency of Object.values(node[field] ?? {})) {
        // Pinned pnpm omits "resolved" when a snapshot is missing. Local
        // workspace links also omit it, and their importers are checked separately.
        const workspaceLink =
          dependency.version?.startsWith("link:") &&
          workspacePaths.has(dependency.path);
        if (!dependency.resolved && !workspaceLink) return true;
        remaining.push(dependency);
      }
    }
  }
  return false;
}

async function copyWorkspaceFiles(workspace, copy, projects) {
  const manifests = projects.map(({ path }) => {
    const subdirectory = relative(workspace, path);
    if (
      subdirectory === ".." ||
      subdirectory.startsWith(`..${sep}`) ||
      isAbsolute(subdirectory)
    ) {
      throw new Error("Workspace project is outside the checkout.");
    }
    return join(subdirectory, "package.json");
  });
  for (const name of [
    "pnpm-lock.yaml",
    ".npmrc",
    "pnpm-workspace.yaml",
    ...manifests,
  ]) {
    const destination = join(copy, name);
    await mkdir(dirname(destination), { recursive: true });
    try {
      await copyFile(join(workspace, name), destination);
    } catch (error) {
      const optional = name === ".npmrc" || name === "pnpm-workspace.yaml";
      if (!optional || error.code !== "ENOENT") throw error;
    }
  }
}

async function validateLockfile(workspace) {
  let copy;
  try {
    if (!(await lstat(join(workspace, "pnpm-lock.yaml"))).isFile()) {
      return { reason: "A regular pnpm-lock.yaml file is required." };
    }
    const { stdout } = await lockedPnpm(workspace, [
      "list",
      "--recursive",
      "--lockfile-only",
      "--depth",
      "Infinity",
      "--json",
    ]);
    const projects = JSON.parse(stdout);
    if (
      !Array.isArray(projects) ||
      !projects.some(({ path }) => path === workspace)
    ) {
      return {
        reason: "Could not read the dependency graph for the workspace root.",
      };
    }
    if (hasUnresolvedDependencies(projects)) {
      return {
        reason:
          "The workspace lockfile has a missing snapshot or unsupported dependency resolution. Regenerate the root pnpm-lock.yaml with the pinned pnpm.",
      };
    }
    // pnpm can rewrite the lockfile even in frozen, lockfile-only mode.
    copy = await mkdtemp(join(tmpdir(), "full-audit-lockfile-"));
    copy = await realpath(copy);
    await copyWorkspaceFiles(workspace, copy, projects);
    await lockedPnpm(copy, [
      "install",
      "--frozen-lockfile",
      "--lockfile-only",
      "--ignore-scripts",
      "--offline",
      `--config.store-dir=${join(copy, ".pnpm-store")}`,
    ]);
  } catch (error) {
    const diagnostic = `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
    const mismatch = diagnostic.match(
      /\bERR_PNPM_(?:OUTDATED_LOCKFILE|NO_LOCKFILE|LOCKFILE_CONFIG_MISMATCH|FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE)\b/,
    );
    return {
      reason: mismatch
        ? `Lockfile validation failed (${mismatch[0]}). Run \`pnpm install --lockfile-only\` with the pinned pnpm and include the updated lockfile.`
        : "Could not validate the workspace lockfile. Check the pinned pnpm version and run the frozen, offline lockfile-only check locally.",
    };
  } finally {
    if (copy) await rm(copy, { recursive: true, force: true });
  }
}

async function audit(workspace) {
  let stdout;
  let stderr;
  let error;
  try {
    ({ stdout, stderr } = await lockedPnpm(
      workspace,
      ["audit", "--json", "--audit-level", "low"],
      { ...process.env, npm_config_fetch_retries: "0" },
    ));
  } catch (failure) {
    error = failure;
    ({ stdout, stderr } = failure);
  }

  try {
    return { advisories: readAdvisories(stdout, error ? error.code : 0) };
  } catch {
    // Registry diagnostics may be on either stream. Publish only the reason
    // derived here, since a response body can contain arbitrary text.
    return scanFailure(error, `${stdout ?? ""}\n${stderr ?? ""}`);
  }
}

function formatReport({ advisories, reason }, attempts) {
  const lines = ["## Full dependency audit", ""];
  if (!advisories) {
    lines.push(
      "**Scan unavailable.**",
      "",
      attempts === 0
        ? `${reason} The audit stopped before contacting the registry.`
        : `${reason} Attempts: ${attempts}.`,
      "Rerun the workflow after the problem is resolved.",
    );
    return { lines, status: 2 };
  }

  if (advisories.length === 0) {
    lines.push("**Clean.** No advisories reported.");
    return { lines, status: 0 };
  }

  const blocking = advisories.some(
    ({ severity }) => severity === "high" || severity === "critical",
  );
  lines.push(
    blocking
      ? "**Blocking findings.** High or critical advisories reported."
      : "**Advisory findings.** Low or moderate advisories reported.",
    "",
    "| Package | Severity | Advisory |",
    "| --- | --- | --- |",
    ...advisories.map(
      ({ name, severity, reference }) =>
        `| ${name} | ${severity} | ${reference} |`,
    ),
    "",
    "Use `pnpm -r why <package>` to trace the dependency and check its production scope.",
  );
  return { lines, status: Number(blocking) };
}

const workspace = await realpath(process.cwd());
let attempts = 0;
let result = await validateLockfile(workspace);
while ((!result || result.retry) && attempts < maxAttempts) {
  if (result?.retry) {
    console.log(`${result.reason} Retrying the full audit.`);
    await delay(1000);
  }
  attempts++;
  result = await audit(workspace);
}

const { lines, status } = formatReport(result, attempts);
const summary = `${lines.join("\n")}\n`;
console.log(summary.trimEnd());
if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
}
process.exitCode = status;
