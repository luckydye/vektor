#!/usr/bin/env bun

import {
  commandCategoryCreate,
  commandCategoryEdit,
  commandCategoryLs,
  commandCategoryRm,
} from "./src/cli/category.ts";
import {
  commandCat,
  commandCreate as commandDocCreate,
  commandLs,
  commandSearch,
  commandSet,
  commandWrite,
} from "./src/cli/document.ts";
import {
  commandCreate,
  commandDraft,
  commandInit,
  commandInstall,
  commandPackage,
  commandPull,
  commandUpload,
} from "./src/cli/extension.ts";
import { commandLogin, commandLogout } from "./src/cli/login.ts";
import { commandMcp } from "./src/cli/mcp.ts";
import { commandNode, type NodeOptions } from "./src/cli/node/run.ts";
import { configPath, resolveConfig } from "./src/cli/resolve.ts";
import {
  commandSpaceAttach,
  commandSpaceEnable,
  commandSpaceList,
  commandSpaceMigrate,
  commandSpacePurge,
  commandSpaceRegister,
  commandSpaceToken,
} from "./src/cli/space.ts";
import { commandUploadFile } from "./src/cli/upload.ts";
import { commandLogs, parseArgs, runWorkflow } from "./src/cli/workflow.ts";
import type { Services } from "./src/services/services.ts";

function parseFlags(args: string[]): {
  positional: string[];
  flags: Record<string, string>;
} {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      const key = args[i].slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = "true";
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(args[i]);
    }
  }
  return { positional, flags };
}

