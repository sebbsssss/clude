//! Settings, all from the environment. What is missing switches a part off, and the program says so.

use std::{env, fmt::Display, str::FromStr};

use crate::{
    access::{Access, Pass},
    models::Way,
};

pub struct Config {
    /// `PORT`
    pub port: u16,
    /// `CLUDE_SITE`: where people find us, for example `https://clude.io`. No slash at the end.
    pub site: String,
    /// `DATABASE_URL`: use the address with the pooler in "transaction" mode. `POSTGRES_URL` does as well:
    /// that is what Vercel calls it when a Supabase database is connected to the project there.
    pub database_url: String,
    /// `DATABASE_CA`: a further certificate (PEM) the database may show. Supabase's is built in.
    pub database_ca: Option<String>,
    /// `DATABASE_CONNECTIONS`: at most this many at once.
    pub database_connections: usize,
    /// `DATABASE_MIGRATE=true`: bring the tables up to date at the start.
    pub migrate: bool,
    /// `ANTHROPIC_API_KEY`: without it there is no chat, and nothing is learned from conversations.
    pub anthropic_key: Option<Access>,
    /// `ANTHROPIC_BASE_URL`: only for tests.
    pub anthropic_url: Option<String>,
    /// `AI_GATEWAY_API_KEY`: one key of Vercel's AI Gateway in place of the two for Claude and for comparing
    /// meanings. They cost the same there. Where one of the two is set as well, it is used.
    /// `AI_GATEWAY=true`, on Vercel: the same without a key.
    pub way: Way,
    /// What we show the AI Gateway instead of a key. Every request brings it.
    pub pass: Option<Pass>,
    /// `FREE_USD_PER_DAY`: so much all free accounts together may cost on one day (UTC). Then they wait until
    /// the next. Whoever pays goes on.
    pub free_usd_per_day: f64,
    /// Without it, search works on words only.
    pub embedding: Option<Embedding>,
    /// Without it nobody can sign in.
    pub privy: Option<Privy>,
    /// Without it nobody can pay.
    pub stripe: Option<Stripe>,
    /// `SUPPORT_EMAIL`: shown to customers.
    pub support_email: Option<String>,
    /// `COMPANY`: name and address of whoever runs this. Without it the privacy page and the terms say
    /// that they are not finished.
    pub company: Option<String>,
    /// `CRON_SECRET`: whoever calls the clean-up address has to know it.
    pub cron_secret: Option<String>,
    /// `CLIENT_ADDRESS_HEADER`: the header in which the host in front of us says who is calling, for
    /// example `x-real-ip`. Only name one that callers cannot set themselves.
    pub address_header: Option<String>,
    /// `VERCEL`, set by the host itself: it stops the program between requests, so nothing can be done in
    /// the background.
    pub on_vercel: bool,
    /// In bytes, for attachments in the chat. Vercel lets no more than 4.5 MB through, unless the project
    /// asks for 20 MiB with `VERCEL_SUPPORT_LARGE_REQUEST_BODY=1`, which only the larger machine can do.
    /// 0 when nothing can be attached: Anthropic keeps the files, and that needs a key from there.
    pub largest_file: usize,
    /// `CLUDE_WEB_DIR`: read the pages from this folder instead of those built in. For development.
    pub web_dir: Option<String>,
}

