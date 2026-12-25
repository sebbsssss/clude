//! Apps that people connect to their own memory, such as Claude, ChatGPT or Cursor. An app says who
//! it is, the person allows it, and the app gets tokens (OAuth 2.1). Nobody ever types in a key.
//!
//! An app says who it is in one of two ways: it registers and gets an id from us, or its id is an
//! https address where it describes itself.

use std::{
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use reqwest::{
    Url,
    dns::{Addrs, Name, Resolve, Resolving},
    redirect::Policy,
};
use serde::Deserialize;
use uuid::Uuid;

use crate::{db::Db, error::Result, memory::text::one_line, params, secrets};

pub const READ: &str = "memory:read";
pub const WRITE: &str = "memory:write";
/// How long an access token works. The database says the same, see `give_tokens`.
pub const ACCESS_SECONDS: u32 = 3_600;
const ACCESS_PREFIX: &str = "clude_at_";
const REFRESH_PREFIX: &str = "clude_rt_";
/// A description is read again after a day.
const DESCRIPTION_LASTS: &str = "1 day";
const MAX_DESCRIPTION: usize = 64 * 1024;
const MAX_ADDRESSES: usize = 20;

/// An app that could be connected.
#[derive(Clone, Debug)]
pub struct Client {
    pub id: String,
    pub name: String,
    pub redirect_uris: Vec<String>,
}

pub struct Tokens {
    pub access: String,
    pub refresh: String,
    pub scope: String,
}

/// What an app says about itself at its address or when it registers.
#[derive(Deserialize)]
pub struct Description {
    pub client_id: Option<String>,
    pub client_name: Option<String>,
    #[serde(default)]
    pub redirect_uris: Vec<String>,
}

pub struct Apps {
    db: Db,
    http: reqwest::Client,
    /// This program runs on somebody's own computer. Then apps on the same computer are fine, too.
    at_home: bool,
}

impl Apps {
    pub fn new(db: Db, at_home: bool) -> std::result::Result<Self, String> {
        // It asks addresses that strangers have named. So: no detours, nothing inside our own network,
        // not for long.
        let mut http = reqwest::Client::builder().user_agent("clude").redirect(Policy::none()).timeout(Duration::from_secs(5));
        if !at_home {
            http = http.https_only(true).no_proxy().dns_resolver(Arc::new(PublicOnly));
        }
        Ok(Self { db, http: http.build().map_err(|e| e.to_string())?, at_home })
    }

    // ── Who an app is ────────────────────────────────────────────────────────────────────────────

    /// Err says what is wrong with the description.
    pub async fn register(&self, description: Description) -> Result<std::result::Result<Client, &'static str>> {
        if let Err(problem) = check_addresses(&description.redirect_uris) {
            return Ok(Err(problem));
        }
        let client = Client {
            id: format!("app_{}", secrets::random(24)),
            name: app_name(description.client_name),
            redirect_uris: description.redirect_uris,
        };
        self.db
            .rows(
                "INSERT INTO clude.oauth_clients (id, name, redirect_uris) VALUES ($1, $2, $3)",
                params![client.id, client.name, client.redirect_uris],
            )
            .await?;
        Ok(Ok(client))
    }

    pub async fn client(&self, id: &str) -> Result<Option<Client>> {
        let sql =
            format!("SELECT name, redirect_uris, read_at < now() - interval '{DESCRIPTION_LASTS}' FROM clude.oauth_clients WHERE id = $1");
        let known = self.db.row(&sql, params![id]).await?;
        let old = known.as_ref().is_none_or(|row| row.get::<_, Option<bool>>(2) == Some(true));
        let known = known.map(|row| Client { id: id.to_owned(), name: row.get(0), redirect_uris: row.get(1) });
        match self.address_of(id).filter(|_| old) {
            Some(address) => Ok(self.read_description(id, address).await?.or(known)),
            None => Ok(known),
        }
    }

    /// The address where an app describes itself, if its id is one we may ask.
    fn address_of(&self, id: &str) -> Option<Url> {
        let url = Url::parse(id).ok()?;
        let plain = url.as_str() == id && id.len() <= 500 && url.path() != "/" && url.fragment().is_none();
        let public = url.scheme() == "https" && url.domain().is_some_and(|name| name.contains('.'));
        let fine = plain && url.username().is_empty() && url.password().is_none() && (public || self.at_home && is_loopback(&url));
        fine.then_some(url)
    }

    async fn read_description(&self, id: &str, address: Url) -> Result<Option<Client>> {
        let description = match self.ask(address).await {
            Ok(description) => description,
            Err(reason) => {
                tracing::warn!(app = id, reason, "an app's description could not be read");
                return Ok(None);
            }
        };
        if description.client_id.as_deref() != Some(id) {
            tracing::warn!(app = id, "the description belongs to another app");
            return Ok(None);
        }
        if let Err(problem) = check_addresses(&description.redirect_uris) {
            tracing::warn!(app = id, problem, "an app's description cannot be used");
            return Ok(None);
        }
        let client = Client { id: id.to_owned(), name: app_name(description.client_name), redirect_uris: description.redirect_uris };
        self.db
            .rows(
                "INSERT INTO clude.oauth_clients (id, name, redirect_uris, read_at) VALUES ($1, $2, $3, now())
                 ON CONFLICT (id) DO UPDATE
                 SET name = excluded.name, redirect_uris = excluded.redirect_uris, read_at = excluded.read_at",
                params![client.id, client.name, client.redirect_uris],
            )
            .await?;
        Ok(Some(client))
    }

    async fn ask(&self, address: Url) -> std::result::Result<Description, String> {
        let answer = self.http.get(address).header("accept", "application/json").send().await;
        let mut answer = answer.map_err(|e| e.without_url().to_string())?;
        if answer.status() != 200 {
            return Err(format!("status {}", answer.status()));
        }
        let mut bytes = Vec::new();
        while let Some(piece) = answer.chunk().await.map_err(|e| e.without_url().to_string())? {
            bytes.extend_from_slice(&piece);
            if bytes.len() > MAX_DESCRIPTION {
                return Err("too long".into());
            }
        }
        serde_json::from_slice(&bytes).map_err(|e| e.to_string())
    }

    pub async fn knows(&self, id: &str) -> Result<bool> {
        Ok(self.db.row("SELECT 1 FROM clude.oauth_clients WHERE id = $1", params![id]).await?.is_some())
    }

    // ── What a person allows ─────────────────────────────────────────────────────────────────────

    /// The person said yes. Returns the code the app turns into tokens.
    pub async fn allow(&self, account: Uuid, client: &Client, redirect_uri: &str, scope: &str, challenge: &str) -> Result<String> {
        let code = secrets::random(43);
        self.db
            .rows(
                "WITH used AS (UPDATE clude.oauth_clients SET last_used_at = now() WHERE id = $2),
                      connection AS (
                        INSERT INTO clude.connections (account_id, client_id, name, scope) VALUES ($1, $2, $3, $4) RETURNING id)
                 INSERT INTO clude.oauth_codes (code_hash, connection_id, redirect_uri, code_challenge, expires_at)
                 SELECT $5, id, $6, $7, now() + interval '5 minutes' FROM connection",
                params![account, client.id, client.name, scope, secrets::fingerprint(&code), redirect_uri, challenge],
            )
            .await?;
        Ok(code)
    }

    /// `challenge` is worked out from the secret the app has shown.
    pub async fn redeem(&self, code: &str, client_id: &str, redirect_uri: &str, challenge: &str) -> Result<Option<Tokens>> {
        let (access, refresh) = new_tokens();
        let row = self
            .db
            .one(
                "SELECT clude.redeem_code($1, $2, $3, $4, $5, $6)",
                params![
                    secrets::fingerprint(code),
                    client_id,
                    redirect_uri,
                    challenge,
                    secrets::fingerprint(&access),
                    secrets::fingerprint(&refresh)
                ],
            )
            .await?;
        Ok(row.get::<_, Option<String>>(0).map(|scope| Tokens { access, refresh, scope }))
    }

    /// Whoever shows the same one twice gets the same tokens twice, see `renew_tokens` in the database.
    pub async fn renew(&self, token: &str, client_id: &str) -> Result<Option<Tokens>> {
        let salt = secrets::random(43);
        let (access, refresh) = next_tokens(token, &salt);
        let hashes = [token, &access, &refresh].map(secrets::fingerprint);
        let sql = "SELECT scope, salt FROM clude.renew_tokens($1, $2, $3, $4, $5)";
        let row = self.db.row(sql, params![hashes[0], client_id, salt, hashes[1], hashes[2]]).await?;
        Ok(row.map(|row| {
            let (access, refresh) = next_tokens(token, row.get(1));
            Tokens { access, refresh, scope: row.get(0) }
        }))
    }

    /// The app gives its access back. All its tokens for this person go with it.
    pub async fn revoke(&self, token: &str) -> Result<()> {
        self.db
            .rows(
                "DELETE FROM clude.connections WHERE id = (SELECT connection_id FROM clude.oauth_tokens WHERE token_hash = $1)",
                params![secrets::fingerprint(token)],
            )
            .await?;
        Ok(())
    }
}

