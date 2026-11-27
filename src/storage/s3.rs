//! Cloudflare R2 and S3-compatible backends (one implementation, two kinds). Uploads use the
//! low-level multipart API with explicit part indices, so parts may arrive out of order,
//! concurrently, and across restarts (the caller persists the multipart id and every part's ETag).
//! Every client is built with SHA-256 checksums: multipart uploads are created with the checksum
//! algorithm, every part carries `x-amz-checksum-sha256`, and the bucket verifies it on arrival.
//! Calls object_store does not offer (presigned parts, ListParts with checksums, HeadObject in
//! checksum mode, bucket CORS) are signed with rusty-s3 and sent through object_store's HTTP client.

use std::ops::Range;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use axum::http::{HeaderMap, Method, Request, StatusCode};
use bytes::Bytes;
use futures_util::{StreamExt, TryStreamExt};
use object_store::aws::{AmazonS3, AmazonS3Builder, Checksum};
use object_store::client::{HttpClient, HttpConnector, HttpRequestBody, ReqwestConnector};
use object_store::multipart::{MultipartStore, PartId};
use object_store::path::Path;
use object_store::{ClientOptions, GetOptions, ObjectStore, PutOptions, PutPayload, RetryConfig};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use rusty_s3::{Bucket, Credentials, S3Action, UrlStyle};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use super::kind::{self, Field, FieldKind, Kind};
use super::{
    Backend, BuildCtx, ByteStream, CorsApply, CorsCheck, DirectOpts, FinishedPart, ObjectChecksum, PartInfo, PresignedPart,
    backend_error, backend_message, cors, empty_stream, wire,
};
use crate::error::{AppError, AppResult};

/// Lifetime of presigned part upload URLs.
const PART_URL_SECONDS: u64 = 3600;
/// Lifetime of the presigned URLs the server itself sends right away (ListParts, HeadObject, CORS).
const SIGNED_REQUEST_TTL: Duration = Duration::from_secs(300);
const CHECKSUM_HEADER: &str = "x-amz-checksum-sha256";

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

const DIRECT_UPLOADS: Field = Field {
    key: "direct_uploads",
    label: "Let browsers upload straight to the bucket",
    kind: FieldKind::Bool,
    required: false,
    default: Some("true"),
    placeholder: "",
    help: "Needs a CORS rule on the bucket; Test connection checks it and Apply CORS rule can set it.",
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
        DIRECT_UPLOADS,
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
        DIRECT_UPLOADS,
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
    /// Browsers may upload parts straight to the bucket (presigned UploadPart).
    direct_uploads: bool,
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
        direct_uploads: kind::flag(config, DIRECT_UPLOADS.key).unwrap_or(true),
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
        direct_uploads: kind::flag(config, DIRECT_UPLOADS.key).unwrap_or(true),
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
    /// Sends the rusty-s3-signed requests (same client options as `writer`).
    http: HttpClient,
    signer: Signer,
    prefix: String,
    /// Lifetime of direct download links; None = downloads are streamed through the server.
    download_ttl: Option<Duration>,
    direct_uploads: bool,
}

/// SigV4 query signing (no request to the bucket) for the same endpoint, addressing style,
/// bucket and region as the object_store clients.
struct Signer {
    bucket: Bucket,
    credentials: Credentials,
    /// `scheme://host[:port]` of every presigned URL.
    origin: String,
}

/// A bucket answer to a signed request.
struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    body: String,
}

impl Reply {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|value| value.to_str().ok()).map(str::trim)
    }

    /// Admin-facing error with the S3 error code and message of the body.
    fn failure(&self, action: &str) -> AppError {
        let code = wire::text(&self.body, "Code").map(|code| format!(" {code}")).unwrap_or_default();
        let message = wire::text(&self.body, "Message").map(|message| format!(": {message}")).unwrap_or_default();
        backend_message(format!("{action} failed: HTTP {}{code}{message}", self.status.as_u16()))
    }
}

