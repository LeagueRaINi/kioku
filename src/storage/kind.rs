//! Backend type descriptors and everything generic over them: the registry of kinds, config
//! validation/normalization, secret handling and the admin form schema.

use std::sync::Arc;

use serde_json::{Map, Number, Value, json};

use super::{Backend, BuildCtx, local, s3};
use crate::crypto::MasterKey;

/// Everything the server and the admin UI need to know about a backend type.
pub struct Kind {
    /// Stable id stored in `storage_backends.kind`.
    pub id: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    /// Drives the generated admin form and validation.
    pub fields: &'static [Field],
    /// Builds an instance from a validated config (every field present or defaulted).
    pub build: fn(config: &Map<String, Value>, ctx: &BuildCtx) -> anyhow::Result<Arc<dyn Backend>>,
}

pub struct Field {
    pub key: &'static str,
    pub label: &'static str,
    pub kind: FieldKind,
    pub required: bool,
    pub default: Option<&'static str>,
    pub placeholder: &'static str,
    pub help: &'static str,
}

pub enum FieldKind {
    Text,
    /// Never sent to clients; omitted on update = keep the stored value.
    Secret,
    Number,
    Bool,
    /// `(value, label)` pairs.
    Select(&'static [(&'static str, &'static str)]),
}

impl FieldKind {
    fn name(&self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Secret => "secret",
            Self::Number => "number",
            Self::Bool => "bool",
            Self::Select(_) => "select",
        }
    }
}

/// All backend types, in the order the admin UI offers them.
pub static KINDS: &[&Kind] = &[&local::KIND, &s3::R2, &s3::S3];

pub(super) fn find(id: &str) -> Option<&'static Kind> {
    KINDS.iter().copied().find(|kind| kind.id == id)
}

/// Admin form schema of a kind.
pub(super) fn schema(kind: &Kind) -> Value {
    let fields: Vec<Value> = kind
        .fields
        .iter()
        .map(|field| {
            let options = match field.kind {
                FieldKind::Select(options) => Value::Array(
                    options.iter().map(|(value, label)| json!({ "value": value, "label": label })).collect(),
                ),
                _ => Value::Null,
            };
            json!({
                "key": field.key,
                "label": field.label,
                "type": field.kind.name(),
                "required": field.required,
                "default": field.default,
                "placeholder": field.placeholder,
                "help": field.help,
                "options": options,
            })
        })
        .collect();
    json!({ "kind": kind.id, "label": kind.label, "description": kind.description, "fields": fields })
}

/// Validates `input` against the kind's fields and returns the normalized config: unknown keys
/// rejected, values type-checked and trimmed, empty optional values dropped, defaults filled in.
/// The error message names the offending field.
pub(super) fn validate(kind: &Kind, input: &Map<String, Value>) -> Result<Map<String, Value>, String> {
    if let Some(key) = input.keys().find(|key| !kind.fields.iter().any(|field| field.key == key.as_str())) {
        return Err(format!("Unknown field \"{key}\" for {}", kind.label));
    }
    let mut config = Map::new();
    for field in kind.fields {
        let given = match input.get(field.key) {
            None | Some(Value::Null) => None,
            Some(value) => normalize(field, value)?,
        };
        let value = match given {
            Some(value) => Some(value),
            None => field.default.map(|default| default_value(field, default)).transpose()?,
        };
        match value {
            Some(value) => {
                config.insert(field.key.to_owned(), value);
            }
            None if field.required => return Err(format!("{} ({}) is required", field.label, field.key)),
            None => {}
        }
    }
    Ok(config)
}

/// Type-checks one provided value; `None` = empty.
fn normalize(field: &Field, value: &Value) -> Result<Option<Value>, String> {
    let invalid = |expected: &str| format!("{} ({}) must be {expected}", field.label, field.key);
    match &field.kind {
        FieldKind::Text | FieldKind::Secret => {
            let text = value.as_str().ok_or_else(|| invalid("a string"))?.trim();
            Ok((!text.is_empty()).then(|| Value::String(text.to_owned())))
        }
        FieldKind::Select(options) => {
            let text = value.as_str().ok_or_else(|| invalid("a string"))?.trim();
            if text.is_empty() {
                return Ok(None);
            }
            if !options.iter().any(|(option, _)| *option == text) {
                let allowed: Vec<&str> = options.iter().map(|(option, _)| *option).collect();
                return Err(invalid(&format!("one of: {}", allowed.join(", "))));
            }
            Ok(Some(Value::String(text.to_owned())))
        }
        FieldKind::Number => match value {
            Value::Number(number) => Ok(Some(Value::Number(number.clone()))),
            Value::String(text) if text.trim().is_empty() => Ok(None),
            Value::String(text) => parse_number(text.trim()).map(Some).ok_or_else(|| invalid("a number")),
            _ => Err(invalid("a number")),
        },
        FieldKind::Bool => match value {
            Value::Bool(flag) => Ok(Some(Value::Bool(*flag))),
            Value::String(text) => match text.trim() {
                "" => Ok(None),
                "true" => Ok(Some(Value::Bool(true))),
                "false" => Ok(Some(Value::Bool(false))),
                _ => Err(invalid("true or false")),
            },
            _ => Err(invalid("true or false")),
        },
    }
}