fn new_tokens() -> (String, String) {
    (format!("{ACCESS_PREFIX}{}", secrets::random(43)), format!("{REFRESH_PREFIX}{}", secrets::random(43)))
}

/// The ones that follow on this refresh token.
fn next_tokens(token: &str, salt: &str) -> (String, String) {
    let next = |kind: &str| secrets::made_from(&format!("{kind} {salt} {token}"));
    (format!("{ACCESS_PREFIX}{}", next("access")), format!("{REFRESH_PREFIX}{}", next("refresh")))
}

pub fn is_access_token(text: &str) -> bool {
    text.strip_prefix(ACCESS_PREFIX).is_some_and(|rest| rest.len() == 43 && rest.bytes().all(|b| b.is_ascii_alphanumeric()))
}

/// What the app asks for, as far as we know it. Everything when it asks for nothing in particular.
pub fn scope_of(asked: &str) -> String {
    let known: Vec<&str> = [READ, WRITE].into_iter().filter(|s| asked.split_whitespace().any(|a| a == *s)).collect();
    if known.is_empty() { format!("{READ} {WRITE}") } else { known.join(" ") }
}

fn app_name(given: Option<String>) -> String {
    let name = one_line(&given.unwrap_or_default(), 80);
    if name.is_empty() { "An app without a name".into() } else { name }
}