impl S3Store {
    fn build(ctx: &BuildCtx, params: S3Params<'_>) -> anyhow::Result<Arc<dyn Backend>> {
        let store_endpoint = params.store_endpoint();
        let base = ClientOptions::new().with_allow_http(store_endpoint.starts_with("http://"));
        let (writer_options, reader_options, retry) = if ctx.probe {
            // Connection tests must answer within seconds: one retry, short deadlines.
            let options = base
                .with_connect_timeout(Duration::from_secs(5))
                .with_timeout(Duration::from_secs(15));
            let retry = RetryConfig { max_retries: 1, retry_timeout: Duration::from_secs(8), ..RetryConfig::default() };
            (options.clone(), options, retry)
        } else {
            let base = base.with_connect_timeout(Duration::from_secs(10));
            (
                base.clone().with_timeout(Duration::from_secs(10 * 60)),
                base.with_timeout_disabled().with_read_timeout(Duration::from_secs(5 * 60)),
                RetryConfig::default(),
            )
        };
        let http = ReqwestConnector::default()
            .connect(&writer_options)
            .with_context(|| format!("HTTP client for bucket \"{}\"", params.bucket))?;
        let writer = client(&params, &store_endpoint, writer_options, retry.clone())?;
        let reader = client(&params, &store_endpoint, reader_options, retry)?;
        let signer = Signer::new(&params)?;
        Ok(Arc::new(Self {
            writer,
            reader,
            http,
            signer,
            prefix: params.prefix.to_owned(),
            download_ttl: params.direct_ttl,
            direct_uploads: params.direct_uploads,
        }))
    }

    /// Object key `<prefix><id>`, normalized exactly as object_store stores it.
    fn path(&self, id: &str) -> Path {
        Path::from(format!("{}{id}", self.prefix))
    }

    /// Presigned UploadPart URL binding `Content-Length` and the part's SHA-256.
    fn part_url(&self, key: &str, session: &str, index: u32, len: u64, checksum: &str) -> AppResult<String> {
        let part_number = index
            .checked_add(1)
            .and_then(|number| u16::try_from(number).ok())
            .ok_or_else(|| backend_message(format!("chunk index {index} exceeds the S3 part number limit")))?;
        let mut action = self.signer.bucket.upload_part(Some(&self.signer.credentials), key, part_number, session);
        let headers = action.headers_mut();
        headers.insert("content-length", len.to_string());
        headers.insert(CHECKSUM_HEADER, checksum.to_owned());
        Ok(action.sign(Duration::from_secs(PART_URL_SECONDS)).to_string())
    }

    /// Sends a request whose URL is already signed; `headers` must include every signed header.
    async fn send(&self, method: Method, url: &str, headers: &[(&str, &str)], body: Option<String>) -> AppResult<Reply> {
        let mut request = Request::builder().method(method).uri(url);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let body = body.map(HttpRequestBody::from).unwrap_or_else(HttpRequestBody::empty);
        let request = request.body(body).map_err(backend_error)?;
        let (parts, body) = self.http.execute(request).await.map_err(backend_error)?.into_parts();
        let body = body.bytes().await.map_err(backend_error)?;
        Ok(Reply { status: parts.status, headers: parts.headers, body: String::from_utf8_lossy(&body).into_owned() })
    }

    /// Reads the bucket's CORS rules and adds `rule` unless one already allows `origin`.
    async fn ensure_cors_rule(&self, origin: &str, rule: cors::Rule) -> AppResult<()> {
        let get_url = {
            let mut action = self.signer.bucket.get_object(Some(&self.signer.credentials), "");
            action.query_mut().insert("cors", "");
            action.sign(SIGNED_REQUEST_TTL).to_string()
        };
        let reply = self.send(Method::GET, &get_url, &[], None).await?;
        let mut rules = if reply.status.is_success() {
            cors::parse_configuration(&reply.body)
        } else if reply.status == StatusCode::NOT_FOUND && wire::text(&reply.body, "Code").as_deref() != Some("NoSuchBucket") {
            // NoSuchCORSConfiguration: no rules yet.
            Vec::new()
        } else {
            return Err(reply.failure("GetBucketCors"));
        };
        if rules.iter().any(|existing| existing.allows_uploads_from(origin)) {
            return Ok(());
        }
        rules.push(rule);
        let body = cors::configuration_xml(&rules);
        let digest: [u8; 32] = Sha256::digest(body.as_bytes()).into();
        let checksum = wire::base64_encode(&digest);
        let put_url = {
            let mut action = self.signer.bucket.put_object(Some(&self.signer.credentials), "");
            action.query_mut().insert("cors", "");
            let headers = action.headers_mut();
            headers.insert(CHECKSUM_HEADER, checksum.clone());
            headers.insert("x-amz-sdk-checksum-algorithm", "SHA256");
            action.sign(SIGNED_REQUEST_TTL).to_string()
        };
        let headers = [
            (CHECKSUM_HEADER, checksum.as_str()),
            ("x-amz-sdk-checksum-algorithm", "SHA256"),
            ("content-type", "application/xml"),
        ];
        let reply = self.send(Method::PUT, &put_url, &headers, Some(body)).await?;
        if !reply.status.is_success() {
            return Err(reply.failure("PutBucketCors"));
        }
        Ok(())
    }
}

