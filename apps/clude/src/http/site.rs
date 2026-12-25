//! The pages: the website, and the app. `web/build.mjs` makes them, `build.rs` packs them in.

use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::Path,
    sync::{Arc, OnceLock},
};

use axum::{
    body::Body,
    extract::State,
    http::{
        HeaderMap, HeaderName, HeaderValue, StatusCode, Uri,
        header::{
            ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_SECURITY_POLICY, CONTENT_TYPE, ETAG, IF_NONE_MATCH, LOCATION, VARY,
        },
    },
    response::{IntoResponse, Response},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use brotli::CompressorWriter;
use bytes::Bytes;
use flate2::{Compression, write::GzEncoder};
use sha2::{Digest, Sha256};

use super::Shared;
use crate::{config::Config, error::ApiError};

include!(concat!(env!("OUT_DIR"), "/pages.rs"));

/// What the builder of the pages writes, because it does not know where they will be.
const SITE: &str = "https://clude.io";
const HELP: &str = "support@example.invalid";
const COMPANY: &str = "Example Company";

/// Pages of the old website, and where people find the same now. Anything below them goes there too.
const MOVED: &[(&str, &str)] = &[
    ("/chat", "/app"),
    ("/dashboard", "/app"),
    ("/dashboard-new", "/app"),
    ("/register", "/app"),
    ("/setup", "/app/connect"),
    ("/install", "/app/connect"),
    ("/agents", "/app/connect"),
    ("/memory-api/docs.md", "/docs.md"),
    ("/memory-api", "/docs"),
    ("/llms-full.txt", "/docs.md"),
    ("/agents.md", "/docs.md"),
    ("/venice", "/privacy"),
];

/// Addresses for programs. They get an answer they can read.
const FOR_PROGRAMS: &[&str] = &["/api", "/mcp", "/internal", "/webhook", "/.well-known", "/oauth"];

pub struct Site(HashMap<String, File>);

struct File {
    content: Bytes,
    /// Missing where that does not help, as with pictures.
    small: Option<Small>,
    kind: &'static str,
    /// A fingerprint. With it a browser asks whether its copy is still good.
    tag: String,
    /// What the page may load and run.
    policy: Option<HeaderValue>,
}

/// The same content made small. That was done when the pages were built. Where the text had to be adapted to
/// this server, it is done once, for the first visitor.
#[derive(Default)]
struct Small {
    brotli: OnceLock<Bytes>,
    gzip: OnceLock<Bytes>,
}

impl Small {
    fn brotli(&self, content: &[u8]) -> &Bytes {
        self.brotli.get_or_init(|| {
            let mut writer = CompressorWriter::new(Vec::new(), 4_096, 9, 22);
            writer.write_all(content).expect("there is memory");
            writer.into_inner().into()
        })
    }

    fn gzip(&self, content: &[u8]) -> &Bytes {
        self.gzip.get_or_init(|| {
            let mut writer = GzEncoder::new(Vec::new(), Compression::best());
            writer.write_all(content).and_then(|()| writer.finish()).expect("there is memory").into()
        })
    }
}

impl Site {
    /// The pages that were built in, or those in `CLUDE_WEB_DIR`.
    pub fn new(config: &Config) -> Result<Self, String> {
        let mut found: HashMap<String, Bytes> = match &config.web_dir {
            Some(folder) => read(Path::new(folder), "").map_err(|e| format!("CLUDE_WEB_DIR: {e}"))?.into_iter().collect(),
            None => BUILT_IN.iter().map(|(name, content)| ((*name).to_owned(), Bytes::from_static(content))).collect(),
        };
        let names: Vec<String> = found.keys().filter(|name| !name.ends_with(".br") && !name.ends_with(".gz")).cloned().collect();
        let mut files = HashMap::new();
        for name in names {
            let Some(mut content) = found.remove(&name) else { continue };
            let made = (found.remove(&format!("{name}.br")), found.remove(&format!("{name}.gz")));
            let mut small = made.0.zip(made.1).map(|(brotli, gzip)| Small { brotli: brotli.into(), gzip: gzip.into() });
            let mut allowed = None;
            if [".html", ".md", ".txt", ".xml"].iter().any(|end| name.ends_with(end)) {
                let before = String::from_utf8(content.to_vec()).map_err(|e| format!("{name}: {e}"))?;
                let text = adapted(&before, config);
                if name.ends_with(".html") {
                    allowed = Some(HeaderValue::try_from(policy(&name, &text, config)).map_err(|e| format!("{name}: {e}"))?);
                }
                if text != before {
                    (content, small) = (text.into(), small.map(|_| Small::default()));
                }
            }
            let tag = format!("\"{}\"", &crate::secrets::hex(&Sha256::digest(&content))[..20]);
            files.insert(name.clone(), File { kind: kind(&name), policy: allowed, content, small, tag });
        }
        Ok(Self(files))
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

fn read(folder: &Path, inside: &str) -> std::io::Result<Vec<(String, Bytes)>> {
    let mut files = Vec::new();
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        let name = format!("{inside}{}", entry.file_name().to_string_lossy());
        if entry.file_type()?.is_dir() {
            files.extend(read(&entry.path(), &format!("{name}/"))?);
        } else {
            files.push((name, fs::read(entry.path())?.into()));
        }
    }
    Ok(files)
}

fn adapted(text: &str, config: &Config) -> String {
    let mut text = if config.site == SITE { text.to_owned() } else { text.replace(SITE, &config.site) };
    let (help, company) = (config.support_email.as_deref(), config.company.as_deref());
    for (name, shown) in [("help", help.is_some()), ("company", company.is_some()), ("no-company", company.is_none())] {
        text = only_if(&text, name, shown);
    }
    let company = company.unwrap_or_default().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    text.replace(HELP, help.unwrap_or_default()).replace(COMPANY, &company)
}

/// What stands between `<!--name-->` and `<!--/name-->` depends on a setting.
fn only_if(text: &str, name: &str, shown: bool) -> String {
    let (begin, end) = (format!("<!--{name}-->"), format!("<!--/{name}-->"));
    let (mut kept, mut rest) = (String::with_capacity(text.len()), text);
    while let Some((before, after)) = rest.split_once(&begin) {
        let (inside, after) = after.split_once(&end).unwrap_or((after, ""));
        kept += before;
        kept += if shown { inside } else { "" };
        rest = after;
    }
    kept + rest
}

/// Pages run only what is ours, so that nothing somebody smuggles into a text can do anything.
fn policy(name: &str, html: &str, config: &Config) -> String {
    let own: String = html
        .split("<script>")
        .skip(1)
        .filter_map(|part| part.split_once("</script>"))
        .map(|(script, _)| format!(" 'sha256-{}'", STANDARD.encode(Sha256::digest(script))))
        .collect();
    let every = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; manifest-src 'self'; font-src 'self'";
    if name != "app.html" {
        return format!("{every}; form-action 'self'; img-src 'self'; style-src 'self'; script-src 'self'{own}");
    }
    // Signing in: Privy itself or its address below our own domain, and the services that check for robots.
    const TURNSTILE: &str = "https://challenges.cloudflare.com";
    const HCAPTCHA: &str = "https://hcaptcha.com https://*.hcaptcha.com";
    let privy = config.privy.as_ref().and_then(|it| reqwest::Url::parse(&it.url).ok()).map(|url| url.origin().ascii_serialization());
    let privy = privy.unwrap_or_default();
    let below = config.site.strip_prefix("https://").map(|host| format!("https://*.{host}")).unwrap_or_default();
    format!(
        "{every}; form-action 'none'; img-src 'self' blob: data:; style-src 'self' {HCAPTCHA}; \
         script-src 'self'{own} {TURNSTILE} {HCAPTCHA}; frame-src {TURNSTILE} {HCAPTCHA}; connect-src 'self' {privy} {below} {HCAPTCHA}"
    )
}

fn kind(name: &str) -> &'static str {
    match name.rsplit_once('.').map_or("", |(_, end)| end) {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "xml" => "application/xml",
        "json" => "application/json",
        "webmanifest" => "application/manifest+json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

/// Whether `path` is `parent` or lies below it.
fn within(path: &str, parent: &str) -> bool {
    path.strip_prefix(parent).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// Every address that nobody else has answered.
pub async fn page(State(app): State<Shared>, uri: Uri, headers: HeaderMap) -> Response {
    let path = uri.path();
    if FOR_PROGRAMS.iter().any(|parent| within(path, parent)) {
        return nothing().await.into_response();
    }
    if let Some((_, to)) = MOVED.iter().find(|(from, _)| within(path, from)) {
        return leads_to(to);
    }
    // One address for every page, not three.
    let short = path.strip_suffix("index.html").or_else(|| path.strip_suffix(".html")).unwrap_or(path);
    let short = if short.len() > 1 { short.trim_end_matches('/') } else { short };
    // Browsers read "//host" and "/\\host" as the address of another site.
    if short != path && short.starts_with('/') && !short[1..].starts_with(['/', '\\']) {
        return leads_to(short);
    }

    // While somebody works on the pages, they are read anew each time.
    let site = match app.config.web_dir {
        Some(_) => Site::new(&app.config).map(Arc::new).unwrap_or_else(|_| app.site.clone()),
        None => app.site.clone(),
    };
    let files = &site.0;
    let name = &path[1..];
    let (status, file) = if within(path, "/app") {
        (StatusCode::OK, files.get("app.html"))
    } else if path == "/" {
        (StatusCode::OK, files.get("index.html"))
    } else {
        let found = files.get(name).or_else(|| files.get(&format!("{name}.html"))).filter(|_| name != "not-found");
        found.map_or_else(|| (StatusCode::NOT_FOUND, files.get("not-found.html")), |file| (StatusCode::OK, Some(file)))
    };
    let Some(file) = file else { return nothing().await.into_response() };

    let mut response = Response::builder().header(CONTENT_TYPE, file.kind).header(ETAG, format!("W/{}", file.tag));
    if let Some(policy) = &file.policy {
        response = response.header(CONTENT_SECURITY_POLICY, policy);
    }
    response = if name.starts_with("assets/") && status == StatusCode::OK {
        // Their names change with their content.
        response.header(CACHE_CONTROL, "public, max-age=31536000, immutable")
    } else if file.policy.is_none() {
        response.header(CACHE_CONTROL, "public, max-age=3600")
    } else {
        response.header(CACHE_CONTROL, "public, max-age=0, must-revalidate")
    };
    // Vercel keeps a copy near the visitors and throws it away with the next release.
    response = response.header(ON_VERCEL, "max-age=31536000");
    let known = headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok());
    if status == StatusCode::OK && known.is_some_and(|tags| tags.split(',').any(|tag| tag.trim().trim_start_matches("W/") == file.tag)) {
        return finished(response.status(StatusCode::NOT_MODIFIED).body(Body::empty()));
    }
    let takes = |what: &str| {
        let all = headers.get_all(ACCEPT_ENCODING).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(','));
        all.map(|part| part.split(';').map(str::trim)).any(|mut part| part.next() == Some(what) && part.next() != Some("q=0"))
    };
    let (packed, content) = match &file.small {
        Some(small) if takes("br") => (Some("br"), small.brotli(&file.content)),
        Some(small) if takes("gzip") => (Some("gzip"), small.gzip(&file.content)),
        _ => (None, &file.content),
    };
    if file.small.is_some() {
        response = response.header(VARY, "accept-encoding");
    }
    if let Some(packed) = packed {
        response = response.header(CONTENT_ENCODING, packed);
    }
    finished(response.status(status).body(Body::from(content.clone())))
}

const ON_VERCEL: HeaderName = HeaderName::from_static("vercel-cdn-cache-control");

fn finished(response: axum::http::Result<Response>) -> Response {
    response.unwrap_or_else(|_| ApiError::internal().into_response())
}

/// Not "for good": browsers would remember that even if we changed our mind.
fn leads_to(to: &str) -> Response {
    match HeaderValue::from_str(to) {
        Ok(to) => (StatusCode::TEMPORARY_REDIRECT, [(LOCATION, to)]).into_response(),
        Err(_) => ApiError::not_found("There is nothing at this address").into_response(),
    }
}

pub async fn nothing() -> ApiError {
    ApiError::not_found("There is nothing at this address")
}
