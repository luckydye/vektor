CREATE TABLE IF NOT EXISTS user (
  "id" TEXT PRIMARY KEY NOT NULL,
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL UNIQUE,
  "email_verified" INTEGER NOT NULL DEFAULT 0,
  "image" TEXT,
  "groups" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session (
  "id" TEXT PRIMARY KEY NOT NULL,
  "expires_at" INTEGER NOT NULL,
  "token" TEXT NOT NULL UNIQUE,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "ip_address" TEXT,
  "user_agent" TEXT,
  "user_id" TEXT NOT NULL,
  FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS account (
  "id" TEXT PRIMARY KEY NOT NULL,
  "account_id" TEXT NOT NULL,
  "provider_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "access_token" TEXT,
  "refresh_token" TEXT,
  "id_token" TEXT,
  "access_token_expires_at" INTEGER,
  "refresh_token_expires_at" INTEGER,
  "scope" TEXT,
  "password" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS verification (
  "id" TEXT PRIMARY KEY NOT NULL,
  "identifier" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "expires_at" INTEGER NOT NULL,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jwks (
  "id" TEXT PRIMARY KEY NOT NULL,
  "public_key" TEXT NOT NULL,
  "private_key" TEXT NOT NULL,
  "created_at" INTEGER NOT NULL,
  "expires_at" INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_client (
  "id" TEXT PRIMARY KEY NOT NULL,
  "client_id" TEXT NOT NULL UNIQUE,
  "client_secret" TEXT,
  "disabled" INTEGER DEFAULT 0,
  "skip_consent" INTEGER,
  "enable_end_session" INTEGER,
  "subject_type" TEXT,
  "scopes" TEXT,
  "user_id" TEXT,
  "created_at" INTEGER,
  "updated_at" INTEGER,
  "name" TEXT,
  "uri" TEXT,
  "icon" TEXT,
  "contacts" TEXT,
  "tos" TEXT,
  "policy" TEXT,
  "software_id" TEXT,
  "software_version" TEXT,
  "software_statement" TEXT,
  "redirect_uris" TEXT NOT NULL,
  "post_logout_redirect_uris" TEXT,
  "token_endpoint_auth_method" TEXT,
  "grant_types" TEXT,
  "response_types" TEXT,
  "public" INTEGER,
  "type" TEXT,
  "require_pkce" INTEGER,
  "reference_id" TEXT,
  "metadata" TEXT,
  FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS oauth_refresh_token (
  "id" TEXT PRIMARY KEY NOT NULL,
  "token" TEXT NOT NULL UNIQUE,
  "client_id" TEXT NOT NULL,
  "session_id" TEXT,
  "user_id" TEXT NOT NULL,
  "reference_id" TEXT,
  "expires_at" INTEGER,
  "created_at" INTEGER,
  "revoked" INTEGER,
  "auth_time" INTEGER,
  "scopes" TEXT NOT NULL,
  FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id") ON DELETE CASCADE,
  FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE SET NULL,
  FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS oauth_access_token (
  "id" TEXT PRIMARY KEY NOT NULL,
  "token" TEXT UNIQUE,
  "client_id" TEXT NOT NULL,
  "session_id" TEXT,
  "user_id" TEXT,
  "reference_id" TEXT,
  "refresh_id" TEXT,
  "expires_at" INTEGER,
  "created_at" INTEGER,
  "scopes" TEXT NOT NULL,
  FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id") ON DELETE CASCADE,
  FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE SET NULL,
  FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE,
  FOREIGN KEY ("refresh_id") REFERENCES "oauth_refresh_token"("id") ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS oauth_consent (
  "id" TEXT PRIMARY KEY NOT NULL,
  "client_id" TEXT NOT NULL,
  "user_id" TEXT,
  "reference_id" TEXT,
  "scopes" TEXT NOT NULL,
  "created_at" INTEGER,
  "updated_at" INTEGER,
  FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id") ON DELETE CASCADE,
  FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS space_index (
  "id" TEXT PRIMARY KEY NOT NULL,
  "location" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'available',
  "space_id" TEXT UNIQUE,
  "name" TEXT,
  "slug" TEXT,
  "created_by" TEXT,
  "preferences" TEXT,
  "auth_token_ciphertext" TEXT,
  "auth_token_iv" TEXT,
  "auth_token_auth_tag" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "deleted_at" INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS space_index_active_slug_unique ON space_index (slug) WHERE status = 'active';

CREATE INDEX IF NOT EXISTS space_index_slug ON space_index (slug);

CREATE TABLE IF NOT EXISTS space_role (
  "space_id" TEXT NOT NULL,
  "grantee_type" TEXT NOT NULL,
  "grantee_id" TEXT NOT NULL,
  "permission" TEXT NOT NULL,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  PRIMARY KEY (space_id, grantee_type, grantee_id)
);

CREATE INDEX IF NOT EXISTS space_role_grantee ON space_role (grantee_type, grantee_id);

CREATE TABLE IF NOT EXISTS space_guest (
  "space_id" TEXT NOT NULL,
  "grantee_type" TEXT NOT NULL,
  "grantee_id" TEXT NOT NULL,
  PRIMARY KEY (space_id, grantee_type, grantee_id)
);

CREATE INDEX IF NOT EXISTS space_guest_grantee ON space_guest (grantee_type, grantee_id);

CREATE TABLE IF NOT EXISTS cli_login (
  "id" TEXT PRIMARY KEY NOT NULL,
  "user_id" TEXT NOT NULL,
  "redirect_uri" TEXT NOT NULL,
  "state" TEXT NOT NULL,
  "space_id" TEXT,
  "expires_at" INTEGER NOT NULL
);