impl Signer {
    fn new(params: &S3Params<'_>) -> anyhow::Result<Self> {
        let style = if params.virtual_hosted { UrlStyle::VirtualHost } else { UrlStyle::Path };
        let bucket = Bucket::new(
            parse_url(&params.endpoint)?,
            style,
            params.bucket.to_owned(),
            params.region.to_owned(),
        )
        .with_context(|| format!("request signing for bucket \"{}\" at {}", params.bucket, params.endpoint))?;
        let origin = bucket.base_url().origin().ascii_serialization();
        let credentials = Credentials::new(params.access_key_id, params.secret_access_key);
        Ok(Self { bucket, credentials, origin })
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
        // CreateMultipartUpload announces SHA256, every part and PutObject carry x-amz-checksum-sha256.
        .with_checksum_algorithm(Checksum::SHA256)
        // Single-object DELETE is core S3; bulk DeleteObjects is not implemented everywhere.
        .with_disable_bulk_delete(true)
        .with_retry(retry)
        .with_client_options(options)
        .build()
        .with_context(|| format!("configuring bucket \"{}\" at {endpoint}", params.bucket))
}

/// ETag and SHA-256 (base64) of an object_store part id: with checksums enabled it is the XML
/// `<PartMetadata><e_tag>…</e_tag><checksum_sha256>…</checksum_sha256></PartMetadata>`, else the bare ETag.
fn part_metadata(part_id: &str) -> (String, Option<String>) {
    if part_id.trim_start().starts_with('<') {
        (wire::text(part_id, "e_tag").unwrap_or_default(), wire::text(part_id, "checksum_sha256"))
    } else {
        (part_id.to_owned(), None)
    }
}

/// The part id `complete_multipart` expects: object_store parses this XML back into the part's
/// ETag and ChecksumSHA256 (a bare ETag when the part has no checksum).
fn complete_part_id(etag: &str, checksum: Option<&str>) -> String {
    match checksum {
        Some(checksum) => format!(
            "<PartMetadata>{}{}</PartMetadata>",
            wire::element("e_tag", etag),
            wire::element("checksum_sha256", checksum)
        ),
        None => etag.to_owned(),
    }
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

    /// Relayed part: object_store sends it with `x-amz-checksum-sha256` of the bytes; when the
    /// caller's digest is known and the bucket echoes its checksum, both must agree. Returns the ETag.
    async fn put_chunk(
        &self,
        id: &str,
        session: Option<&str>,
        index: u32,
        _offset: u64,
        data: Bytes,
        sha256: Option<[u8; 32]>,
    ) -> AppResult<Option<String>> {
        let session = require_session(id, session)?;
        let part_idx = usize::try_from(index).map_err(backend_error)?;
        let part = self
            .writer
            .put_part(&self.path(id), &session.to_owned(), part_idx, PutPayload::from(data))
            .await
            .map_err(backend_error)?;
        let (etag, reported) = part_metadata(&part.content_id);
        if let (Some(expected), Some(reported)) = (sha256, reported.as_deref())
            && wire::base64_digest(reported) != Some(expected)
        {
            return Err(backend_message(format!(
                "bucket stored part {} of {id} with SHA-256 {reported}, expected {}",
                index + 1,
                wire::base64_encode(&expected)
            )));
        }
        Ok(Some(etag))
    }

    async fn finish_upload(&self, id: &str, session: Option<&str>, parts: Vec<FinishedPart>) -> AppResult<Option<String>> {
        let path = self.path(id);
        let Some(session) = session else {
            if parts.is_empty() {
                // Zero-byte object: PutObject with the full-object SHA-256 of the empty input.
                self.writer
                    .put_opts(&path, PutPayload::new(), PutOptions::default())
                    .await
                    .map_err(backend_error)?;
                return Ok(None);
            }
            return Err(backend_message(format!("missing multipart upload id for {id}")));
        };
        let parts = parts
            .into_iter()
            .enumerate()
            .map(|(index, part)| {
                let part_id = part
                    .part_id
                    .ok_or_else(|| backend_message(format!("missing part id for chunk {index} of {id}")))?;
                let (etag, stored_checksum) = part_metadata(&part_id);
                let checksum = part.sha256.map(|digest| wire::base64_encode(&digest)).or(stored_checksum);
                Ok(PartId { content_id: complete_part_id(&etag, checksum.as_deref()) })
            })
            .collect::<AppResult<Vec<_>>>()?;
        match self.writer.complete_multipart(&path, &session.to_owned(), parts).await {
            // object_store does not expose the checksum of the completion answer.
            Ok(_) => Ok(None),
            // A retried completion: the multipart id is consumed once the object is assembled.
            Err(err @ object_store::Error::NotFound { .. }) => {
                match self.writer.get_opts(&path, GetOptions::new().with_head(true)).await {
                    Ok(_) => Ok(None),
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
        let Some(ttl) = self.download_ttl else {
            return Ok(None);
        };
        let path = self.path(id);
        let key: &str = path.as_ref();
        let mime: String = opts.mime.chars().filter(|c| !c.is_control()).collect();
        let mut action = self.signer.bucket.get_object(Some(&self.signer.credentials), key);
        let query = action.query_mut();
        query.insert("response-content-type", mime);
        query.insert("response-content-disposition", content_disposition(opts.filename, opts.inline));
        Ok(Some(action.sign(ttl).to_string()))
    }

    /// Direct downloads and direct uploads both talk to the bucket origin.
    fn direct_origin(&self) -> Option<String> {
        (self.download_ttl.is_some() || self.direct_uploads).then(|| self.signer.origin.clone())
    }

    fn bucket_checksums(&self) -> bool {
        true
    }

    fn direct_uploads(&self) -> bool {
        self.direct_uploads
    }

    /// Signs exactly the headers object_store sends on a relayed UploadPart (`x-amz-checksum-sha256`)
    /// plus `Content-Length`, so presigned and relayed parts mix in one session.
    async fn presign_part(
        &self,
        id: &str,
        session: &str,
        index: u32,
        len: u64,
        sha256: &[u8; 32],
    ) -> AppResult<Option<PresignedPart>> {
        if !self.direct_uploads {
            return Ok(None);
        }
        let checksum = wire::base64_encode(sha256);
        let path = self.path(id);
        let url = self.part_url(path.as_ref(), session, index, len, &checksum)?;
        let lifetime = i64::try_from(PART_URL_SECONDS).unwrap_or(i64::MAX);
        Ok(Some(PresignedPart {
            url,
            headers: vec![(CHECKSUM_HEADER.to_owned(), checksum)],
            expires_at: crate::util::now().saturating_add(lifetime),
        }))
    }

    async fn list_parts(&self, id: &str, session: &str) -> AppResult<Vec<PartInfo>> {
        let path = self.path(id);
        let key: &str = path.as_ref();
        let mut parts = Vec::new();
        let mut marker: Option<u16> = None;
        loop {
            let url = {
                let mut action = self.signer.bucket.list_parts(Some(&self.signer.credentials), key, session);
                action.set_max_parts(1000);
                if let Some(marker) = marker {
                    action.set_part_number_marker(marker);
                }
                action.sign(SIGNED_REQUEST_TTL).to_string()
            };
            let reply = self.send(Method::GET, &url, &[], None).await?;
            if reply.status == StatusCode::NOT_FOUND {
                return Err(AppError::not_found("Upload session not found in the bucket"));
            }
            if !reply.status.is_success() {
                return Err(reply.failure("ListParts"));
            }
            for block in wire::blocks(&reply.body, "Part") {
                let number = wire::text(block, "PartNumber")
                    .and_then(|number| number.parse::<u32>().ok())
                    .filter(|number| *number >= 1)
                    .ok_or_else(|| backend_message("ListParts: part without a valid PartNumber"))?;
                let size = wire::text(block, "Size")
                    .and_then(|size| size.parse::<u64>().ok())
                    .ok_or_else(|| backend_message(format!("ListParts: part {number} without a valid Size")))?;
                parts.push(PartInfo {
                    index: number - 1,
                    size,
                    etag: wire::text(block, "ETag").unwrap_or_default(),
                    sha256: wire::text(block, "ChecksumSHA256").and_then(|checksum| wire::base64_digest(&checksum)),
                });
            }
            if wire::text(&reply.body, "IsTruncated").as_deref() != Some("true") {
                break;
            }
            let next = wire::text(&reply.body, "NextPartNumberMarker")
                .and_then(|next| next.parse::<u16>().ok())
                .filter(|next| *next > 0 && marker.is_none_or(|previous| *next > previous))
                .ok_or_else(|| backend_message("ListParts: truncated listing without a usable NextPartNumberMarker"))?;
            marker = Some(next);
        }
        parts.sort_by_key(|part| part.index);
        Ok(parts)
    }

    async fn object_checksum(&self, id: &str) -> AppResult<ObjectChecksum> {
        let path = self.path(id);
        let url = {
            let mut action = self.signer.bucket.head_object(Some(&self.signer.credentials), path.as_ref());
            action.headers_mut().insert("x-amz-checksum-mode", "ENABLED");
            action.sign(SIGNED_REQUEST_TTL).to_string()
        };
        let reply = self.send(Method::HEAD, &url, &[("x-amz-checksum-mode", "ENABLED")], None).await?;
        if reply.status == StatusCode::NOT_FOUND {
            return Err(AppError::not_found("File data not found"));
        }
        if !reply.status.is_success() {
            return Err(reply.failure("HeadObject"));
        }
        let size = reply
            .header("content-length")
            .and_then(|length| length.parse::<u64>().ok())
            .ok_or_else(|| backend_message("HeadObject: answer without Content-Length"))?;
        Ok(ObjectChecksum { size, composite_sha256: reply.header(CHECKSUM_HEADER).map(str::to_owned) })
    }

    /// Preflight for a presigned part upload from `origin` (S3 answers preflights from the bucket's
    /// CORS rules alone, so the upload id need not exist).
    async fn check_cors(&self, origin: &str) -> CorsCheck {
        if !self.direct_uploads {
            return CorsCheck::not_applicable();
        }
        let empty_digest: [u8; 32] = Sha256::digest(b"").into();
        let path = self.path("cors-check");
        let url = match self.part_url(path.as_ref(), "cors-check", 0, 0, &wire::base64_encode(&empty_digest)) {
            Ok(url) => url,
            Err(err) => return CorsCheck { status: "unknown", detail: Some(err.message) },
        };
        let requested_headers = cors::PREFLIGHT_HEADERS.join(",");
        let headers = [
            ("origin", origin),
            ("access-control-request-method", "PUT"),
            ("access-control-request-headers", requested_headers.as_str()),
        ];
        match self.send(Method::OPTIONS, &url, &headers, None).await {
            Ok(reply) => cors::evaluate_preflight(origin, reply.status, &reply.headers, &reply.body),
            Err(err) => CorsCheck { status: "unknown", detail: Some(err.message) },
        }
    }

    async fn apply_cors(&self, origin: &str) -> Option<CorsApply> {
        if !self.direct_uploads {
            return None;
        }
        let rule = cors::Rule::for_origin(origin);
        let rule_json = rule.to_json();
        Some(match self.ensure_cors_rule(origin, rule).await {
            Ok(()) => CorsApply { applied: true, rule: rule_json, error: None },
            Err(err) => CorsApply { applied: false, rule: rule_json, error: Some(err.message) },
        })
    }
}

fn require_session<'a>(id: &str, session: Option<&'a str>) -> AppResult<&'a str> {
    session.ok_or_else(|| backend_message(format!("missing multipart upload id for {id}")))
}
