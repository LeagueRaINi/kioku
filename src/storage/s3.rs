//! Cloudflare R2 and S3-compatible backends (one implementation, two kinds). Uploads use the
//! low-level multipart API with explicit part indices, so parts may arrive out of order,
//! concurrently, and across restarts (the caller persists the multipart id and every part's ETag).

use std::ops::Range;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use bytes::Bytes;
use futures_util::{StreamExt, TryStreamExt};
use object_store::aws::{AmazonS3, AmazonS3Builder};
use object_store::multipart::{MultipartStore, PartId};
use object_store::path::Path;
use object_store::{ClientOptions, GetOptions, ObjectStore, PutOptions, PutPayload, RetryConfig};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use rusty_s3::{Bucket, Credentials, S3Action, UrlStyle};
use serde_json::{Map, Value};

use super::kind::{self, Field, FieldKind, Kind};
use super::{Backend, BuildCtx, ByteStream, DirectOpts, backend_error, backend_message, empty_stream};
use crate::error::{AppError, AppResult};

/// Default and bounds of `direct_link_ttl` (seconds).
const DIRECT_TTL_DEFAULT: u64 = 300;
const DIRECT_TTL_RANGE: std::ops::RangeInclusive<u64> = 60..=86_400;

/// RFC 5987 `attr-char`: everything else in `filename*` is percent-encoded.
const ATTR_CHAR: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'!')
    .remove(b'#')
    .remove(b'$')
    .remove(b'&')
    .remove(b'+')
    .remove(b'-')
    .remove(b'.')
    .remove(b'^')
    .remove(b'_')
    .remove(b'`')
    .remove(b'|')
    .remove(b'~');

const DIRECT_DOWNLOADS: Field = Field {
    key: "direct_downloads",
    label: "Direct downloads",
    kind: FieldKind::Bool,
    required: false,
    default: Some("true"),
    placeholder: "",
    help: "Let the bucket deliver downloads directly (signed, short-lived links) instead of streaming them through this server",
};

const DIRECT_LINK_TTL: Field = Field {
    key: "direct_link_ttl",
    label: "Direct link lifetime (seconds)",
    kind: FieldKind::Number,
    required: false,
    default: Some("300"),
    placeholder: "300",
    help: "How long a signed download link stays valid: 60 to 86400 seconds.",
};

const BUCKET: Field = Field {
    key: "bucket",
    label: "Bucket",
    kind: FieldKind::Text,
    required: true,
    default: None,
    placeholder: "kioku",
    help: "Name of an existing bucket.",
};

const ACCESS_KEY_ID: Field = Field {
    key: "access_key_id",
    label: "Access key ID",
    kind: FieldKind::Text,
    required: true,
    default: None,
    placeholder: "",
    help: "",
};

const PREFIX: Field = Field {
    key: "prefix",
    label: "Key prefix",
    kind: FieldKind::Text,
    required: false,
    default: None,
    placeholder: "kioku/",
    help: "Optional prefix for every object key, e.g. \"kioku/\" to share a bucket with other data.",
};

pub static R2: Kind = Kind {
    id: "r2",
    label: "Cloudflare R2",
    description: "Cloudflare R2 object storage: no egress fees, files stored in a bucket of your Cloudflare account.",
    fields: &[
        Field {
            key: "account_id",
            label: "Account ID",
            kind: FieldKind::Text,
            required: true,
            default: None,
            placeholder: "0123456789abcdef0123456789abcdef",
            help: "Shown in the Cloudflare dashboard under R2 → Overview.",
        },
        BUCKET,
        Field {
            help: "From an R2 API token with Object Read & Write permission for the bucket.",
            ..ACCESS_KEY_ID
        },
        Field {
            key: "secret_access_key",
            label: "Secret access key",
            kind: FieldKind::Secret,
            required: true,
            default: None,
            placeholder: "",
            help: "Shown once when the R2 API token is created.",
        },
        Field {
            key: "jurisdiction",
            label: "Jurisdiction",
            kind: FieldKind::Select(&[("default", "Default"), ("eu", "European Union"), ("fedramp", "FedRAMP")]),
            required: false,
            default: Some("default"),
            placeholder: "",
            help: "Must match the jurisdiction the bucket was created in.",
        },
        PREFIX,
        DIRECT_DOWNLOADS,
        DIRECT_LINK_TTL,
    ],
    build: build_r2,
};

