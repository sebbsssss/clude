//! How the pages are handed out.

use std::{fs, path::PathBuf};

use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};
use uuid::Uuid;

use crate::world::World;

const HOME: &str = "<!doctype html><title>Home</title><link rel=canonical href=\"https://clude.io/\"><script>let a = 1</script>\
                    <!--help--><a href=\"mailto:support@example.invalid\">Help</a><!--/help-->\
                    <p>By <!--company-->Example Company<!--/company--><!--no-company-->nobody<!--/no-company--><p>End";

/// A small website.
struct Pages(PathBuf);

impl Pages {
    fn new() -> Self {
        let folder = std::env::temp_dir().join(format!("clude-pages-{}", Uuid::new_v4()));
        fs::create_dir_all(folder.join("assets")).unwrap();
        for (name, content) in [
            ("index.html", HOME),
            ("index.html.br", "for another address, brotli"),
            ("index.html.gz", "for another address, gzip"),
            ("app.html", "<!doctype html><title>App</title>"),
            ("docs.html", "<!doctype html><title>Docs</title>"),
            ("docs.html.br", "small, brotli"),
            ("docs.html.gz", "small, gzip"),
            ("docs.md", "See https://clude.io/docs\n"),
            ("not-found.html", "<!doctype html><title>Nothing here</title>"),
            ("assets/app-ABC.js", "let app"),
            ("icon.svg", "<svg/>"),
        ] {
            fs::write(folder.join(name), content).unwrap();
        }
        Self(folder)
    }

    async fn world(&self, help: Option<&str>, company: Option<&str>) -> World {
        let folder = self.0.to_str().unwrap().to_owned();
        World::with(|config| {
            config.web_dir = Some(folder);
            config.support_email = help.map(str::to_owned);
            config.company = company.map(str::to_owned);
        })
        .await
    }
}

