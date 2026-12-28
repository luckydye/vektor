import { createRequire } from "node:module";
import { join } from "node:path";
import { familySync, MUSL } from "detect-libc";
import { generateClientAssetsModule } from "./scripts/client-assets.ts";
import { generateClientManifestModule } from "./scripts/client-manifest.ts";
import { generateOpenApiModule } from "./scripts/generate-openapi.ts";

const appDir = join(import.meta.dir);

function getLibsqlNativeTarget(): string {
  if (process.platform === "darwin") {
    if (process.arch === "arm64" || process.arch === "x64") {
      return `darwin-${process.arch}`;
    }
  }

  if (process.platform === "linux") {
    const isMusl = familySync() === MUSL;
    if (process.arch === "x64" || process.arch === "arm64") {
      return `linux-${process.arch}-${isMusl ? "musl" : "gnu"}`;
    }
    if (process.arch === "arm") {
      return `linux-arm-${isMusl ? "musleabihf" : "gnueabihf"}`;
    }
  }

  if (process.platform === "win32" && process.arch === "x64") {
    return "win32-x64-msvc";
  }

  throw new Error(
    `Unsupported libSQL native target: ${process.platform}-${process.arch}`,
  );
}

function getLibsqlNativeAddonPath(): string {
  const nativePackage = `@libsql/${getLibsqlNativeTarget()}`;
  const clientRequire = createRequire(import.meta.resolve("@libsql/client"));
  const libsqlRequire = createRequire(clientRequire.resolve("libsql"));
  const nativeAddonPath = libsqlRequire.resolve(nativePackage);
  console.log(`[libsql] embedding ${nativePackage}`);
  return nativeAddonPath;
}

await generateClientAssetsModule();
await generateClientManifestModule();
await generateOpenApiModule();

import { existsSync } from "node:fs";

const addonFilename = `image-${process.platform}-${process.arch}.node`;
const addonPath = `${import.meta.dir}/src/files/native/${addonFilename}`;
if (!existsSync(addonPath)) {
  throw new Error(
    `[native-image] addon not found at ${addonPath}\n` +
      `Build it first:  cd native/image && bun run build`,
  );
}

const shimPath = `${import.meta.dir}/src/files/native/addon.ts`;
if (!existsSync(shimPath)) {
  throw new Error(
    `[native-image] shim not found at ${shimPath}\n` +
      `Build it first:  cd native/image && bun run build`,
  );
}
console.log(`[native-image] embedding ${addonFilename}`);

const execAddonFilename = `exec-${process.platform}-${process.arch}.node`;
const execAddonPath = `${import.meta.dir}/src/exec/native/${execAddonFilename}`;
if (!existsSync(execAddonPath)) {
  throw new Error(
    `[native-exec] addon not found at ${execAddonPath}\n` +
      `Build it first:  cd native/exec && bun run build`,
  );
}
const execShimPath = `${import.meta.dir}/src/exec/native/addon.ts`;
if (!existsSync(execShimPath)) {
  throw new Error(
    `[native-exec] shim not found at ${execShimPath}\n` +
      `Build it first:  cd native/exec && bun run build`,
  );
}
console.log(`[native-exec] embedding ${execAddonFilename}`);

const coreAddonFilename = `core-${process.platform}-${process.arch}.node`;
const coreAddonPath = `${import.meta.dir}/src/core/native/${coreAddonFilename}`;
if (!existsSync(coreAddonPath)) {
  throw new Error(
    `[native-core] addon not found at ${coreAddonPath}\n` +
      `Build it first:  cd native/core && bun run build`,
  );
}
const coreShimPath = `${import.meta.dir}/src/core/native/addon.ts`;
if (!existsSync(coreShimPath)) {
  throw new Error(
    `[native-core] shim not found at ${coreShimPath}\n` +
      `Build it first:  cd native/core && bun run build`,
  );
}
console.log(`[native-core] embedding ${coreAddonFilename}`);

const pdfAddonFilename = `pdf-${process.platform}-${process.arch}.node`;
const pdfAddonPath = `${import.meta.dir}/src/files/native/${pdfAddonFilename}`;
if (!existsSync(pdfAddonPath)) {
  throw new Error(
    `[native-pdf] addon not found at ${pdfAddonPath}\n` +
      `Build it first:  cd native/pdf && bun run build`,
  );
}
const pdfShimPath = `${import.meta.dir}/src/files/native/pdf.ts`;
if (!existsSync(pdfShimPath)) {
  throw new Error(
    `[native-pdf] shim not found at ${pdfShimPath}\n` +
      `Build it first:  cd native/pdf && bun run build`,
  );
}
console.log(`[native-pdf] embedding ${pdfAddonFilename}`);

const libsqlNativeAddonPath = getLibsqlNativeAddonPath();

const gitCommit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: appDir });
if (gitCommit.exitCode !== 0) {
  throw new Error(`git rev-parse HEAD failed: ${gitCommit.stderr.toString().trim()}`);
}
const commit = gitCommit.stdout.toString().trim();

const result = await Bun.build({
  entrypoints: [
    "./vektor.ts",
    "./src/services/bun/agentWorker.ts",
    "./src/services/bun/databaseWorker.ts",
  ],
  compile: true,
  // @ts-expect-error — `outfile` is valid alongside `compile` at runtime (see
  outfile: "./vektor",
  define: {
    "import.meta.env.DEV": "false",
    "import.meta.env.VEKTOR_COMMIT": JSON.stringify(commit),
  },
  plugins: [
    {
      name: "embed-libsql-native-addon",
      setup(build) {
        build.onLoad(
          { filter: /[/\\]node_modules[/\\]libsql[/\\]index\.js$/ },
          async (args) => {
            const source = await Bun.file(args.path).text();
            const dynamicRequire = "return require(`@libsql/${target}`);";
            if (!source.includes(dynamicRequire)) {
              throw new Error(`Unable to patch libSQL native loader: ${args.path}`);
            }
            return {
              contents: source.replace(
                dynamicRequire,
                `return require(${JSON.stringify(libsqlNativeAddonPath)});`,
              ),
              loader: "js",
            };
          },
        );
      },
    },
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

const executablePath = result.outputs[0]?.path;
if (!executablePath) {
  throw new Error("Compiled executable path is unavailable");
}

console.log(`[compile] ${executablePath}`);

if (process.platform === "darwin") {
  const codesign = Bun.spawnSync(["codesign", "--sign", "-", "--force", executablePath], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (codesign.exitCode !== 0) {
    throw new Error(`Failed to codesign compiled executable (exit ${codesign.exitCode})`);
  }
}

const nativeSelfTest = Bun.spawnSync([executablePath, "__native-self-test"], {
  cwd: appDir,
  stdio: ["ignore", "inherit", "inherit"],
});
if (nativeSelfTest.exitCode !== 0) {
  throw new Error(
    `Compiled executable failed native addon self-test (exit ${nativeSelfTest.exitCode})`,
  );
}