pub static S3: Kind = Kind {
    id: "s3",
    label: "S3-compatible",
    description: "Amazon S3 or any S3-compatible object storage (MinIO, Backblaze B2, Wasabi, Garage, …).",
    fields: &[
        Field {
            key: "endpoint",
            label: "Endpoint URL",
            kind: FieldKind::Text,
            required: true,
            default: None,
            placeholder: "https://s3.us-east-1.amazonaws.com",
            help: "Base URL of the S3 API, without the bucket name (http:// is allowed for servers on a private network).",
        },
        Field {
            key: "region",
            label: "Region",
            kind: FieldKind::Text,
            required: false,
            default: Some("us-east-1"),
            placeholder: "us-east-1",
            help: "Region used to sign requests.",
        },
        BUCKET,
        ACCESS_KEY_ID,
        Field {
            key: "secret_access_key",
            label: "Secret access key",
            kind: FieldKind::Secret,
            required: true,
            default: None,
            placeholder: "",
            help: "",
        },
        PREFIX,
        Field {
            key: "path_style",
            label: "Path-style requests",
            kind: FieldKind::Bool,
            required: false,
            default: Some("true"),
            placeholder: "",
            help: "Address the bucket as <endpoint>/<bucket> (MinIO and most self-hosted servers). \
                   Turn off for virtual-hosted style (<bucket>.<endpoint host>).",
        },
        DIRECT_DOWNLOADS,
        DIRECT_LINK_TTL,
    ],
    build: build_s3,
};

/// Connection settings shared by both kinds.
struct S3Params<'a> {
    /// S3 API base URL without the bucket.
    endpoint: String,
    /// `<bucket>.<endpoint host>` addressing instead of `<endpoint>/<bucket>`.
    virtual_hosted: bool,
    region: &'a str,
    bucket: &'a str,
    access_key_id: &'a str,
    secret_access_key: &'a str,
    prefix: &'a str,
    /// Lifetime of direct download links; None = downloads are streamed through the server.
    direct_ttl: Option<Duration>,
}

impl S3Params<'_> {
    /// Endpoint as object_store expects it: the bucket host itself when virtual-hosted.
    fn store_endpoint(&self) -> String {
        match self.endpoint.split_once("://") {
            Some((scheme, rest)) if self.virtual_hosted => format!("{scheme}://{}.{rest}", self.bucket),
            _ => self.endpoint.clone(),
        }
    }
}

fn build_r2(config: &Map<String, Value>, ctx: &BuildCtx) -> anyhow::Result<Arc<dyn Backend>> {
    let account_id = kind::required_text(config, "account_id")?;
    if !account_id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        anyhow::bail!("Account ID (account_id) must contain only letters and digits");
    }
    let endpoint = match kind::text(config, "jurisdiction").unwrap_or("default") {
        "default" => format!("https://{account_id}.r2.cloudflarestorage.com"),
        jurisdiction => format!("https://{account_id}.{jurisdiction}.r2.cloudflarestorage.com"),
    };
    S3Store::build(ctx, S3Params {
        endpoint,
        virtual_hosted: false,
        region: "auto",
        bucket: kind::required_text(config, "bucket")?,
        access_key_id: kind::required_text(config, "access_key_id")?,
        secret_access_key: kind::required_text(config, "secret_access_key")?,
        prefix: kind::text(config, "prefix").unwrap_or(""),
        direct_ttl: direct_ttl(config)?,
    })
}