#[derive(Clone)]
pub struct Embedding {
    /// `EMBEDDING_PROVIDER`: "voyage" (default) or "openai", which many others imitate.
    pub provider: Provider,
    /// `EMBEDDING_API_KEY`
    pub key: Access,
    /// `EMBEDDING_MODEL`
    pub model: String,
    /// `EMBEDDING_QUERY_MODEL`: a faster one for questions, if it shares its numbers with the other.
    pub query_model: String,
    /// `EMBEDDING_PASSAGE_MODEL`: a cheaper one for what was said itself, which is long. It has to share its
    /// numbers with the others, too.
    pub passage_model: String,
    /// `EMBEDDING_URL`
    pub url: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Provider {
    Voyage,
    OpenAi,
    /// Voyage by way of Vercel's AI Gateway.
    Gateway,
}

#[derive(Clone)]
pub struct Privy {
    /// `PRIVY_APP_ID`
    pub app_id: String,
    /// `PRIVY_CLIENT_ID`
    pub client_id: Option<String>,
    /// `PRIVY_APP_SECRET`: only needed to delete somebody's login together with their account, and to
    /// find out which wallets somebody has when old accounts wait for theirs (see bring-over.sql).
    pub secret: Option<String>,
    /// `PRIVY_URL`: only for tests.
    pub url: String,
    /// `PRIVY_API_URL`: only for tests.
    pub api_url: String,
}

#[derive(Clone)]
pub struct Stripe {
    /// `STRIPE_SECRET_KEY`
    pub key: String,
    /// `STRIPE_WEBHOOK_SECRET`: without it a new plan only shows up when somebody comes back from paying,
    /// and a cancelled one is noticed within a day.
    pub webhook_secret: Option<String>,
    /// `STRIPE_TAX`
    pub tax: Tax,
    /// `STRIPE_ALLOW_TEST=true`: also accept a test key, with which no money moves.
    pub allow_test: bool,
    /// `STRIPE_URL`: only for tests.
    pub url: String,
}

/// Who takes care of sales taxes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tax {
    /// "none"
    None,
    /// "automatic": Stripe works them out and adds them, we pay them to each country.
    Automatic,
    /// "managed": Stripe sells in our name and takes care of all of it.
    Managed,
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct ConfigError(String);

impl Config {
    pub fn from_env() -> Result<Self, ConfigError> {
        let port = parsed("PORT", 3000)?;
        let mut config = Self {
            port,
            site: site(port)?,
            database_url: text("DATABASE_URL")
                .or_else(|| text("POSTGRES_URL"))
                .ok_or_else(|| ConfigError("DATABASE_URL is missing".into()))?,
            // In a single line, as some hosts store settings, "\n" stands for the end of a line.
            database_ca: text("DATABASE_CA").map(|pem| pem.replace("\\n", "\n")),
            database_connections: parsed("DATABASE_CONNECTIONS", 10)?,
            migrate: flag("DATABASE_MIGRATE")?,
            anthropic_key: text("ANTHROPIC_API_KEY").map(Access::from),
            anthropic_url: text("ANTHROPIC_BASE_URL"),
            way: Way::Direct,
            pass: None,
            free_usd_per_day: parsed("FREE_USD_PER_DAY", 20.0)?,
            embedding: embedding()?,
            privy: text("PRIVY_APP_ID").map(|app_id| Privy {
                app_id,
                client_id: text("PRIVY_CLIENT_ID"),
                secret: text("PRIVY_APP_SECRET"),
                url: address("PRIVY_URL").unwrap_or_else(|| "https://auth.privy.io".into()),
                api_url: address("PRIVY_API_URL").unwrap_or_else(|| "https://api.privy.io".into()),
            }),
            stripe: stripe()?,
            support_email: match text("SUPPORT_EMAIL") {
                // It is put into the pages as it is.
                Some(it) if !it.contains('@') || it.contains(['<', '>', '"', '\'', '&', ' ']) => {
                    return Err(ConfigError("SUPPORT_EMAIL is not an email address".into()));
                }
                it => it,
            },
            company: text("COMPANY"),
            cron_secret: text("CRON_SECRET"),
            address_header: text("CLIENT_ADDRESS_HEADER").or_else(|| text("VERCEL").map(|_| "x-real-ip".into())),
            on_vercel: text("VERCEL").is_some(),
            largest_file: match (text("VERCEL"), text("VERCEL_SUPPORT_LARGE_REQUEST_BODY").as_deref()) {
                (Some(_), other) if other != Some("1") => 4_000_000,
                _ => 20_000_000,
            },
            web_dir: text("CLUDE_WEB_DIR"),
        };
        // `AI_GATEWAY_URL`: only for tests.
        let gateway = address("AI_GATEWAY_URL").unwrap_or_else(|| "https://ai-gateway.vercel.sh".into());
        if let Some(key) = text("AI_GATEWAY_API_KEY") {
            config.use_gateway(key, &gateway);
        } else if flag("AI_GATEWAY")? {
            let project = text("VERCEL_PROJECT_ID")
                .ok_or_else(|| ConfigError("AI_GATEWAY=true only works on Vercel. Elsewhere, set AI_GATEWAY_API_KEY".into()))?;
            config.use_gateway(Pass::of(&project), &gateway);
        }
        Ok(config)
    }

