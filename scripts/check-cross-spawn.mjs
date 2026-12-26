import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const requireFromEslint = createRequire(require.resolve("eslint/package.json"));
const crossSpawn = requireFromEslint("cross-spawn");
const { version } = requireFromEslint("cross-spawn/package.json");

const fixture = fileURLToPath(
  new URL("./fixtures/cross-spawn-argv.mjs", import.meta.url),
);
const args = [
  "ordinary",
  "",
  String.raw`C:\Program Files\Paste to Markdown\fixture.txt`,
  'say "hello world"',
];
const options = { encoding: "utf8", timeout: 10000 };

let result;
if (process.platform === "win32") {
  // A batch shim exercises cross-spawn's cmd.exe argument escaping on Windows.
  const directory = mkdtempSync(join(tmpdir(), "cross-spawn-smoke-"));
  try {
    const shim = join(directory, "print-argv.cmd");
    writeFileSync(
      shim,
      '@echo off\r\n"%SMOKE_NODE%" "%SMOKE_FIXTURE%" %*\r\nexit /b %errorlevel%\r\n',
    );
    result = crossSpawn.sync(shim, args, {
      ...options,
      env: {
        ...process.env,
        SMOKE_NODE: process.execPath,
        SMOKE_FIXTURE: fixture,
      },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
} else {
  result = crossSpawn.sync(process.execPath, [fixture, ...args], options);
}

assert.ifError(result.error);
assert.equal(
  result.status,
  0,
  `Fixture failed (signal: ${result.signal}): ${result.stderr}`,
);

const expected = process.argv.includes("--expect-mismatch")
  ? ["deliberately different", ...args.slice(1)]
  : args;
assert.deepEqual(
  JSON.parse(result.stdout),
  expected,
  "Fixture arguments did not match",
);
console.log(
  `cross-spawn ${version} preserved fixture arguments on ${process.platform}.`,
);