fn build_s3(config: &Map<String, Value>, ctx: &BuildCtx) -> anyhow::Result<Arc<dyn Backend>> {
    let endpoint = kind::required_text(config, "endpoint")?.trim_end_matches('/');
    let Some((scheme, rest)) = endpoint.split_once("://") else {
        anyhow::bail!("Endpoint URL (endpoint) must start with http:// or https://");
    };
    if !matches!(scheme, "http" | "https") || rest.is_empty() {
        anyhow::bail!("Endpoint URL (endpoint) must start with http:// or https://");
    }
    S3Store::build(ctx, S3Params {
        endpoint: endpoint.to_owned(),
        virtual_hosted: !kind::flag(config, "path_style").unwrap_or(true),
        region: kind::text(config, "region").unwrap_or("us-east-1"),
        bucket: kind::required_text(config, "bucket")?,
        access_key_id: kind::required_text(config, "access_key_id")?,
        secret_access_key: kind::required_text(config, "secret_access_key")?,
        prefix: kind::text(config, "prefix").unwrap_or(""),
        direct_ttl: direct_ttl(config)?,
    })
}

/// `direct_link_ttl` is validated even while direct downloads are off; configs saved before the
/// fields existed get the defaults.
fn direct_ttl(config: &Map<String, Value>) -> anyhow::Result<Option<Duration>> {
    let seconds = match config.get(DIRECT_LINK_TTL.key) {
        None | Some(Value::Null) => DIRECT_TTL_DEFAULT,
        Some(value) => value.as_u64().filter(|seconds| DIRECT_TTL_RANGE.contains(seconds)).ok_or_else(|| {
            anyhow::anyhow!(
                "{} ({}) must be a whole number of seconds from {} to {}",
                DIRECT_LINK_TTL.label,
                DIRECT_LINK_TTL.key,
                DIRECT_TTL_RANGE.start(),
                DIRECT_TTL_RANGE.end()
            )
        })?,
    };
    let enabled = kind::flag(config, DIRECT_DOWNLOADS.key).unwrap_or(true);
    Ok(enabled.then(|| Duration::from_secs(seconds)))
}

struct S3Store {
    /// Requests with bounded duration (parts up to 64 MiB on slow links, completes, deletes).
    writer: AmazonS3,
    /// Streaming downloads: no total deadline (multi-GB bodies to slow clients), idle read timeout.
    reader: AmazonS3,
    prefix: String,
    direct: Option<Direct>,
}

/// Presigning of direct download links (SigV4 query signing; no request to the bucket).
struct Direct {
    /// Same endpoint, addressing style, bucket and region as the object_store clients.
    bucket: Bucket,
    credentials: Credentials,
    ttl: Duration,
    /// `scheme://host[:port]` of every presigned URL.
    origin: String,
}

impl S3Store {
    fn build(ctx: &BuildCtx, params: S3Params<'_>) -> anyhow::Result<Arc<dyn Backend>> {
        let store_endpoint = params.store_endpoint();
        let base = ClientOptions::new().with_allow_http(store_endpoint.starts_with("http://"));
        let (writer, reader) = if ctx.probe {
            // Connection tests must answer within seconds: one retry, short deadlines.
            let options = base
                .with_connect_timeout(Duration::from_secs(5))
                .with_timeout(Duration::from_secs(15));
            let retry = RetryConfig { max_retries: 1, retry_timeout: Duration::from_secs(8), ..RetryConfig::default() };
            (
                client(&params, &store_endpoint, options.clone(), retry.clone())?,
                client(&params, &store_endpoint, options, retry)?,
            )
        } else {
            let base = base.with_connect_timeout(Duration::from_secs(10));
            let writer = client(
                &params,
                &store_endpoint,
                base.clone().with_timeout(Duration::from_secs(10 * 60)),
                RetryConfig::default(),
            )?;
            let reader = client(
                &params,
                &store_endpoint,
                base.with_timeout_disabled().with_read_timeout(Duration::from_secs(5 * 60)),
                RetryConfig::default(),
            )?;
            (writer, reader)
        };
        let direct = match params.direct_ttl {
            Some(ttl) => Some(Direct::new(&params, ttl)?),
            None => None,
        };
        Ok(Arc::new(Self { writer, reader, prefix: params.prefix.to_owned(), direct }))
    }

