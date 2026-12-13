//! JSON-schema validation with Fastify's Ajv settings, for the schemas the routes declare (copied from the
//! TS as `serde_json::json!` values). Ajv options reproduced: `coerceTypes: 'array'`, `useDefaults: true`,
//! `removeAdditional: true`, `allErrors: false` (first error only), and Fastify's message format
//! (`body/files/0/name must match pattern "..."`).
//!
//! Supported keywords: type (one or a list), enum, default, string maxLength/minLength/pattern (lengths in
//! code points, like Ajv), number maximum/minimum, array maxItems/minItems/items, object
//! maxProperties/minProperties/required/additionalProperties (false: removed; a schema: validated)/properties.
//! Keywords are checked in Ajv's order: type, enum, then the keywords of the value's type.
// NaN must fail limits the way it does in JavaScript, so `!(a < b)` is meant.
#![allow(clippy::neg_cmp_op_on_partial_ord)]

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use regex::Regex;
use serde_json::{Map, Value};

use crate::config::{js_fmt, js_number};

/// Validates (and coerces, fills defaults, strips additional properties of) `data` in place.
/// `var` is the name Fastify prefixes messages with (`body`, `querystring`, `params`).
/// Err is the message of a 400 (`{ message }`).
pub fn validate(schema: &Value, data: &mut Value, var: &str) -> Result<(), String> {
    check(schema, data, "", true).map_err(|(path, msg)| format!("{var}{path} {msg}"))
}

type Fail = (String, String);

fn type_list(schema: &Value) -> Vec<&str> {
    match schema.get("type") {
        Some(Value::String(s)) => vec![s.as_str()],
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).collect(),
        _ => vec![],
    }
}

fn is_type(t: &str, v: &Value) -> bool {
    match t {
        "string" => v.is_string(),
        "number" => v.is_number(),
        "integer" => v.as_f64().is_some_and(|n| n.fract() == 0.0),
        "boolean" => v.is_boolean(),
        "null" => v.is_null(),
        "array" => v.is_array(),
        "object" => v.is_object(),
        _ => true,
    }
}

fn js_str_of_number(v: &Value) -> String {
    if let Some(i) = v.as_i64() {
        i.to_string()
    } else if let Some(u) = v.as_u64() {
        u.to_string()
    } else {
        js_fmt(v.as_f64().unwrap_or(f64::NAN))
    }
}

fn num_value(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9.0e15 { Value::from(n as i64) } else { serde_json::Number::from_f64(n).map(Value::Number).unwrap_or(Value::Null) }
}

/// Ajv's `coerceTypes: 'array'`: the coerced value, or None when it cannot be coerced.
fn coerce(types: &[&str], data: &Value) -> Option<Value> {
    let mut d = data.clone();
    if let Value::Array(a) = data
        && a.len() == 1
        && !types.contains(&"array")
    {
        d = a[0].clone();
        if types.iter().any(|t| is_type(t, &d)) {
            return Some(d);
        }
    }
    for t in types {
        let c = match *t {
            "string" => match &d {
                Value::Number(_) => Some(Value::String(js_str_of_number(&d))),
                Value::Bool(b) => Some(Value::String(b.to_string())),
                Value::Null => Some(Value::String(String::new())),
                _ => None,
            },
            "number" | "integer" => match &d {
                Value::Bool(b) => Some(Value::from(*b as i64)),
                Value::Null => Some(Value::from(0)),
                Value::String(s) if !s.is_empty() => {
                    let n = js_number(s);
                    (!n.is_nan() && (*t == "number" || n.fract() == 0.0)).then(|| num_value(n))
                }
                _ => None,
            },
            "boolean" => match &d {
                Value::String(s) if s == "false" => Some(Value::Bool(false)),
                Value::String(s) if s == "true" => Some(Value::Bool(true)),
                Value::Number(n) if n.as_f64() == Some(0.0) => Some(Value::Bool(false)),
                Value::Number(n) if n.as_f64() == Some(1.0) => Some(Value::Bool(true)),
                Value::Null => Some(Value::Bool(false)),
                _ => None,
            },
            "null" => match &d {
                Value::String(s) if s.is_empty() => Some(Value::Null),
                Value::Number(n) if n.as_f64() == Some(0.0) => Some(Value::Null),
                Value::Bool(false) => Some(Value::Null),
                _ => None,
            },
            "array" => match &d {
                Value::String(_) | Value::Number(_) | Value::Bool(_) | Value::Null => Some(Value::Array(vec![d.clone()])),
                _ => None,
            },
            _ => None,
        };
        if c.is_some() {
            return c;
        }
    }
    None
}