fn default_value(field: &Field, default: &str) -> Result<Value, String> {
    normalize(field, &Value::String(default.to_owned()))?
        .ok_or_else(|| format!("{} ({}) has an empty default", field.label, field.key))
}

fn parse_number(text: &str) -> Option<Value> {
    if let Ok(int) = text.parse::<i64>() {
        return Some(Value::Number(int.into()));
    }
    text.parse::<f64>().ok().and_then(Number::from_f64).map(Value::Number)
}

/// Error of a stored secret that cannot be opened (other master key, tampered or legacy plaintext value).
pub(super) const UNDECRYPTABLE: &str = "stored credentials cannot be decrypted (master key changed?) — re-enter them";

fn secret_fields(kind: &Kind) -> impl Iterator<Item = &'static Field> + use<> {
    let fields: &'static [Field] = kind.fields;
    fields.iter().filter(|field| matches!(field.kind, FieldKind::Secret))
}

/// Associated data binding a sealed secret to its backend row and field.
fn aad(backend_id: &str, field: &str) -> String {
    format!("storage:{backend_id}:{field}")
}

fn open_one(key: &MasterKey, backend_id: &str, field: &str, sealed: &Value) -> Result<String, String> {
    let sealed = sealed.as_str().ok_or(UNDECRYPTABLE)?;
    key.open(&aad(backend_id, field), sealed).map_err(|_| UNDECRYPTABLE.to_owned())
}

/// Stored config of `backend_id` with every secret opened; only for an immediate build or probe.
pub(super) fn open_secrets(
    kind: &Kind,
    backend_id: &str,
    stored: &Map<String, Value>,
    key: &MasterKey,
) -> Result<Map<String, Value>, String> {
    let mut plain = stored.clone();
    for field in secret_fields(kind) {
        if let Some(sealed) = stored.get(field.key).filter(|value| !value.is_null()) {
            plain.insert(field.key.to_owned(), Value::String(open_one(key, backend_id, field.key, sealed)?));
        }
    }
    Ok(plain)
}

/// Secret fields omitted, `null` or empty in `input` take the stored value of backend `stored_id`
/// (opened with that backend's aad). Returns the keys carried over: on save they keep their stored ciphertext.
pub(super) fn carry_secrets(
    kind: &Kind,
    input: &mut Map<String, Value>,
    stored_id: &str,
    stored: &Map<String, Value>,
    key: &MasterKey,
) -> Result<Vec<&'static str>, String> {
    let mut carried = Vec::new();
    for field in secret_fields(kind) {
        let provided = input.get(field.key).and_then(Value::as_str).is_some_and(|text| !text.trim().is_empty());
        if !provided && let Some(sealed) = stored.get(field.key).filter(|value| !value.is_null()) {
            input.insert(field.key.to_owned(), Value::String(open_one(key, stored_id, field.key, sealed)?));
            carried.push(field.key);
        }
    }
    Ok(carried)
}

/// Storage form of a validated plaintext config of `backend_id`: secrets sealed, except `carried`
/// ones, which keep their ciphertext from `stored` (same backend).
pub(super) fn seal_secrets(
    kind: &Kind,
    backend_id: &str,
    config: &Map<String, Value>,
    carried: &[&str],
    stored: &Map<String, Value>,
    key: &MasterKey,
) -> Map<String, Value> {
    let mut sealed = config.clone();
    for field in secret_fields(kind) {
        let kept = carried.contains(&field.key).then(|| stored.get(field.key)).flatten();
        let value = match (kept, config.get(field.key).and_then(Value::as_str)) {
            (Some(ciphertext), _) => ciphertext.clone(),
            (None, Some(plain)) => Value::String(key.seal(&aad(backend_id, field.key), plain)),
            (None, None) => continue,
        };
        sealed.insert(field.key.to_owned(), value);
    }
    sealed
}

/// Config as shown to admins: secret fields always `null`, plus the keys of secrets that are set.
/// Unknown kinds (no schema) show nothing.
pub(super) fn masked(kind: Option<&Kind>, config: &Map<String, Value>) -> (Value, Vec<&'static str>) {
    let Some(kind) = kind else {
        return (Value::Object(Map::new()), Vec::new());
    };
    let mut shown = Map::new();
    let mut secrets_set = Vec::new();
    for field in kind.fields {
        let value = config.get(field.key).cloned().unwrap_or(Value::Null);
        if matches!(field.kind, FieldKind::Secret) {
            if !value.is_null() {
                secrets_set.push(field.key);
            }
            shown.insert(field.key.to_owned(), Value::Null);
        } else {
            shown.insert(field.key.to_owned(), value);
        }
    }
    (Value::Object(shown), secrets_set)
}

/// Non-empty string value of a validated config.
pub(super) fn text<'a>(config: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    config.get(key).and_then(Value::as_str).filter(|text| !text.is_empty())
}

/// Required string value of a validated config.
pub(super) fn required_text<'a>(config: &'a Map<String, Value>, key: &str) -> anyhow::Result<&'a str> {
    text(config, key).ok_or_else(|| anyhow::anyhow!("{key} is required"))
}

/// Boolean value of a validated config.
pub(super) fn flag(config: &Map<String, Value>, key: &str) -> Option<bool> {
    config.get(key).and_then(Value::as_bool)
}
