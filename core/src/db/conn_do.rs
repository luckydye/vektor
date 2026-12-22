//! Durable Object backend: `ctx.storage.sql` through a small JS host object.
use std::sync::Arc;

use js_sys::{Array, Uint8Array};
use wasm_bindgen::prelude::*;

use super::value::{Params, Row, Value};
use super::watch::is_write;
use crate::{Error, Result};

#[wasm_bindgen]
extern "C" {
    #[derive(Clone, Debug, PartialEq)]
    pub type JsSql;
    #[wasm_bindgen(method, catch)]
    /// Runs a statement; its rows are read from the database as the iterator is advanced.
    fn rows(this: &JsSql, sql: &str, params: Array) -> std::result::Result<js_sys::Iterator, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn begin(this: &JsSql) -> std::result::Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn finish(this: &JsSql, commit: bool) -> std::result::Result<JsValue, JsValue>;
}

#[derive(Clone, Debug, PartialEq)]
pub struct DurableSql(pub JsSql);
impl Eq for DurableSql {}
// One isolate is one thread.
unsafe impl Send for DurableSql {}
unsafe impl Sync for DurableSql {}

pub fn js_error(error: JsValue) -> Error {
    let text = error.dyn_ref::<js_sys::Error>().map(|e| String::from(e.message())).unwrap_or_else(|| format!("{error:?}"));
    Error::Db(text)
}

fn to_js(params: Params) -> Result<Array> {
    let out = Array::new();
    for value in params {
        out.push(&match value {
            Value::Null => JsValue::NULL,
            Value::Integer(n) if n.unsigned_abs() > (1 << 53) => {
                return Err(Error::invalid(format!("integer {n} does not fit a JS number")))
            }
            Value::Integer(n) => JsValue::from_f64(n as f64),
            Value::Real(f) => JsValue::from_f64(f),
            Value::Text(s) => JsValue::from_str(&s),
            Value::Blob(b) => Uint8Array::from(&b[..]).buffer().into(),
        });
    }
    Ok(out)
}

fn from_js(row: Array) -> Row {
    Row(row
        .iter()
        .map(|v| {
            if v.is_null() || v.is_undefined() {
                Value::Null
            } else if let Some(n) = v.as_f64() {
                if n.fract() == 0.0 && n.abs() <= (1i64 << 53) as f64 { Value::Integer(n as i64) } else { Value::Real(n) }
            } else if let Some(s) = v.as_string() {
                Value::Text(s)
            } else {
                Value::Blob(Uint8Array::new(&v).to_vec())
            }
        })
        .collect())
}

fn next_row(rows: &js_sys::Iterator) -> Result<Option<Row>> {
    let step = rows.next().map_err(js_error)?;
    Ok((!step.done()).then(|| from_js(step.value().unchecked_into())))
}

pub(crate) struct WriterGuard<'a>(tokio::sync::MutexGuard<'a, ()>, Arc<Source>);

impl WriterGuard<'_> {
    pub(crate) fn db(&self) -> Db {
        let _held = &self.0;
        Db { source: self.1.clone(), own: true }
    }
}

#[derive(Clone)]
pub struct Db {
    source: Arc<Source>,
    /// Belongs to the open transaction, so its writes don't wait for the writer lock.
    own: bool,
}

impl Db {
    pub(crate) fn pool(source: Arc<Source>) -> Self {
        Self { source, own: false }
    }

    async fn lock(&self, sql: &str) -> Option<tokio::sync::MutexGuard<'_, ()>> {
        if self.own || !is_write(sql) { None } else { Some(self.source.writer.lock().await) }
    }

    pub async fn execute(&self, sql: &str, params: Params) -> Result<u64> {
        // Durable Objects always enforce foreign keys and refuse this pragma.
        if sql.starts_with("PRAGMA foreign_keys") {
            return Ok(0);
        }
        let _guard = self.lock(sql).await;
        let rows = self.source.sql.0.rows(sql, to_js(params)?).map_err(js_error)?;
        while next_row(&rows)?.is_some() {}
        let changes = self.source.sql.0.rows("SELECT changes()", Array::new()).map_err(js_error)?;
        Ok(next_row(&changes)?.expect("one row").i64(0)? as u64)
    }

    pub async fn execute_batch(&self, sql: &str) -> Result<()> {
        self.execute(sql, Params::new()).await.map(|_| ())
    }

    pub async fn query_all<T>(&self, sql: &str, params: Params, mut f: impl FnMut(&Row) -> Result<T>) -> Result<Vec<T>> {
        let _guard = self.lock(sql).await;
        let rows = self.source.sql.0.rows(sql, to_js(params)?).map_err(js_error)?;
        let mut out = Vec::new();
        while let Some(row) = next_row(&rows)? {
            out.push(f(&row)?);
        }
        Ok(out)
    }

    pub async fn query_all_in<T>(&self, sql: &str, ids: &[String], f: impl FnMut(&Row) -> Result<T>) -> Result<Vec<T>> {
        let statement = sql.replace("{ids}", "SELECT value FROM json_each(?)");
        let json = serde_json::to_string(ids)?;
        self.query_all(&statement, vec![Value::Text(json)], f).await
    }

    pub async fn query_opt<T>(&self, sql: &str, params: Params, mut f: impl FnMut(&Row) -> Result<T>) -> Result<Option<T>> {
        let _guard = self.lock(sql).await;
        let rows = self.source.sql.0.rows(sql, to_js(params)?).map_err(js_error)?;
        next_row(&rows)?.map(|row| f(&row)).transpose()
    }

    pub async fn query_one<T>(&self, sql: &str, params: Params, f: impl FnMut(&Row) -> Result<T>) -> Result<T> {
        self.query_opt(sql, params, f)
            .await?
            .ok_or_else(|| Error::NotFound(sql.chars().take(60).collect()))
    }

    pub async fn query_scalar_i64(&self, sql: &str, params: Params) -> Result<Option<i64>> {
        Ok(self.query_opt(sql, params, |r| r.opt_i64(0)).await?.flatten())
    }

    pub(crate) async fn begin(&self) -> Result<()> {
        crate::wasm::AssertSend(self.source.sql.0.begin()).await.map(|_| ()).map_err(js_error)
    }

    pub(crate) async fn finish(&self, commit: bool) -> Result<()> {
        crate::wasm::AssertSend(self.source.sql.0.finish(commit)).await.map(|_| ()).map_err(js_error)
    }
}

pub struct Source {
    sql: DurableSql,
    writer: tokio::sync::Mutex<()>,
}

impl Source {
    pub fn open_durable(sql: DurableSql) -> Arc<Self> {
        Arc::new(Self { sql, writer: Default::default() })
    }

    /// Nothing but this object can write its database.
    pub fn is_local(&self) -> bool {
        false
    }

    pub(crate) fn on_foreign(&self, _: Box<dyn Fn() + Send + Sync>) {}

    pub(crate) async fn writer(self: &Arc<Self>) -> Result<WriterGuard<'_>> {
        Ok(WriterGuard(self.writer.lock().await, self.clone()))
    }

    pub(crate) async fn check_foreign(&self) -> Result<bool> {
        Ok(false)
    }
}
