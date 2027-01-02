//! A running copy of Clude for one test: its own server, the shared test database, and stand-ins for
//! everything outside.

use std::{sync::OnceLock, thread, time::Duration};

use clude::{
    accounts::Accounts,
    config::{Config, Embedding, Privy, Provider, Stripe, Tax},
    db::Db,
    http::{self, App, Shared},
    models::Way,
    params,
};
use reqwest::{Method, header::HeaderMap, redirect::Policy};
use serde_json::Value;
use tokio::net::TcpListener;
use uuid::Uuid;

use crate::stand_ins::{StandIns, privy, stripe};

/// A server on which databases may be created and dropped, never one that matters.
fn database_server() -> String {
    std::env::var("TEST_DATABASE_URL").unwrap_or_else(|_| "postgres://postgres:postgres@127.0.0.1:5432".into())
}

/// One database for all tests of this run. Every test works with accounts of its own.
fn database() -> &'static str {
    static URL: OnceLock<String> = OnceLock::new();
    URL.get_or_init(|| {
        // Connections belong to the runtime that opened them, so this happens in one of its own.
        let made = thread::spawn(|| {
            let runtime = tokio::runtime::Runtime::new().expect("a runtime");
            runtime.block_on(async {
                let admin = admin();
                // What earlier runs have left behind.
                let old = "SELECT datname::text FROM pg_database d WHERE datname LIKE 'clude\\_test\\_%'
                             AND NOT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datname = d.datname)";
                for row in admin.rows(old, &[]).await.expect("Tests need a Postgres server, see README.md") {
                    let _ = admin.rows(&format!("DROP DATABASE {}", row.get::<_, String>(0)), &[]).await;
                }
                new_database(&admin, "all").await
            })
        });
        made.join().expect("the test database")
    })
}

fn admin() -> Db {
    Db::new(&format!("{}/postgres", database_server()), None, 1).expect("TEST_DATABASE_URL")
}

async fn new_database(admin: &Db, name: &str) -> String {
    let name = format!("clude_test_{}_{name}", std::process::id());
    admin.rows(&format!("CREATE DATABASE {name}"), &[]).await.expect("a new database");
    let url = format!("{}/{name}", database_server());
    Db::new(&url, None, 1).unwrap().migrate().await.expect("the tables");
    url
}

pub struct World {
    pub site: String,
    pub app: Shared,
    pub outside: StandIns,
    pub http: reqwest::Client,
}

pub struct Answer {
    pub status: u16,
    pub headers: HeaderMap,
    pub text: String,
}

impl Answer {
    pub fn json(&self) -> Value {
        serde_json::from_str(&self.text).unwrap_or_else(|_| panic!("not JSON: {} {}", self.status, self.text))
    }

    /// The JSON of a call that worked.
    pub fn ok(&self) -> Value {
        assert_eq!(self.status, 200, "{}", self.text);
        self.json()
    }

    /// The code of a call that was refused.
    pub fn refused(&self, status: u16) -> String {
        assert_eq!(self.status, status, "{}", self.text);
        self.json()["code"].as_str().expect("a code").to_owned()
    }

    pub fn header(&self, name: &str) -> &str {
        self.headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or_default()
    }
}

/// Who answers in the chat where it does not matter who. The app always says it.
pub const MODEL: &str = clude::models::CHAT[0].id;

pub struct Customer {
    pub account: Uuid,
    pub key: String,
    /// What their browser holds.
    pub cookie: String,
}

impl World {
    pub async fn new() -> Self {
        Self::with(|_| {}).await
    }

    /// With a database of its own. For work that is done for everybody at once, such as a round of
    /// upkeep: it would also do what other tests have left to do.
    pub async fn alone() -> Self {
        // The other databases are only tidied up once.
        database();
        let url = new_database(&admin(), &Uuid::new_v4().simple().to_string()).await;
        Self::with(|config| config.database_url = url).await
    }