impl Drop for Pages {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Asks for exactly this address and shows what comes back as it is. Ordinary clients tidy both up.
async fn untouched(world: &World, path: &str, takes: &str) -> String {
    let mut line = TcpStream::connect(world.site.strip_prefix("http://").unwrap()).await.unwrap();
    line.write_all(format!("GET {path} HTTP/1.1\r\nhost: x\r\naccept-encoding: {takes}\r\nconnection: close\r\n\r\n").as_bytes())
        .await
        .unwrap();
    let mut answer = Vec::new();
    line.read_to_end(&mut answer).await.unwrap();
    String::from_utf8_lossy(&answer).into_owned()
}

#[tokio::test]
async fn pages_carry_the_address_of_this_server() {
    let pages = Pages::new();
    let world = pages.world(Some("help@clude.test"), Some("Clude & <Sons>, 1 Main St")).await;
    let home = world.call("GET", "/", &[], None).await;
    assert_eq!((home.status, home.header("content-type")), (200, "text/html; charset=utf-8"));
    assert!(home.text.contains(&format!("href=\"{}/\"", world.site)) && !home.text.contains("clude.io"), "{}", home.text);
    assert!(home.text.contains("mailto:help@clude.test"), "{}", home.text);
    assert!(home.text.ends_with("<p>By Clude &amp; &lt;Sons&gt;, 1 Main St<p>End"), "{}", home.text);
    let docs = world.call("GET", "/docs.md", &[], None).await;
    assert_eq!((docs.text.as_str(), docs.header("content-type")), (&*format!("See {}/docs\n", world.site), "text/markdown; charset=utf-8"));

    // Nobody has said who runs this and where people get help.
    let world = pages.world(None, None).await;
    let home = world.call("GET", "/", &[], None).await;
    assert!(!home.text.contains("Help") && home.text.ends_with("<p>By nobody<p>End"), "{}", home.text);
}

#[tokio::test]
async fn pages_run_only_what_is_ours() {
    let pages = Pages::new();
    let world = pages.world(None, None).await;
    let home = world.call("GET", "/", &[], None).await;
    let script = STANDARD.encode(Sha256::digest("let a = 1"));
    let policy = home.header("content-security-policy");
    assert!(policy.contains("default-src 'none'") && policy.contains(&format!("script-src 'self' 'sha256-{script}'")), "{policy}");
    assert!(!policy.contains("unsafe") && !policy.contains("connect-src"), "{policy}");
    assert_eq!(home.header("x-content-type-options"), "nosniff");

    let app = world.call("GET", "/app/chat/123", &[], None).await;
    assert!(app.text.contains("<title>App</title>"));
    let policy = app.header("content-security-policy");
    assert!(
        policy.contains(&format!("connect-src 'self' {} ", world.outside.url)) && policy.contains("frame-ancestors 'none'"),
        "{policy}"
    );
    assert!(!policy.contains("unsafe"), "{policy}");
}

#[tokio::test]
async fn every_page_has_one_address() {
    let pages = Pages::new();
    let world = pages.world(None, None).await;
    for (from, to) in [
        ("/index.html", "/"),
        ("/docs/", "/docs"),
        ("/docs.html", "/docs"),
        ("/chat", "/app"),
        ("/chat/some/thing", "/app"),
        ("/dashboard", "/app"),
        ("/setup", "/app/connect"),
        ("/memory-api", "/docs"),
        ("/memory-api/docs.md", "/docs.md"),
    ] {
        let answer = world.call("GET", from, &[], None).await;
        assert_eq!((answer.status, answer.header("location")), (307, to), "{from}");
    }
    // Never to somebody else's site.
    for path in ["//evil.example/", "/\\evil.example/", "//evil.example/index.html", "/\\evil.example.html"] {
        let answer = untouched(&world, path, "").await;
        assert!(!answer.to_lowercase().contains("location:"), "{path}: {answer}");
    }
}

#[tokio::test]
async fn what_does_not_exist() {
    let pages = Pages::new();
    let world = pages.world(None, None).await;
    let page = world.call("GET", "/nothing", &[], None).await;
    assert!(page.status == 404 && page.text.contains("Nothing here"), "{}", page.text);
    assert_eq!(world.call("GET", "/not-found", &[], None).await.status, 404);
    assert_eq!(world.call("GET", "/assets/old.js", &[], None).await.status, 404);
    for path in ["/api/nothing", "/api/v1/nothing", "/internal/x", "/.well-known/x"] {
        assert_eq!(world.call("GET", path, &[], None).await.refused(404), "not_found", "{path}");
    }
    // Nothing outside the folder.
    for path in ["/../../etc/passwd", "/..%2f..%2fetc%2fpasswd", "/assets/../../x"] {
        let answer = untouched(&world, path, "").await;
        assert!(answer.starts_with("HTTP/1.1 404") || answer.starts_with("HTTP/1.1 400"), "{path}: {answer}");
    }
}

#[tokio::test]
async fn nothing_is_sent_twice_or_bigger_than_needed() {
    let pages = Pages::new();
    let world = pages.world(None, None).await;
    let plain = ("accept-encoding", "identity");
    let docs = world.call("GET", "/docs", &[plain], None).await;
    let tag = docs.header("etag").to_owned();
    assert_eq!((docs.header("cache-control"), docs.header("vary")), ("public, max-age=0, must-revalidate", "accept-encoding"));
    let again = world.call("GET", "/docs", &[plain, ("if-none-match", &tag)], None).await;
    assert_eq!((again.status, again.text.as_str()), (304, ""));
    assert_eq!(world.call("GET", "/docs", &[plain, ("if-none-match", "\"other\"")], None).await.status, 200);

    for (takes, packed, text) in [
        ("gzip, deflate, br", "br", "small, brotli"),
        ("gzip", "gzip", "small, gzip"),
        ("br;q=0, gzip", "gzip", "small, gzip"),
        ("identity", "", "<!doctype html><title>Docs</title>"),
    ] {
        let answer = untouched(&world, "/docs", takes).await;
        let named = answer.lines().find_map(|line| line.strip_prefix("content-encoding: ")).unwrap_or_default();
        assert!(named == packed && answer.ends_with(&format!("\r\n\r\n{text}")), "{takes}: {answer}");
    }
    // What was adapted to this server is made small here.
    let home = world.call("GET", "/", &[plain], None).await;
    assert!(home.header("content-encoding").is_empty() && home.header("vary") == "accept-encoding" && home.text.ends_with("End"));
    let packed = world.http.get(format!("{}/", world.site)).header("accept-encoding", "gzip, br").send().await.unwrap();
    assert_eq!(packed.headers()["content-encoding"], "br");
    let (packed, mut whole) = (packed.bytes().await.unwrap(), Vec::new());
    brotli::BrotliDecompress(&mut &packed[..], &mut whole).unwrap();
    assert_eq!(String::from_utf8(whole).unwrap(), home.text);
    assert!(untouched(&world, "/", "gzip").await.contains("content-encoding: gzip"));
    assert_eq!(world.call("GET", "/", &[("accept-encoding", "gzip")], None).await.text, home.text);

    let script = world.call("GET", "/assets/app-ABC.js", &[], None).await;
    assert_eq!(script.header("cache-control"), "public, max-age=31536000, immutable");
    assert_eq!(world.call("GET", "/icon.svg", &[], None).await.header("cache-control"), "public, max-age=3600");
}
