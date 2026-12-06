import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type Client, createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { config, isInMemoryDb } from "#config";
import type { Database } from "#db/client/connection.ts";
import { WorkerClient } from "./workerClient.ts";

export function dataDirectory(): string {
  return path.resolve(config().DATA_DIR?.trim() || "data");
}

export function getDatabaseFilePath(databaseUrl: string): string | null {
  if (!databaseUrl.startsWith("file:") || databaseUrl.startsWith("file::memory:")) {
    return null;
  }

  const urlWithoutQuery = databaseUrl.split("?", 1)[0];
  if (urlWithoutQuery.startsWith("file://")) {
    return fileURLToPath(urlWithoutQuery);
  }

  return path.resolve(decodeURIComponent(urlWithoutQuery.slice("file:".length)));
}

let memorySpacesDirectory: string | undefined;

function memorySpaceUrl(spaceId: string): string {
  if (!memorySpacesDirectory) {
    memorySpacesDirectory = mkdtempSync(path.join(tmpdir(), "vektor-spaces-"));
    process.once("exit", () => {
      rmSync(memorySpacesDirectory!, { recursive: true, force: true });
    });
  }
  const safeId = spaceId.replace(/[^A-Za-z0-9_-]/g, "_");
  return `file:${path.join(memorySpacesDirectory, `${safeId}.db`)}`;
}

export function authTokenFromDatabaseUrl(databaseUrl: string): string | undefined {
  if (databaseUrl.startsWith("file:")) return undefined;
  try {
    return new URL(databaseUrl).searchParams.get("authToken") ?? undefined;
  } catch {
    return undefined;
  }
}

export function getAuthDatabaseUrl(): string {
  if (isInMemoryDb()) return "file::memory:";
  return (
    config().DATABASE_URL?.trim() ||
    pathToFileURL(path.join(dataDirectory(), "auth.db")).href
  );
}

export function isLocalDatabaseMode(): boolean {
  return getAuthDatabaseUrl().startsWith("file:");
}

export function getLocalSpacesDirectory(): string {
  return path.join(dataDirectory(), "spaces");
}

export function getLocalSpaceDatabaseUrl(spaceId: string): string {
  return pathToFileURL(path.join(getLocalSpacesDirectory(), `${spaceId}.db`)).href;
}

export type ResolvedSpaceLocation = {
  url: string;
  filePath: string | null;
  localFile: boolean;
};

export function resolveSpaceLocation(location: string): ResolvedSpaceLocation {
  const inMemory = location.startsWith("memory:");
  const url = inMemory ? memorySpaceUrl(location.slice("memory:".length)) : location;

  return {
    url,
    filePath: getDatabaseFilePath(url),
    localFile: url.startsWith("file:"),
  };
}

export function withoutDatabaseCredentials(databaseUrl: string): string {
  if (databaseUrl.startsWith("file:")) return databaseUrl;
  const parsed = new URL(databaseUrl);
  parsed.username = "";
  parsed.password = "";
  parsed.searchParams.delete("authToken");
  return parsed.toString();
}

export type DatabaseCredentials = {
  authToken?: string;
};

const connections = new WeakMap<Database, { client: Client; memory: boolean }>();

function connectionOf(database: Database): { client: Client; memory: boolean } {
  const connection = connections.get(database);
  if (!connection) throw new Error("Not a connection opened by createDatabase");
  return connection;
}

export function createDatabase(
  databaseUrl: string,
  credentials: DatabaseCredentials = {},
): Database {
  const databasePath = getDatabaseFilePath(databaseUrl);
  if (databasePath) mkdirSync(path.dirname(databasePath), { recursive: true });
  const authToken = credentials.authToken ?? authTokenFromDatabaseUrl(databaseUrl);
  const memory = databaseUrl.startsWith("file::memory:") || databaseUrl === ":memory:";
  const client =
    databaseUrl.startsWith("file:") || memory
      ? new WorkerClient(databaseUrl, authToken, memory)
      : createClient({ url: databaseUrl, authToken });
  const database = drizzle(client);
  connections.set(database, { client, memory });
  return database;
}

export function closeDatabase(database: Database): void {
  connectionOf(database).client.close();
}

export async function runTransaction<T>(
  database: Database,
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  const { client, memory } = connectionOf(database);
  if (memory) return fn(database);
  if (!(client instanceof WorkerClient)) return database.transaction(fn);
  return database.transaction((tx) => client.runInTransactionBody(() => fn(tx)));
}