    /// For what has no key of its own.
    pub fn use_gateway(&mut self, access: impl Into<Access>, url: &str) {
        let access = access.into();
        if let Access::Pass(pass) = &access {
            self.pass = Some(pass.clone());
        }
        if self.anthropic_key.is_none() {
            self.anthropic_key = Some(access.clone());
            self.anthropic_url = Some(url.into());
            self.way = Way::Gateway;
            self.largest_file = 0;
        }
        if self.embedding.is_none() {
            self.embedding = Some(Embedding {
                provider: Provider::Gateway,
                key: access,
                model: "voyage/voyage-4-large".into(),
                query_model: "voyage/voyage-4-large".into(),
                passage_model: "voyage/voyage-4-lite".into(),
                url: format!("{url}/v1/embeddings"),
            });
        }
    }
}

pub fn stripe() -> Result<Option<Stripe>, ConfigError> {
    let Some(key) = text("STRIPE_SECRET_KEY") else { return Ok(None) };
    Ok(Some(Stripe {
        key,
        webhook_secret: text("STRIPE_WEBHOOK_SECRET"),
        tax: match text("STRIPE_TAX").as_deref() {
            None | Some("none") => Tax::None,
            Some("automatic") => Tax::Automatic,
            Some("managed") => Tax::Managed,
            Some(_) => return Err(ConfigError("STRIPE_TAX has to be none, automatic or managed".into())),
        },
        allow_test: flag("STRIPE_ALLOW_TEST")?,
        url: address("STRIPE_URL").unwrap_or_else(|| "https://api.stripe.com".into()),
    }))
}

pub fn site(port: u16) -> Result<String, ConfigError> {
    // On Vercel the address is known without a setting.
    let site = address("CLUDE_SITE")
        .or_else(|| text("VERCEL_PROJECT_PRODUCTION_URL").map(|host| format!("https://{host}")))
        .unwrap_or_else(|| format!("http://localhost:{port}"));
    let parsed = reqwest::Url::parse(&site).map_err(|e| ConfigError(format!("CLUDE_SITE is not an address: {e}")))?;
    let local = matches!(parsed.host_str(), Some("localhost" | "127.0.0.1"));
    if parsed.scheme() != "https" && !local {
        return Err(ConfigError("CLUDE_SITE has to begin with https://".into()));
    }
    if parsed.path() != "/" {
        return Err(ConfigError("CLUDE_SITE has to be an address without a path".into()));
    }
    Ok(site)
}

fn embedding() -> Result<Option<Embedding>, ConfigError> {
    let Some(key) = text("EMBEDDING_API_KEY") else { return Ok(None) };
    let (provider, url, model) = match text("EMBEDDING_PROVIDER").as_deref() {
        None | Some("voyage") => (Provider::Voyage, "https://api.voyageai.com/v1/embeddings", "voyage-4-large"),
        Some("openai") => (Provider::OpenAi, "https://api.openai.com/v1/embeddings", "text-embedding-3-large"),
        Some(other) => return Err(ConfigError(format!("EMBEDDING_PROVIDER: \"{other}\" is not known, use voyage or openai"))),
    };
    let model = text("EMBEDDING_MODEL").unwrap_or_else(|| model.into());
    Ok(Some(Embedding {
        provider,
        key: key.into(),
        query_model: text("EMBEDDING_QUERY_MODEL").unwrap_or_else(|| model.clone()),
        // All of this family speak the same language, so the smallest is good enough for the long texts.
        passage_model: text("EMBEDDING_PASSAGE_MODEL")
            .unwrap_or_else(|| if model.starts_with("voyage-4") { "voyage-4-lite".into() } else { model.clone() }),
        model,
        url: address("EMBEDDING_URL").unwrap_or_else(|| url.into()),
    }))
}

fn text(name: &str) -> Option<String> {
    env::var(name).ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty())
}

fn address(name: &str) -> Option<String> {
    text(name).map(|v| v.trim_end_matches('/').to_owned())
}

fn flag(name: &str) -> Result<bool, ConfigError> {
    match text(name).as_deref() {
        None | Some("false" | "0" | "off" | "no") => Ok(false),
        Some("true" | "1" | "on" | "yes") => Ok(true),
        Some(_) => Err(ConfigError(format!("{name} has to be true or false"))),
    }
}

fn parsed<T: FromStr<Err: Display>>(name: &str, otherwise: T) -> Result<T, ConfigError> {
    match text(name) {
        None => Ok(otherwise),
        Some(v) => v.parse().map_err(|e| ConfigError(format!("{name}: {e}"))),
    }
}
