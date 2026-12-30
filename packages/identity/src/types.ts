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

export interface UserProfileUpdate {
  name?: string;
  image?: string | null;
}

export interface ProfileUpdateResult {
  user: UserAccount;
  setCookies?: string[];
}

export interface UserDirectory {
  get(userId: string): Promise<UserAccount | null>;
  getMany(userIds: readonly string[]): Promise<UserAccount[]>;
  update(userId: string, patch: UserProfileUpdate): Promise<UserAccount | null>;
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
  /** Updates a user's profile fields and returns any refreshed session cookies. */
  updateProfile(
    userId: string,
    patch: UserProfileUpdate,
    headers: Headers,
  ): Promise<ProfileUpdateResult | null>;
}

export interface Identity extends IdentityProvider {
  users: UserDirectory;
}

/** Settings of the built-in provider, named like the environment variables they come from. */
export interface BuiltInConfig {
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
}

/** Settings of the OIDC provider, named like the environment variables they come from. */
export interface OidcConfig {
  SITE_URL?: string;
  /** Seals the session cookie. */
  AUTH_SECRET?: string;
  AUTH_ISSUER: string;
  AUTH_CLIENT_ID?: string;
  AUTH_CLIENT_SECRET?: string;
  AUTH_AUDIENCE?: string;
  AUTH_SCOPES?: string;
  AUTH_GROUPS_CLAIM?: string;
  AUTH_LINK_BY_EMAIL?: string;
  /** A session also counts on the subdomains of this domain, and sign-in may lead back to them. */
  SESSION_DOMAIN?: string;
}

export interface IdentityLogger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
}

/** What every provider is given to work with. */
export interface ProviderDeps {
  db: () => Database;
  logger: IdentityLogger;
  onGroupsChanged: (userId: string) => void;
}

export type CreateProvider = (deps: ProviderDeps) => IdentityProvider;