function stripFlag(
  argv: string[],
  flag: string,
): { argv: string[]; value: string | undefined } {
  const result: string[] = [];
  let value: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${flag}` && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      value = argv[++i];
    } else {
      result.push(argv[i]);
    }
  }
  return { argv: result, value };
}

const NODE_BOOLEAN_FLAGS = new Set([
  "readonly",
  "auto-approve",
  "allow-shell",
  "shared",
  "persist-environments",
]);

const MANAGER_FLAGS = new Set([
  "run-args",
  "resume-args",
  "stop-args",
  "env",
  "copy-file",
  "env-workdir",
  "persist-environments",
  "environment-ttl",
]);

const DURATION_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function parseEnvironmentTtl(spec: string): number {
  if (spec === "0") return 0;
  const match = /^(\d+)([smhd])$/.exec(spec);
  if (!match) throw new Error("--environment-ttl expects 7d, 12h, 30m, 45s or 0");
  return Number(match[1]) * DURATION_MS[match[2]];
}

function parseNodeArgs(args: string[]): NodeOptions {
  const flags = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (NODE_BOOLEAN_FLAGS.has(key)) {
      flags.set(key, ["true"]);
      continue;
    }
    const value = args[++i];
    if (value === undefined) throw new Error(`--${key} needs a value`);
    flags.set(key, [...(flags.get(key) ?? []), value]);
  }
  for (const flag of MANAGER_FLAGS) {
    if (flags.has(flag) && !flags.has("manager")) {
      throw new Error(`--${flag} only applies to a --manager`);
    }
  }
  const one = (key: string) => flags.get(key)?.at(-1);

  const namedCommands = (flag: string) => {
    const commands: Record<string, string[]> = {};
    for (const spec of flags.get(flag) ?? []) {
      const separator = spec.indexOf("=");
      const name = spec.slice(0, separator).trim();
      const command = spec
        .slice(separator + 1)
        .trim()
        .split(/\s+/);
      if (separator < 1 || !command[0]) {
        throw new Error(`--${flag} expects name="command args", got: ${spec}`);
      }
      commands[name] = command;
    }
    return commands;
  };
  const maxSessions = Number(one("max-sessions") ?? 2);
  if (!Number.isInteger(maxSessions) || maxSessions < 1) {
    throw new Error("--max-sessions must be a positive integer");
  }
  return {
    name: one("name"),
    workdir: one("workdir") ?? process.cwd(),
    maxSessions,
    adapters: one("adapters")?.split(","),
    commands: namedCommands("cmd"),
    managers: namedCommands("manager"),
    environmentTtlMs: parseEnvironmentTtl(one("environment-ttl") ?? "7d"),
    readonly: flags.has("readonly"),
    autoApprove: flags.has("auto-approve"),
    allowShell: flags.has("allow-shell"),
    shared: flags.has("shared"),
    managed: {
      env: Object.fromEntries(
        (flags.get("env") ?? []).map((spec) => {
          const [name, ...value] = spec.split("=");
          const found = value.length ? value.join("=") : process.env[name];
          if (found === undefined) throw new Error(`--env ${name}: not set on this node`);
          return [name, found];
        }),
      ),
      files: (flags.get("copy-file") ?? []).map((spec) => {
        const [from, to = from] = spec.split(":");
        return { from, to };
      }),
      runArgs: one("run-args")?.split(/\s+/).filter(Boolean) ?? [],
      resumeArgs: one("resume-args")?.split(/\s+/).filter(Boolean) ?? [],
      stopArgs: one("stop-args")?.split(/\s+/).filter(Boolean) ?? [],
      persistent: flags.has("persist-environments"),
      cwd: one("env-workdir"),
    },
  };
}

function printUsage(): void {
  console.log(`
Usage:
  vektor [--space <id>] <command> [args]

Commands:
  vektor login
  vektor logout
  vektor serve [--port <port>] [--host <host>] [--no-auth] [--in-memory] [--email-auth]
               [--supervised]  (announces itself on stdout, stops when stdin closes)
  vektor mcp
  vektor node [--name <name>] [--workdir <dir>] [--max-sessions <n>] [--shared]
              [--adapters <a,b>] [--cmd <name=command>]... [--readonly] [--auto-approve] [--allow-shell]
              [--manager <name=command>]... [--run-args <args>] [--resume-args <args>] [--stop-args <args>] [--persist-environments]
              [--env <NAME[=value]>]... [--copy-file <path>]... [--env-workdir <dir>] [--environment-ttl <7d|0>]
  vektor workflow run <docId> [--input key=value ...] [--node <name>] [--json]
  vektor workflow logs <runId>
  vektor extension init <id>              (a new sandboxed app in ./<id>)
  vektor extension pull <id> [--draft]    (the source of an installed one, or of its draft)
  vektor extension draft [directory]      (saves an app for review in the space)
  vektor extension create <id>
  vektor extension package [id]
  vektor extension upload [id]
  vektor extension install <id> [version]
  vektor cat <docId>
  vektor upload <file> [--filename <name>] [--document <docId>] [--content-type <mime>] [--json]
  vektor write [<docId>] [<file>|-] [--slug <slug>] [--title <title>] [--category <slug>] [--created <date>] [--modified <date>] [--type <type>] [--parent <docId>] [--content-type <mime>]
  vektor ls [--limit <n>]
  vektor query <query>
  vektor set <docId> [key=value ...] [-key ...] [--title <title>] [--category <slug>] [--parent <docId|->]
  vektor category ls
  vektor category create <name> [--slug <slug>] [--description <desc>] [--color <color>] [--icon <icon>] [--sort <alphanumeric|updated|created>] [--limit <n>]
  vektor category edit <slug> [--name <name>] [--slug <slug>] [--description <desc>] [--color <color>] [--icon <icon>] [--sort <alphanumeric|updated|created>] [--limit <n>]
  vektor category rm <slug>
  vektor space register <libsql-url> [--token <auth-token>]
  vektor space attach <libsql-url> --owner <email> [--token <auth-token>]
  vektor space enable <database-id>
  vektor space token <database-id> <auth-token>
  vektor space migrate [<space-id>]
  vektor space purge [<space-id>]      Reclaim deleted spaces (named: at once)
  vektor space ls

Configuration:
  Manager options (--run-args through --env-workdir) apply to every --manager.
  vektor login stores the space and access token in
  ${configPath()}
  The server URL is never stored — set VEKTOR_HOST yourself.

Env vars (override the stored config):
  VEKTOR_HOST           Server URL (default: http://localhost:8080)
  VEKTOR_SPACE_ID       Space to use (required with a token; else the first space on server)
  VEKTOR_ACCESS_TOKEN   API token (required if auth is enabled; used by vektor mcp)
  VEKTOR_DATABASE_URL   Auth database URL (default: file:./data/auth.db)
  XDG_CONFIG_HOME       Config directory root (default: ~/.config)
`);
}

async function verifyNativeAddons(): Promise<void> {
  const { getNativeImage, getNativeExec, getNativePdf } = await import(
    "./src/services/bun/native.ts"
  );
  const { CorePlatform } = await import("#core/native/addon.ts");

  const core = await CorePlatform.open(null, JSON.stringify({ inMemoryDb: true }));
  await core.embedQuery("self-test");
  core.shutdown();
  const nativeImage = await getNativeImage();
  if (!nativeImage) {
    throw new Error("Native image runtime unavailable");
  }
  const nativePdf = await getNativePdf();
  if (!nativePdf) {
    throw new Error("Native pdf runtime unavailable");
  }
  await getNativeExec();

  console.log("[native-self-test] core, image, pdf, and exec loaded");
}

async function runSpaceCommand(services: Services, args: string[]): Promise<void> {
  const [subcommand, ...subArgs] = args;
  const { positional, flags } = parseFlags(subArgs);
  const value = positional[0];

  if (subcommand === "register") {
    if (!value) throw new Error("space register requires a <libsql-url>");
    await commandSpaceRegister(services.authDb, value, flags.token);
    return;
  }

  if (subcommand === "attach") {
    if (!value) throw new Error("space attach requires a <libsql-url>");
    if (!flags.owner) throw new Error("space attach requires an --owner <email>");
    await commandSpaceAttach(services, value, flags.owner, flags.token);
    return;
  }

  if (subcommand === "enable") {
    if (!value) throw new Error("space enable requires a <database-id>");
    await commandSpaceEnable(services, value);
    return;
  }

  if (subcommand === "token") {
    const token = positional[1];
    if (!value || !token) {
      throw new Error("space token requires a <database-id> and an <auth-token>");
    }
    await commandSpaceToken(services.authDb, value, token);
    return;
  }

  if (subcommand === "migrate") {
    await commandSpaceMigrate(services.authDb, value);
    return;
  }

  if (subcommand === "purge") {
    await commandSpacePurge(services, value);
    return;
  }

  if (subcommand === "ls" || subcommand === "list") {
    await commandSpaceList(services.authDb);
    return;
  }

  throw new Error(
    `Unknown space subcommand: ${subcommand}\n\nTry: register, attach, enable, token, migrate, purge, ls`,
  );
}

async function main(): Promise<void> {
  let argv = Bun.argv.slice(2);

  const { argv: argvAfterSpace, value: spaceFlag } = stripFlag(argv, "space");
  if (spaceFlag) process.env.VEKTOR_SPACE_ID = spaceFlag;
  argv = argvAfterSpace;

  const [command, ...rest] = argv;

  if (command === "__native-self-test") {
    await verifyNativeAddons();
    return;
  }

  if (command === "--version" || command === "-v") {
    const { version } = await import("./package.json");
    process.stdout.write(`${version}\n`);
    process.exit(0);
  }

  if (!command || command === "--help" || command === "-h") {
    printUsage();
    process.exit(command ? 0 : 1);
  }

  if (command === "login") {
    await commandLogin();
    return;
  }

  if (command === "logout") {
    commandLogout();
    return;
  }

  if (command === "serve") {
    const { flags } = parseFlags(rest);
    if (flags.port) process.argv.push("--port", flags.port);
    if (flags.host) process.env.HOST = flags.host;
    if ("no-auth" in flags) process.env.VEKTOR_NO_AUTH = "1";
    if ("email-auth" in flags) process.env.VEKTOR_EMAIL_AUTH = "1";
    if ("in-memory" in flags) process.env.VEKTOR_IN_MEMORY_DB = "1";
    const [
      { startServer },
      { createBunServices },
      { startErrorReporting },
      { appLogger },
    ] = await Promise.all([
      import("./src/server.ts"),
      import("./src/services/bun/index.ts"),
      import("./src/observability/errorReport.ts"),
      import("./src/observability/logger.ts"),
    ]);
    startErrorReporting();
    try {
      await startServer(createBunServices());
    } catch (error) {
      appLogger.error("Server failed to start", { error });
      await appLogger.flush();
      process.exit(1);
    }
    return;
  }

  if (command === "mcp") {
    const { nativePdfReader } = await import("./src/services/bun/pdf.ts");
    const { createBunFetch } = await import("./src/services/bun/fetch.ts");
    await commandMcp(createBunFetch(), nativePdfReader);
    return;
  }

  if (command === "node") {
    await commandNode(parseNodeArgs(rest));
    return;
  }

  if (command === "workflow") {
    const [subcommand, ...subArgs] = rest;

    if (subcommand === "logs") {
      const { positional } = parseFlags(subArgs);
      if (!positional[0]) throw new Error("workflow logs requires a <runId>");
      await commandLogs(positional[0]);
      return;
    }

    if (subcommand === "run") {
      const options = parseArgs(subArgs);
      const result = await runWorkflow(options);

      if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }

      if (result.error) {
        process.stderr.write(`Error: ${result.error}\n`);
      }
      if (result.resultArtifact) {
        process.stdout.write(`Result: ${result.resultArtifact.url}\n`);
      }
      process.stdout.write(`Status: ${result.status}\n`);
      if (result.status === "failed") process.exit(1);
      return;
    }

    throw new Error(`Unknown workflow subcommand: ${subcommand}\n\nTry: run, logs`);
  }

  if (command === "extension") {
    const [subcommand, extensionId] = rest;

    if (subcommand === "init") {
      if (!extensionId) throw new Error("extension init requires an <id>");
      commandInit(extensionId);
      return;
    }

    if (subcommand === "pull") {
      if (!extensionId) throw new Error("extension pull requires an <id>");
      if (rest[2] && rest[2] !== "--draft") {
        throw new Error(`extension pull takes no ${rest[2]}`);
      }
      const { host, token, spaceId } = await resolveConfig();
      if (!token) throw new Error("Access Token required — run: vektor login");
      await commandPull(extensionId, rest[2] === "--draft", host, spaceId, token);
      return;
    }

    if (subcommand === "draft") {
      const { host, token, spaceId } = await resolveConfig();
      if (!token) throw new Error("Access Token required — run: vektor login");
      await commandDraft(
        extensionId?.startsWith("--") ? undefined : extensionId,
        host,
        spaceId,
        token,
      );
      return;
    }

    if (subcommand === "create") {
      if (!extensionId) throw new Error("extension create requires an <id>");
      commandCreate(extensionId);
      return;
    }

    if (subcommand === "package") {
      await commandPackage(extensionId);
      return;
    }

    if (subcommand === "install") {
      if (!extensionId) throw new Error("extension install requires an <id>");
      const { host, token, spaceId } = await resolveConfig();
      if (!token) throw new Error("Access Token required — run: vektor login");

      const version = rest[2]?.startsWith("--") ? undefined : rest[2];
      await commandInstall(extensionId, host, spaceId, token, version);
      return;
    }

    if (subcommand === "upload") {
      const { host, token, spaceId } = await resolveConfig();

      if (!token) {
        throw new Error("Access Token required — run: vektor login");
      }

      await commandUpload(
        extensionId?.startsWith("--") ? undefined : extensionId,
        host,
        spaceId,
        token,
      );
      return;
    }

    throw new Error(
      `Unknown extension subcommand: ${subcommand}\n\nTry: init, pull, draft, create, package, upload, install`,
    );
  }

  if (command === "cat") {
    if (!rest[0]) throw new Error("cat requires a <docId>");
    await commandCat(rest[0]);
    return;
  }

  if (command === "upload") {
    const { positional, flags } = parseFlags(rest);
    if (!positional[0]) throw new Error("upload requires a <file>");
    await commandUploadFile({
      source: positional[0],
      filename: flags.filename,
      referenceId:
        flags.reference ??
        flags["reference-id"] ??
        flags.document ??
        flags["document-id"],
      contentType: flags["content-type"],
      json: "json" in flags,
    });
    return;
  }

  if (command === "write") {
    const { positional, flags } = parseFlags(rest);
    const isDocId =
      positional[0] &&
      !positional[0].includes("/") &&
      !positional[0].includes(".") &&
      positional[0] !== "-";
    if (isDocId) {
      await commandWrite(positional[0], positional[1], flags["content-type"]);
    } else {
      const properties: Record<string, string> = {};
      if (flags.title) properties.title = flags.title;
      if (flags.category) properties.category = flags.category;
      await commandDocCreate({
        slug: flags.slug,
        type: flags.type,
        source: positional[0],
        parent: flags.parent,
        created: flags.created,
        modified: flags.modified,
        contentType: flags["content-type"],
        ...(Object.keys(properties).length > 0 ? { properties } : {}),
      });
    }
    return;
  }

  if (command === "set") {
    const { positional, flags } = parseFlags(rest);
    const [docId, ...assignments] = positional;
    if (!docId) throw new Error("set requires a <docId>");
    await commandSet(docId, assignments, {
      parent: flags.parent,
      title: flags.title,
      category: flags.category,
    });
    return;
  }

  if (command === "ls" || command === "list") {
    const { flags } = parseFlags(rest);
    await commandLs({ limit: flags.limit });
    return;
  }

  if (command === "query") {
    if (!rest[0]) throw new Error("query requires a <query>");
    await commandSearch(rest.join(" "));
    return;
  }

  if (command === "category") {
    const [subcommand, ...subArgs] = rest;

    if (subcommand === "ls" || subcommand === "list") {
      await commandCategoryLs();
      return;
    }

    if (subcommand === "create") {
      const { positional, flags } = parseFlags(subArgs);
      const name = positional.join(" ") || flags.name;
      if (!name) throw new Error("category create requires a <name>");
      await commandCategoryCreate({
        name,
        slug: flags.slug,
        description: flags.description,
        color: flags.color,
        icon: flags.icon,
        sort: flags.sort,
        limit: flags.limit,
      });
      return;
    }

    if (subcommand === "edit") {
      const { positional, flags } = parseFlags(subArgs);
      if (!positional[0]) throw new Error("category edit requires a <slug>");
      await commandCategoryEdit(positional[0], {
        name: flags.name,
        slug: flags.slug,
        description: flags.description,
        color: flags.color,
        icon: flags.icon,
        sort: flags.sort,
        limit: flags.limit,
      });
      return;
    }

    if (subcommand === "rm" || subcommand === "delete") {
      if (!subArgs[0]) throw new Error("category rm requires a <slug>");
      await commandCategoryRm(subArgs[0]);
      return;
    }

    throw new Error(
      `Unknown category subcommand: ${subcommand}\n\nTry: ls, create, edit, rm`,
    );
  }

  if (command === "space") {
    const { createBunServices } = await import("./src/services/bun/index.ts");
    const { initializeDatabases } = await import("./src/db/client/db.ts");
    const { shutdownCore } = await import("./src/core/client.ts");
    const services = createBunServices();
    await initializeDatabases(services);
    await runSpaceCommand(services, rest);
    await shutdownCore();
    return;
  }

  throw new Error(
    `Unknown command: ${command}\n\nTry: login, logout, serve, node, mcp, workflow, extension, cat, upload, write, set, ls, query, category, space`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