// ── Where people are sent back to ────────────────────────────────────────────────────────────────

fn is_loopback(url: &Url) -> bool {
    url.scheme() == "http" && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}

/// Whether the address leads to a program on the person's own device.
pub fn is_on_the_device(uri: &str) -> bool {
    Url::parse(uri).is_ok_and(|url| url.scheme() != "https")
}

fn check_addresses(uris: &[String]) -> std::result::Result<(), &'static str> {
    if uris.is_empty() || uris.len() > MAX_ADDRESSES {
        return Err("redirect_uris must be a list of 1 to 20 addresses");
    }
    if uris.iter().all(|uri| address_is_fine(uri)) {
        Ok(())
    } else {
        Err("Every redirect address must begin with https://, lead to this device (http://localhost) or belong to an app of its own")
    }
}

fn address_is_fine(uri: &str) -> bool {
    let Ok(url) = Url::parse(uri) else { return false };
    let place = match url.scheme() {
        "https" => true,
        "http" => is_loopback(&url),
        _ => opens_an_app(&url),
    };
    place && uri.len() <= 2_000 && url.fragment().is_none() && url.username().is_empty() && url.password().is_none()
}

/// Whether it looks like the address of an app of its own: "cursor://place/path", or the name of a domain
/// backwards, "com.example.app:/path". Others open documents and settings, or run something.
fn opens_an_app(url: &Url) -> bool {
    const NEVER: [&str; 38] = [
        "about",
        "blob",
        "chrome",
        "chrome-extension",
        "data",
        "edge",
        "feed",
        "file",
        "filesystem",
        "ftp",
        "gopher",
        "intent",
        "itms",
        "itms-apps",
        "itms-services",
        "jar",
        "javascript",
        "ldap",
        "mailto",
        "moz-extension",
        "nfs",
        "rdp",
        "res",
        "sftp",
        "shell",
        "sip",
        "skype",
        "smb",
        "sms",
        "ssh",
        "steam",
        "tel",
        "telnet",
        "vbscript",
        "view-source",
        "vnc",
        "ws",
        "wss",
    ];
    let scheme = url.scheme();
    let of_its_own = scheme.contains('.') || url.host_str().is_some_and(|host| !host.is_empty());
    let of_the_system = ["ms-", "search", "x-apple"].iter().any(|start| scheme.starts_with(start));
    of_its_own && !of_the_system && !NEVER.contains(&scheme)
}

/// Has to be exactly what the app has registered. Only programs on the device may choose the port
/// each time they start.
pub fn belongs(client: &Client, uri: &str) -> bool {
    let without_port = |uri: &str| {
        let mut url = Url::parse(uri).ok().filter(is_loopback)?;
        url.set_port(None).ok()?;
        Some(url)
    };
    client
        .redirect_uris
        .iter()
        .any(|known| known == uri || address_is_fine(uri) && without_port(uri).is_some_and(|asked| without_port(known) == Some(asked)))
}

// ── Nothing inside our own network ───────────────────────────────────────────────────────────────

/// Finds addresses of the public internet only. The connection goes to exactly what was checked here,
/// so a name that leads somewhere else a moment later does not help anybody.
struct PublicOnly;

impl Resolve for PublicOnly {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let found = tokio::net::lookup_host((name.as_str(), 0)).await?.collect::<Vec<SocketAddr>>();
            if found.is_empty() || !found.iter().all(|address| is_public(address.ip())) {
                return Err(io::Error::other("not a public address").into());
            }
            Ok(Box::new(found.into_iter()) as Addrs)
        })
    }
}

fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => is_public_v4(ip),
        IpAddr::V6(ip) => {
            let [a, b, ..] = ip.segments();
            // Only what is given out to the world (2000::/3), without test and tunnel addresses.
            a & 0xe000 == 0x2000 && !(a == 0x2001 && (b < 0x0200 || b == 0x0db8)) && a != 0x2002 && !(a == 0x3fff && b < 0x1000)
        }
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    let special = ip.is_private() || ip.is_loopback() || ip.is_link_local() || ip.is_documentation() || a == 0 || a >= 224;
    let shared = a == 100 && b & 0xc0 == 64;
    let service = a == 192 && b == 0 && c == 0;
    let test = a == 198 && b & 0xfe == 18;
    !(special || shared || service || test)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn client(uris: &[&str]) -> Client {
        Client { id: "app_x".into(), name: "X".into(), redirect_uris: uris.iter().map(|u| (*u).to_owned()).collect() }
    }

    #[test]
    fn an_address_has_to_be_one_the_app_named() {
        let web = client(&["https://claude.ai/api/mcp/auth_callback"]);
        assert!(belongs(&web, "https://claude.ai/api/mcp/auth_callback"));
        for other in [
            "https://claude.ai/api/mcp/auth_callback/",
            "https://claude.ai/api/mcp/auth_callback?x=1",
            "https://claude.ai:8443/api/mcp/auth_callback",
            "https://claude.ai.evil.example/api/mcp/auth_callback",
            "http://claude.ai/api/mcp/auth_callback",
        ] {
            assert!(!belongs(&web, other), "{other}");
        }
        let program = client(&["http://localhost/callback", "http://127.0.0.1:1234/cb", "cursor://anysphere.cursor-mcp/oauth/callback"]);
        for fine in ["http://localhost:53112/callback", "http://127.0.0.1:9/cb", "cursor://anysphere.cursor-mcp/oauth/callback"] {
            assert!(belongs(&program, fine), "{fine}");
        }
        for other in
            ["http://localhost:53112/other", "http://127.0.0.1:9/callback", "http://127.0.0.2:9/cb", "cursor://evil/oauth/callback"]
        {
            assert!(!belongs(&program, other), "{other}");
        }
    }

    #[test]
    fn dangerous_addresses_are_refused() {
        for fine in [
            "https://a.example/cb?x=1",
            "http://localhost:1/cb",
            "http://[::1]/cb",
            "cursor://anysphere.cursor-mcp/oauth/callback",
            "vscode://ms-vscode.extension/auth",
            "com.example.app:/oauth",
        ] {
            assert!(address_is_fine(fine), "{fine}");
        }
        for wrong in [
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            "data:text/html,x",
            "file:///etc/passwd",
            "http://a.example/cb",
            "http://localhost.evil.example/cb",
            "https://a.example/cb#x",
            "https://user@a.example/cb",
            "ms-word:ofe|u|https://a.example/x.docx",
            "ms-msdt:/id PCWDiagnostic",
            "ms-appinstaller://x/?source=https://a.example/x.msix",
            "search-ms:query=x&crumb=location:a.example",
            "feed:javascript:alert(1)",
            "itms-services://x/?action=download-manifest",
            "x-apple.systempreferences:com.apple.preference.security",
            "ssh://a.example/",
            "wss://a.example/",
            "myapp:/cb",
            "/cb",
            "",
        ] {
            assert!(!address_is_fine(wrong), "{wrong}");
        }
        assert!(check_addresses(&[]).is_err());
    }

    #[test]
    fn only_the_public_internet_is_asked() {
        for ip in ["8.8.8.8", "104.18.32.47", "2606:4700::6812:202f", "100.63.0.1", "2001:4860:4860::8888"] {
            assert!(is_public(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "0.0.0.0",
            "100.64.0.1",
            "192.0.0.8",
            "198.18.0.1",
            "203.0.113.5",
            "224.0.0.1",
            "255.255.255.255",
            "::1",
            "::",
            "fc00::1",
            "fe80::1",
            "::ffff:10.0.0.1",
            "64:ff9b::a00:1",
            "2002:a00:1::",
            "2001:db8::1",
            "2001::1",
            "3fff::1",
            "ff02::1",
        ] {
            assert!(!is_public(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn names_and_scopes_are_tidied() {
        assert_eq!(app_name(Some(" Clau\u{7}de\n ".into())), "Clau de");
        assert_eq!(app_name(None), "An app without a name");
        assert_eq!(scope_of(""), "memory:read memory:write");
        assert_eq!(scope_of("openid memory:read"), "memory:read");
        assert_eq!(scope_of("memory:write memory:read memory:read"), "memory:read memory:write");
    }
}