fn pattern(p: &str) -> Option<Regex> {
    static CACHE: LazyLock<Mutex<HashMap<String, Option<Regex>>>> = LazyLock::new(Default::default);
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    cache.entry(p.to_string()).or_insert_with(|| Regex::new(p).ok()).clone()
}

fn pointer_escape(k: &str) -> String {
    k.replace('~', "~0").replace('/', "~1")
}

fn limit(schema: &Value, key: &str) -> Option<f64> {
    schema.get(key).and_then(Value::as_f64)
}

fn check(schema: &Value, data: &mut Value, path: &str, root: bool) -> Result<(), Fail> {
    let fail = |msg: String| Err((path.to_string(), msg));
    let types = type_list(schema);
    if !types.is_empty() && !types.iter().any(|t| is_type(t, data)) {
        // The root value cannot be replaced for the route (Fastify keeps request.body), so it is not coerced.
        match (!root).then(|| coerce(&types, data)).flatten() {
            Some(c) => *data = c,
            None => return fail(format!("must be {}", types.join(","))),
        }
    }
    if let Some(Value::Array(allowed)) = schema.get("enum")
        && !allowed.iter().any(|a| a == data)
    {
        return fail("must be equal to one of the allowed values".into());
    }
    match data {
        Value::Number(n) => {
            let n = n.as_f64().unwrap_or(f64::NAN);
            if let Some(m) = limit(schema, "maximum")
                && !(n <= m)
            {
                return fail(format!("must be <= {}", js_fmt(m)));
            }
            if let Some(m) = limit(schema, "minimum")
                && !(n >= m)
            {
                return fail(format!("must be >= {}", js_fmt(m)));
            }
        }
        Value::String(s) => {
            let len = s.chars().count() as f64;
            if let Some(m) = limit(schema, "maxLength")
                && len > m
            {
                return fail(format!("must NOT have more than {} characters", js_fmt(m)));
            }
            if let Some(m) = limit(schema, "minLength")
                && len < m
            {
                return fail(format!("must NOT have fewer than {} characters", js_fmt(m)));
            }
            if let Some(p) = schema.get("pattern").and_then(Value::as_str)
                && !pattern(p).is_some_and(|re| re.is_match(s))
            {
                return fail(format!("must match pattern \"{p}\""));
            }
        }
        Value::Array(items) => {
            let len = items.len() as f64;
            if let Some(m) = limit(schema, "maxItems")
                && len > m
            {
                return fail(format!("must NOT have more than {} items", js_fmt(m)));
            }
            if let Some(m) = limit(schema, "minItems")
                && len < m
            {
                return fail(format!("must NOT have fewer than {} items", js_fmt(m)));
            }
            if let Some(item) = schema.get("items").filter(|i| i.is_object()) {
                for (i, v) in items.iter_mut().enumerate() {
                    check(item, v, &format!("{path}/{i}"), false)?;
                }
            }
        }
        Value::Object(obj) => check_object(schema, obj, path)?,
        _ => {}
    }
    Ok(())
}