    /// Object key `<prefix><id>`, normalized exactly as object_store stores it.
    fn path(&self, id: &str) -> Path {
        Path::from(format!("{}{id}", self.prefix))
    }
}

impl Direct {
    fn new(params: &S3Params<'_>, ttl: Duration) -> anyhow::Result<Self> {
        let style = if params.virtual_hosted { UrlStyle::VirtualHost } else { UrlStyle::Path };
        let bucket = Bucket::new(
            parse_url(&params.endpoint)?,
            style,
            params.bucket.to_owned(),
            params.region.to_owned(),
        )
        .with_context(|| format!("direct download links for bucket \"{}\" at {}", params.bucket, params.endpoint))?;
        let origin = bucket.base_url().origin().ascii_serialization();
        let credentials = Credentials::new(params.access_key_id, params.secret_access_key);
        Ok(Self { bucket, credentials, ttl, origin })
    }
}

/// `Url` without naming the `url` crate (only rusty-s3 depends on it).
fn parse_url<U>(text: &str) -> anyhow::Result<U>
where
    U: FromStr,
    U::Err: std::error::Error + Send + Sync + 'static,
{
    text.parse::<U>().with_context(|| format!("invalid endpoint URL {text}"))
}

/// `inline`/`attachment` with an ASCII `filename=` fallback and an RFC 5987 `filename*=`;
/// control characters are dropped, quotes and backslashes replaced in the fallback.
fn content_disposition(filename: &str, inline: bool) -> String {
    let kind = if inline { "inline" } else { "attachment" };
    let name: String = filename.chars().filter(|c| !c.is_control()).collect();
    let fallback: String = name
        .chars()
        .map(|c| if (c.is_ascii_graphic() || c == ' ') && c != '"' && c != '\\' { c } else { '_' })
        .collect();
    format!("{kind}; filename=\"{fallback}\"; filename*=UTF-8''{}", utf8_percent_encode(&name, ATTR_CHAR))
}

fn client(params: &S3Params<'_>, endpoint: &str, options: ClientOptions, retry: RetryConfig) -> anyhow::Result<AmazonS3> {
    AmazonS3Builder::new()
        .with_endpoint(endpoint)
        .with_bucket_name(params.bucket)
        .with_access_key_id(params.access_key_id)
        .with_secret_access_key(params.secret_access_key)
        .with_region(params.region)
        .with_virtual_hosted_style_request(params.virtual_hosted)
        // Single-object DELETE is core S3; bulk DeleteObjects is not implemented everywhere.
        .with_disable_bulk_delete(true)
        .with_retry(retry)
        .with_client_options(options)
        .build()
        .with_context(|| format!("configuring bucket \"{}\" at {endpoint}", params.bucket))
}

#[async_trait::async_trait]
impl Backend for S3Store {
    async fn begin_upload(&self, id: &str, size: u64) -> AppResult<Option<String>> {
        // `size` is a hint (exact or a lower bound): > 0 means at least one part will follow.
        // S3 rejects multipart uploads without parts; zero-byte objects are a plain PUT on finish.
        if size == 0 {
            return Ok(None);
        }
        let upload_id = self.writer.create_multipart(&self.path(id)).await.map_err(backend_error)?;
        Ok(Some(upload_id))
    }

    async fn put_chunk(&self, id: &str, session: Option<&str>, index: u32, _offset: u64, data: Bytes) -> AppResult<Option<String>> {
        let session = require_session(id, session)?;
        let index = usize::try_from(index).map_err(backend_error)?;
        let part = self
            .writer
            .put_part(&self.path(id), &session.to_owned(), index, PutPayload::from(data))
            .await
            .map_err(backend_error)?;
        Ok(Some(part.content_id))
    }

