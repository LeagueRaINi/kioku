//! Bucket CORS for direct browser uploads: the rule this server needs, reading/writing S3
//! `CORSConfiguration` documents without dropping existing rules, and judging a preflight answer.

use axum::http::{HeaderMap, StatusCode};
use serde_json::{Value, json};

use super::{CorsCheck, wire};

/// Headers the rule allows: what direct part uploads send plus what SDK-style clients add.
const RULE_HEADERS: &[&str] = &["content-type", "x-amz-checksum-sha256", "x-amz-sdk-checksum-algorithm", "x-amz-content-sha256"];
const RULE_METHODS: &[&str] = &["PUT", "GET", "HEAD"];
const RULE_MAX_AGE: u32 = 3600;

/// Request headers of a direct part upload, as a browser announces them in the preflight.
pub(super) const PREFLIGHT_HEADERS: &[&str] = &["content-type", "x-amz-checksum-sha256"];

/// One `CORSRule`; unknown elements of existing rules are not modelled, so every field S3 defines is kept.
#[derive(Clone, Debug, Default)]
pub(super) struct Rule {
    id: Option<String>,
    allowed_headers: Vec<String>,
    allowed_methods: Vec<String>,
    allowed_origins: Vec<String>,
    expose_headers: Vec<String>,
    max_age_seconds: Option<String>,
}

impl Rule {
    pub(super) fn for_origin(origin: &str) -> Self {
        Self {
            id: None,
            allowed_headers: RULE_HEADERS.iter().map(|h| (*h).to_owned()).collect(),
            allowed_methods: RULE_METHODS.iter().map(|m| (*m).to_owned()).collect(),
            allowed_origins: vec![origin.to_owned()],
            expose_headers: vec!["ETag".to_owned()],
            max_age_seconds: Some(RULE_MAX_AGE.to_string()),
        }
    }

    /// The rule in the JSON shape of the Cloudflare dashboard's CORS policy editor.
    pub(super) fn to_json(&self) -> Value {
        json!({
            "AllowedOrigins": self.allowed_origins,
            "AllowedMethods": self.allowed_methods,
            "AllowedHeaders": self.allowed_headers,
            "ExposeHeaders": self.expose_headers,
            "MaxAgeSeconds": self.max_age_seconds.as_deref().and_then(|age| age.parse::<u64>().ok()),
        })
    }

    /// Lets a page on `origin` PUT parts with the checksum headers and read the `ETag`.
    pub(super) fn allows_uploads_from(&self, origin: &str) -> bool {
        self.allowed_origins.iter().any(|pattern| wildcard_match(pattern, origin))
            && self.allowed_methods.iter().any(|method| method.eq_ignore_ascii_case("PUT"))
            && PREFLIGHT_HEADERS
                .iter()
                .all(|header| self.allowed_headers.iter().any(|pattern| wildcard_match(pattern, header)))
            && self.expose_headers.iter().any(|header| header.eq_ignore_ascii_case("etag"))
    }

    fn parse(xml: &str) -> Self {
        Self {
            id: wire::text(xml, "ID"),
            allowed_headers: wire::texts(xml, "AllowedHeader"),
            allowed_methods: wire::texts(xml, "AllowedMethod"),
            allowed_origins: wire::texts(xml, "AllowedOrigin"),
            expose_headers: wire::texts(xml, "ExposeHeader"),
            max_age_seconds: wire::text(xml, "MaxAgeSeconds"),
        }
    }

    /// Elements in the order of the S3 schema.
    fn to_xml(&self) -> String {
        let mut xml = String::from("<CORSRule>");
        if let Some(id) = &self.id {
            xml.push_str(&wire::element("ID", id));
        }
        for (tag, values) in [
            ("AllowedHeader", &self.allowed_headers),
            ("AllowedMethod", &self.allowed_methods),
            ("AllowedOrigin", &self.allowed_origins),
            ("ExposeHeader", &self.expose_headers),
        ] {
            for value in values {
                xml.push_str(&wire::element(tag, value));
            }
        }
        if let Some(age) = &self.max_age_seconds {
            xml.push_str(&wire::element("MaxAgeSeconds", age));
        }
        xml.push_str("</CORSRule>");
        xml
    }
}

/// Rules of a `GetBucketCors` answer.
pub(super) fn parse_configuration(xml: &str) -> Vec<Rule> {
    wire::blocks(xml, "CORSRule").into_iter().map(Rule::parse).collect()
}

/// A `PutBucketCors` body with all `rules`.
pub(super) fn configuration_xml(rules: &[Rule]) -> String {
    let mut xml = String::from(r#"<?xml version="1.0" encoding="UTF-8"?><CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">"#);
    for rule in rules {
        xml.push_str(&rule.to_xml());
    }
    xml.push_str("</CORSConfiguration>");
    xml
}

/// Judges the bucket's answer to a preflight for a direct part upload from `origin`.
pub(super) fn evaluate_preflight(origin: &str, status: StatusCode, headers: &HeaderMap, body: &str) -> CorsCheck {
    let header = |name: &str| headers.get(name).and_then(|value| value.to_str().ok()).map(str::trim);
    let missing = |detail: String| CorsCheck { status: "missing", detail: Some(detail) };
    let Some(allowed_origin) = header("access-control-allow-origin").filter(|_| status.is_success()) else {
        let reason = wire::text(body, "Message").map(|message| format!(" ({message})")).unwrap_or_default();
        return missing(format!(
            "The bucket has no CORS rule allowing PUT uploads from {origin} (preflight answered HTTP {}{reason}).",
            status.as_u16()
        ));
    };
    if allowed_origin != "*" && allowed_origin != origin {
        return missing(format!("The bucket's CORS rules allow the origin {allowed_origin}, not {origin}."));
    }
    let listed = |name: &str| -> Vec<String> {
        header(name).unwrap_or_default().split(',').map(|item| item.trim().to_ascii_lowercase()).collect()
    };
    let methods = listed("access-control-allow-methods");
    if !methods.iter().any(|method| method == "put" || method == "*") {
        return missing(format!("The bucket's CORS rules for {origin} do not allow the PUT method."));
    }
    let allowed_headers = listed("access-control-allow-headers");
    let absent: Vec<&str> = PREFLIGHT_HEADERS
        .iter()
        .copied()
        .filter(|wanted| !allowed_headers.iter().any(|allowed| allowed == "*" || allowed == wanted))
        .collect();
    if !absent.is_empty() {
        return missing(format!("The bucket's CORS rules for {origin} do not allow the headers: {}.", absent.join(", ")));
    }
    CorsCheck { status: "ok", detail: None }
}

/// S3 CORS patterns allow one `*`; matching is case-insensitive (header names, host names).
fn wildcard_match(pattern: &str, value: &str) -> bool {
    let pattern = pattern.trim().to_ascii_lowercase();
    let value = value.to_ascii_lowercase();
    match pattern.split_once('*') {
        Some((prefix, suffix)) => {
            value.len() >= prefix.len() + suffix.len() && value.starts_with(prefix) && value.ends_with(suffix)
        }
        None => pattern == value,
    }
}