fn check_object(schema: &Value, obj: &mut Map<String, Value>, path: &str) -> Result<(), Fail> {
    let fail = |msg: String| Err((path.to_string(), msg));
    let props = schema.get("properties").and_then(Value::as_object);
    // useDefaults: missing properties get their default before the other keywords run.
    if let Some(props) = props {
        for (k, s) in props {
            if let Some(d) = s.get("default")
                && !obj.contains_key(k)
            {
                obj.insert(k.clone(), d.clone());
            }
        }
    }
    let len = obj.len() as f64;
    if let Some(m) = limit(schema, "maxProperties")
        && len > m
    {
        return fail(format!("must NOT have more than {} properties", js_fmt(m)));
    }
    if let Some(m) = limit(schema, "minProperties")
        && len < m
    {
        return fail(format!("must NOT have fewer than {} properties", js_fmt(m)));
    }
    if let Some(Value::Array(req)) = schema.get("required") {
        for r in req.iter().filter_map(Value::as_str) {
            if !obj.contains_key(r) {
                return fail(format!("must have required property '{r}'"));
            }
        }
    }
    match schema.get("additionalProperties") {
        Some(Value::Bool(false)) => obj.retain(|k, _| props.is_some_and(|p| p.contains_key(k))),
        Some(extra @ Value::Object(_)) => {
            for (k, v) in obj.iter_mut() {
                if props.is_some_and(|p| p.contains_key(k)) {
                    continue;
                }
                check(extra, v, &format!("{path}/{}", pointer_escape(k)), false)?;
            }
        }
        _ => {}
    }
    if let Some(props) = props {
        for (k, s) in props {
            if let Some(v) = obj.get_mut(k) {
                check(s, v, &format!("{path}/{}", pointer_escape(k)), false)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn schema() -> Value {
        json!({
            "type": "object", "required": ["language", "files"], "additionalProperties": false,
            "properties": {
                "language": { "type": "string", "maxLength": 4 },
                "stdin": { "type": "string", "default": "" },
                "mode": { "type": "string", "enum": ["a", "b"] },
                "headers": { "type": "object", "maxProperties": 2, "additionalProperties": { "type": "string", "maxLength": 3 } },
                "files": { "type": "array", "minItems": 1, "items": {
                    "type": "object", "required": ["name"], "additionalProperties": false,
                    "properties": { "name": { "type": "string", "pattern": "^[a-z]+$" } }
                } }
            }
        })
    }

    fn run(mut v: Value) -> Result<Value, String> {
        validate(&schema(), &mut v, "body").map(|_| v)
    }

    #[test]
    fn messages() {
        assert_eq!(run(json!({ "files": [] })).unwrap_err(), "body must have required property 'language'");
        assert_eq!(run(json!({ "language": "c", "files": [] })).unwrap_err(), "body/files must NOT have fewer than 1 items");
        assert_eq!(run(json!({ "language": "c", "files": [{ "name": "A" }] })).unwrap_err(), "body/files/0/name must match pattern \"^[a-z]+$\"");
        assert_eq!(run(json!({ "language": "toolong", "files": [] })).unwrap_err(), "body/language must NOT have more than 4 characters");
        assert_eq!(run(json!({ "language": "c", "files": [{ "name": "a" }], "mode": "z" })).unwrap_err(), "body/mode must be equal to one of the allowed values");
        assert_eq!(run(json!("text")).unwrap_err(), "body must be object");
        assert_eq!(run(Value::Null).unwrap_err(), "body must be object");
        assert_eq!(run(json!({ "language": {}, "files": [] })).unwrap_err(), "body/language must be string");
        assert_eq!(
            run(json!({ "language": "c", "files": [{ "name": "a" }], "headers": { "a/b": "toolong" } })).unwrap_err(),
            "body/headers/a~1b must NOT have more than 3 characters"
        );
    }

    #[test]
    fn defaults_coercion_and_removal() {
        let v = run(json!({ "language": 12, "files": [{ "name": "a", "x": 1 }], "extra": true, "headers": { "n": 5 } })).unwrap();
        assert_eq!(v, json!({ "language": "12", "files": [{ "name": "a" }], "headers": { "n": "5" }, "stdin": "" }));
        let v = run(json!({ "language": ["py"], "files": { "name": "a" } }));
        // a lone object is not coerced to an array (only scalars are)
        assert_eq!(v.unwrap_err(), "body/files must be array");
        let v = run(json!({ "language": ["py"], "files": "a" }));
        assert_eq!(v.unwrap_err(), "body/files/0 must be object");
        let v = run(json!({ "language": ["py"], "files": [{ "name": "a" }] })).unwrap();
        assert_eq!(v["language"], "py");
        assert_eq!(run(json!({ "language": "😀😀😀😀", "files": [{ "name": "a" }] })).unwrap()["language"], "😀😀😀😀");
    }
}
