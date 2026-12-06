//! Space runners: port of `server/src/db/space/runners.ts`.
//!
//! A runner is an HTTP endpoint a space owner registered to run jobs (and
//! agents when it offers them). The server authenticates to it with the
//! encrypted secret; encryption uses the platform's key (`SpaceDeps::secrets_key`).

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use serde::Serialize;
use serde_json::{json, Value};

use crate::wire::locale_compare;
use crate::db::{create_id, IdType, Row, SpaceStore};
use crate::secrets::{decrypt_secret, encrypt_secret, EncryptedSecret};
use crate::{params, Result};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceRunner {
    pub id: String,
    pub name: String,
    pub url: String,
    /// What it answered `describe` with, a `RunnerDescription` (JSON).
    pub description: Value,
    pub created_by: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SpaceRunnerWithSecret {
    #[serde(flatten)]
    pub runner: SpaceRunner,
    pub secret: String,
}

pub struct NewSpaceRunner {
    pub name: String,
    pub url: String,
    pub created_by: String,
}

/// `NO_AGENTS` from `runners/contract.ts`.
fn no_agents() -> Value {
    json!({ "agents": [] })
}

const COLUMNS: &str = "id, name, url, description, ciphertext, iv, auth_tag, created_by, created_at";

fn from_row(r: &Row) -> Result<(SpaceRunner, EncryptedSecret)> {
    let runner = SpaceRunner {
        id: r.string(0)?,
        name: r.string(1)?,
        url: r.string(2)?,
        description: serde_json::from_str(&r.string(3)?)?,
        created_by: r.string(7)?,
        created_at: r.ts(8)?,
    };
    let secret = EncryptedSecret::from_row(r, 4)?;
    Ok((runner, secret))
}

pub(crate) async fn list_space_runners(s: &SpaceStore) -> Result<Vec<SpaceRunner>> {
    let rows = s
        .db
        .query_all(&format!("SELECT {COLUMNS} FROM runner"), params![], from_row)
        .await?;
    let mut runners: Vec<SpaceRunner> = rows.into_iter().map(|(runner, _)| runner).collect();
    runners.sort_by(|a, b| locale_compare(&a.name, &b.name));
    Ok(runners)
}

/// The runners with the secret the server sends them, for handing them runs.
/// Unlike [`list_space_runners`] the TS leaves this unsorted (table order).
pub async fn list_space_runners_with_secrets(
    s: &SpaceStore,
) -> Result<Vec<SpaceRunnerWithSecret>> {
    let key = s.deps().secrets_key()?;
    let rows = s
        .db
        .query_all(&format!("SELECT {COLUMNS} FROM runner"), params![], from_row)
        .await?;
    rows.into_iter()
        .map(|(runner, enc)| Ok(SpaceRunnerWithSecret { runner, secret: decrypt_secret(key, &enc)? }))
        .collect()
}

/// Registers a runner; its secret is returned only here. It runs jobs only
/// until it is described, which it can answer once it holds the secret.
pub(crate) async fn create_space_runner(s: &SpaceStore, input: NewSpaceRunner) -> Result<SpaceRunnerWithSecret> {
    let key = s.deps().secrets_key()?;
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    let secret = URL_SAFE_NO_PAD.encode(bytes);

    let runner = SpaceRunner {
        id: create_id(IdType::Runner),
        name: input.name,
        url: input.url,
        description: no_agents(),
        created_by: input.created_by,
        created_at: s.now_secs(),
    };
    let enc = encrypt_secret(key, &secret)?;
    s.db.execute(
        "INSERT INTO runner (id, name, url, description, ciphertext, iv, auth_tag, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            runner.id.clone(),
            runner.name.clone(),
            runner.url.clone(),
            serde_json::to_string(&runner.description)?,
            enc.ciphertext,
            enc.iv,
            enc.auth_tag,
            runner.created_by.clone(),
            runner.created_at
        ],
    )
    .await?;
    Ok(SpaceRunnerWithSecret { runner, secret })
}

pub async fn set_space_runner_description(s: &SpaceStore, id: &str, description: &Value) -> Result<()> {
    s.db.execute(
        "UPDATE runner SET description = ? WHERE id = ?",
        params![serde_json::to_string(description)?, id],
    )
    .await?;
    Ok(())
}

pub(crate) async fn delete_space_runner(s: &SpaceStore, id: &str) -> Result<bool> {
    let deleted = s.db.execute("DELETE FROM runner WHERE id = ?", params![id]).await?;
    Ok(deleted > 0)
}