    async fn finish_upload(&self, id: &str, session: Option<&str>, parts: Vec<Option<String>>) -> AppResult<()> {
        let path = self.path(id);
        let Some(session) = session else {
            if parts.is_empty() {
                self.writer
                    .put_opts(&path, PutPayload::new(), PutOptions::default())
                    .await
                    .map_err(backend_error)?;
                return Ok(());
            }
            return Err(backend_message(format!("missing multipart upload id for {id}")));
        };
        let parts = parts
            .into_iter()
            .enumerate()
            .map(|(index, part)| {
                part.map(|content_id| PartId { content_id })
                    .ok_or_else(|| backend_message(format!("missing part id for chunk {index} of {id}")))
            })
            .collect::<AppResult<Vec<_>>>()?;
        match self.writer.complete_multipart(&path, &session.to_owned(), parts).await {
            Ok(_) => Ok(()),
            // A retried completion: the multipart id is consumed once the object is assembled.
            Err(err @ object_store::Error::NotFound { .. }) => {
                match self.writer.get_opts(&path, GetOptions::new().with_head(true)).await {
                    Ok(_) => Ok(()),
                    Err(_) => Err(backend_error(err)),
                }
            }
            Err(err) => Err(backend_error(err)),
        }
    }

    async fn abort_upload(&self, id: &str, session: Option<&str>) -> AppResult<()> {
        // No session: zero-byte upload, nothing was sent to the bucket.
        let Some(session) = session else {
            return Ok(());
        };
        match self.writer.abort_multipart(&self.path(id), &session.to_owned()).await {
            Ok(()) | Err(object_store::Error::NotFound { .. }) => Ok(()),
            Err(err) => Err(backend_error(err)),
        }
    }

    async fn read(&self, id: &str, range: Option<Range<u64>>) -> AppResult<ByteStream> {
        if let Some(range) = &range {
            if range.start > range.end {
                return Err(backend_message(format!("invalid range {}..{} for {id}", range.start, range.end)));
            }
            // S3 rejects empty ranges.
            if range.start == range.end {
                return Ok(empty_stream());
            }
        }
        let options = GetOptions::new().with_range(range.clone());
        let result = match self.reader.get_opts(&self.path(id), options).await {
            Ok(result) => result,
            Err(object_store::Error::NotFound { .. }) => return Err(AppError::not_found("File data not found")),
            Err(err) => return Err(backend_error(err)),
        };
        if let Some(range) = range
            && result.range != range
        {
            return Err(backend_message(format!(
                "returned bytes {}..{} of {id} for requested range {}..{}",
                result.range.start, result.range.end, range.start, range.end
            )));
        }
        Ok(result.into_stream().map_err(std::io::Error::from).boxed())
    }

    async fn delete(&self, id: &str) -> AppResult<()> {
        let path = self.path(id);
        let mut results = self
            .writer
            .delete_stream(futures_util::stream::once(async move { Ok(path) }).boxed());
        while let Some(result) = results.next().await {
            match result {
                Ok(_) | Err(object_store::Error::NotFound { .. }) => {}
                Err(err) => return Err(backend_error(err)),
            }
        }
        Ok(())
    }

    /// Presigned GET (SigV4 query string) carrying the response headers, since objects are stored
    /// without metadata. Pure computation: no request to the bucket.
    async fn direct_url(&self, id: &str, opts: DirectOpts<'_>) -> AppResult<Option<String>> {
        let Some(direct) = &self.direct else {
            return Ok(None);
        };
        let path = self.path(id);
        let key: &str = path.as_ref();
        let mime: String = opts.mime.chars().filter(|c| !c.is_control()).collect();
        let mut action = direct.bucket.get_object(Some(&direct.credentials), key);
        let query = action.query_mut();
        query.insert("response-content-type", mime);
        query.insert("response-content-disposition", content_disposition(opts.filename, opts.inline));
        Ok(Some(action.sign(direct.ttl).to_string()))
    }

    fn direct_origin(&self) -> Option<String> {
        self.direct.as_ref().map(|direct| direct.origin.clone())
    }
}

fn require_session<'a>(id: &str, session: Option<&'a str>) -> AppResult<&'a str> {
    session.ok_or_else(|| backend_message(format!("missing multipart upload id for {id}")))
}
