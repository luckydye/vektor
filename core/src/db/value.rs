use crate::{Error, Result};
pub use libsql::Value;

pub type Params = Vec<Value>;

pub trait IntoValue {
    fn into_value(self) -> Value;
}

macro_rules! int_value {
    ($($t:ty),*) => {$(
        impl IntoValue for $t {
            fn into_value(self) -> Value { Value::Integer(self as i64) }
        }
    )*};
}
int_value!(i8, i16, i32, i64, u8, u16, u32, u64, usize, isize);

impl IntoValue for bool {
    fn into_value(self) -> Value {
        Value::Integer(self as i64)
    }
}
impl IntoValue for f64 {
    fn into_value(self) -> Value {
        Value::Real(self)
    }
}
impl IntoValue for String {
    fn into_value(self) -> Value {
        Value::Text(self)
    }
}
impl IntoValue for &String {
    fn into_value(self) -> Value {
        Value::Text(self.clone())
    }
}
impl IntoValue for &str {
    fn into_value(self) -> Value {
        Value::Text(self.to_owned())
    }
}
impl IntoValue for Vec<u8> {
    fn into_value(self) -> Value {
        Value::Blob(self)
    }
}
impl IntoValue for &[u8] {
    fn into_value(self) -> Value {
        Value::Blob(self.to_vec())
    }
}
impl IntoValue for Value {
    fn into_value(self) -> Value {
        self
    }
}
impl<T: IntoValue> IntoValue for Option<T> {
    fn into_value(self) -> Value {
        match self {
            Some(v) => v.into_value(),
            None => Value::Null,
        }
    }
}

#[macro_export]
macro_rules! params {
    () => { { let p: $crate::db::Params = Vec::new(); p } };
    ($($e:expr),+ $(,)?) => {
        { let p: $crate::db::Params = vec![$($crate::db::IntoValue::into_value($e)),+]; p }
    };
}

pub fn placeholders(n: usize) -> String {
    vec!["?"; n].join(", ")
}

pub type Condition = (String, Params);

pub fn and_conditions(parts: impl IntoIterator<Item = Condition>) -> Condition {
    let mut sql: Vec<String> = Vec::new();
    let mut values: Params = Vec::new();
    for (part_sql, part_params) in parts {
        sql.push(format!("({part_sql})"));
        values.extend(part_params);
    }
    if sql.is_empty() {
        return ("1 = 1".to_owned(), values);
    }
    (sql.join(" AND "), values)
}

pub struct Row(pub(crate) libsql::Row);

impl Row {
    pub fn value(&self, i: usize) -> Result<Value> {
        Ok(self.0.get_value(i as i32)?)
    }

    pub fn is_null(&self, i: usize) -> Result<bool> {
        Ok(matches!(self.value(i)?, Value::Null))
    }

    pub fn opt_i64(&self, i: usize) -> Result<Option<i64>> {
        Ok(match self.value(i)? {
            Value::Null => None,
            Value::Integer(n) => Some(n),
            Value::Real(f) => Some(f as i64),
            Value::Text(s) => Some(
                s.trim()
                    .parse::<i64>()
                    .or_else(|_| s.trim().parse::<f64>().map(|f| f as i64))
                    .map_err(|_| Error::invalid(format!("column {i} is not numeric: {s}")))?,
            ),
            Value::Blob(_) => return Err(Error::invalid(format!("column {i} is a blob"))),
        })
    }

    pub fn i64(&self, i: usize) -> Result<i64> {
        self.opt_i64(i)?.ok_or_else(|| Error::invalid(format!("column {i} is NULL")))
    }

    pub fn opt_f64(&self, i: usize) -> Result<Option<f64>> {
        Ok(match self.value(i)? {
            Value::Null => None,
            Value::Integer(n) => Some(n as f64),
            Value::Real(f) => Some(f),
            Value::Text(s) => s.trim().parse::<f64>().ok(),
            Value::Blob(_) => None,
        })
    }

    pub fn f64(&self, i: usize) -> Result<f64> {
        self.opt_f64(i)?.ok_or_else(|| Error::invalid(format!("column {i} is NULL")))
    }

    pub fn opt_string(&self, i: usize) -> Result<Option<String>> {
        Ok(match self.value(i)? {
            Value::Null => None,
            Value::Text(s) => Some(s),
            Value::Integer(n) => Some(n.to_string()),
            Value::Real(f) => Some(f.to_string()),
            Value::Blob(b) => Some(String::from_utf8_lossy(&b).into_owned()),
        })
    }

    pub fn string(&self, i: usize) -> Result<String> {
        self.opt_string(i)?.ok_or_else(|| Error::invalid(format!("column {i} is NULL")))
    }

    pub fn bool(&self, i: usize) -> Result<bool> {
        Ok(match self.value(i)? {
            Value::Null => false,
            Value::Integer(n) => n != 0,
            Value::Real(f) => f != 0.0,
            Value::Text(s) => s.trim().parse::<f64>().map(|f| f != 0.0).unwrap_or(false),
            Value::Blob(_) => false,
        })
    }

    pub fn opt_bool(&self, i: usize) -> Result<Option<bool>> {
        if self.is_null(i)? {
            Ok(None)
        } else {
            self.bool(i).map(Some)
        }
    }

    pub fn opt_blob(&self, i: usize) -> Result<Option<Vec<u8>>> {
        Ok(match self.value(i)? {
            Value::Null => None,
            Value::Blob(b) => Some(b),
            Value::Text(s) => Some(s.into_bytes()),
            other => return Err(Error::invalid(format!("column {i} is not a blob: {other:?}"))),
        })
    }

    pub fn blob(&self, i: usize) -> Result<Vec<u8>> {
        self.opt_blob(i)?.ok_or_else(|| Error::invalid(format!("column {i} is NULL")))
    }

    pub fn ts(&self, i: usize) -> Result<i64> {
        self.i64(i)
    }

    pub fn opt_ts(&self, i: usize) -> Result<Option<i64>> {
        self.opt_i64(i)
    }
}