    pub async fn with(change: impl FnOnce(&mut Config)) -> Self {
        let outside = StandIns::start().await;
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("a free port");
        let port = listener.local_addr().unwrap().port();
        let site = format!("http://127.0.0.1:{port}");
        let mut config = Config {
            port,
            site: site.clone(),
            database_url: database().to_owned(),
            database_ca: None,
            database_connections: 5,
            migrate: false,
            anthropic_key: Some("test".into()),
            anthropic_url: Some(format!("{}/claude", outside.url)),
            way: Way::Direct,
            pass: None,
            free_usd_per_day: 1_000.0,
            embedding: Some(Embedding {
                provider: Provider::Voyage,
                key: "test".into(),
                model: "voyage-4-large".into(),
                query_model: "voyage-4-large".into(),
                passage_model: "voyage-4-lite".into(),
                url: format!("{}/vectors", outside.url),
            }),
            privy: Some(Privy {
                app_id: privy::APP.into(),
                client_id: None,
                secret: Some(privy::SECRET.into()),
                url: format!("{}/privy", outside.url),
                api_url: format!("{}/privy", outside.url),
            }),
            stripe: Some(Stripe {
                key: stripe::KEY.into(),
                webhook_secret: Some(stripe::SECRET.into()),
                tax: Tax::None,
                allow_test: true,
                url: format!("{}/stripe", outside.url),
            }),
            support_email: None,
            company: None,
            cron_secret: None,
            address_header: None,
            on_vercel: false,
            largest_file: 20_000_000,
            web_dir: None,
        };
        change(&mut config);
        let app = App::new(config).expect("a working configuration");
        tokio::spawn(http::serve(app.clone(), listener, std::future::pending()));
        let http = reqwest::Client::builder().no_proxy().redirect(Policy::none()).timeout(Duration::from_secs(60)).build().unwrap();
        Self { site, app, outside, http }
    }

    pub fn accounts(&self) -> &Accounts {
        &self.app.accounts
    }

    /// Somebody new, with a key.
    pub async fn customer(&self) -> Customer {
        let login = format!("did:privy:{}", Uuid::new_v4());
        let (session, cookie) = self.accounts().sign_in(&login, "test").await.expect("a session");
        let (_, key) = self.accounts().create_key(session.account, "test").await.expect("a key");
        Customer { account: session.account, key, cookie }
    }

    pub async fn call(&self, method: &str, path: &str, headers: &[(&str, &str)], body: Option<&Value>) -> Answer {
        let method = Method::from_bytes(method.as_bytes()).unwrap();
        let mut request = self.http.request(method, format!("{}{path}", self.site));
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        if let Some(body) = body {
            request = request.body(body.to_string());
        }
        answer(request).await
    }

    pub async fn form(&self, path: &str, fields: &[(&str, &str)]) -> Answer {
        answer(self.http.post(format!("{}{path}", self.site)).form(fields)).await
    }

    /// A call of the developer API.
    pub async fn api(&self, who: &Customer, method: &str, path: &str, body: impl Into<Option<Value>>) -> Answer {
        self.call(method, &format!("/api/v1{path}"), &[("authorization", &format!("Bearer {}", who.key))], body.into().as_ref()).await
    }

    pub fn cookie(&self, who: &Customer) -> String {
        format!("clude={}", who.cookie)
    }

    /// A call of the app, from one of our own pages.
    pub async fn app(&self, who: &Customer, method: &str, path: &str, body: impl Into<Option<Value>>) -> Answer {
        let headers = [("cookie", &*self.cookie(who)), ("origin", &self.site)];
        self.call(method, &format!("/api/app{path}"), &headers, body.into().as_ref()).await
    }

    /// The same, with something else than JSON.
    pub async fn raw(&self, who: &Customer, method: &str, path: &str, body: Vec<u8>) -> Answer {
        let method = Method::from_bytes(method.as_bytes()).unwrap();
        let request = self.http.request(method, format!("{}/api/app{path}", self.site)).header("cookie", self.cookie(who));
        answer(request.header("origin", &self.site).body(body)).await
    }

    /// Change something directly in the database. `$1` is the account.
    pub async fn sql(&self, who: &Customer, sql: &str) {
        self.app.db.rows(sql, params![who.account]).await.unwrap();
    }

    pub async fn set(&self, who: &Customer, change: &str) {
        self.sql(who, &format!("UPDATE clude.accounts SET {change} WHERE id = $1")).await;
    }
}

async fn answer(request: reqwest::RequestBuilder) -> Answer {
    let response = request.send().await.expect("an answer");
    Answer { status: response.status().as_u16(), headers: response.headers().clone(), text: response.text().await.unwrap() }
}
