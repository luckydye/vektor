import type { Session, User } from "better-auth";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";

export type Database = BaseSQLiteDatabase<"async" | "sync", unknown>;

export interface UserAccount {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  groups: string[];
  createdAt: Date;
}

export interface UserDirectory {
  get(userId: string): Promise<UserAccount | null>;
  getMany(userIds: readonly string[]): Promise<UserAccount[]>;
  idsByEmail(emails: readonly string[]): Promise<string[]>;
  /** Accounts carrying any of the groups, each with only the groups asked for. */
  inGroups(groupIds: readonly string[]): Promise<UserAccount[]>;
  /** Newest accounts first, starting after the given one. */
  list(limit: number, after?: { createdAt: Date; id: string }): Promise<UserAccount[]>;
  count(): Promise<number>;
}

export interface RequestIdentity {
  user: User | null;
  session: Session | null;
  /** Renews or clears the session cookie; belongs on the response. */
  setCookie?: string;
  /** The `Authorization` header was the sign-in, not a Vektor token. */
  bearer?: boolean;
}

/** One way of signing people in. */
export interface IdentityProvider {
  /** Runs once the global database is ready. */
  prepare(): Promise<void>;
  resolve(headers: Headers): Promise<RequestIdentity>;
  /** Answers everything under `/api/auth/`. */
  handle(request: Request, current: RequestIdentity): Promise<Response>;
  /** Where to send someone to sign in, or null for the app's own login page. */
  signInPath(callbackURL: string): string | null;
  /** Brings the stored groups up to date with wherever they come from. */
  refreshGroups(userId: string): Promise<void>;
}

export interface Identity extends IdentityProvider {
  users: UserDirectory;
}

/** Settings of all providers, named like the environment variables they come from. */
export interface IdentityConfig {
  SITE_URL?: string;
  AUTH_SECRET?: string;
  NODE_ENV?: string;
  /** Origins a browser may send signed-in requests from. */
  trustedOrigins: string[];

  EMAIL_AUTH?: string;
  DISABLE_SIGNUP?: string;
  REQUIRE_EMAIL_VERIFICATION?: string;
  PEERS?: string;

  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REDIRECT_URI?: string;

  OAUTH_PROVIDER_ID?: string;
  OAUTH_CLIENT_ID?: string;
  OAUTH_CLIENT_SECRET?: string;
  OAUTH_SCOPES?: string;
  OAUTH_AUTHORIZATION_URL?: string;
  OAUTH_TOKEN_URL?: string;
  OAUTH_USERINFO_URL?: string;
  OAUTH_REDIRECT_URI?: string;
  OAUTH_GROUP_SYNC_INTERVAL?: string;

  /** Signs people in at this OIDC issuer instead of keeping accounts here. */
  AUTH_ISSUER?: string;
  AUTH_CLIENT_ID?: string;
  AUTH_CLIENT_SECRET?: string;
  AUTH_AUDIENCE?: string;
  AUTH_SCOPES?: string;
  AUTH_GROUPS_CLAIM?: string;
}

export interface IdentityLogger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
}

export interface IdentityDeps {
  db: () => Database;
  config: IdentityConfig;
  /** Everyone is this person, and nobody signs in. */
  everyoneIs?: RequestIdentity;
  logger: IdentityLogger;
  onGroupsChanged: (userId: string) => void;
}
