//! The stand-ins of the tests as a program of their own, to try Clude out without any account:
//!
//!     cargo run --example stand-ins
//!
//! It prints the settings for `cargo run`. Sign in with any email address and the code 123456.

#[allow(dead_code)]
#[path = "../tests/all/stand_ins/mod.rs"]
mod stand_ins;

use std::time::Duration;

use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let port = std::env::var("PORT").unwrap_or_else(|_| "4010".into());
    let own = stand_ins::StandIns::on(TcpListener::bind(format!("127.0.0.1:{port}")).await?).await;
    own.type_slowly(Duration::from_millis(12));
    let (url, app) = (&own.url, stand_ins::privy::APP);
    println!("ANTHROPIC_API_KEY=test\nANTHROPIC_BASE_URL={url}/claude");
    println!("EMBEDDING_API_KEY=test\nEMBEDDING_URL={url}/vectors");
    println!("PRIVY_APP_ID={app}\nPRIVY_URL={url}/privy\nPRIVY_APP_SECRET={}\nPRIVY_API_URL={url}/privy", stand_ins::privy::SECRET);
    let (key, secret) = (stand_ins::stripe::KEY, stand_ins::stripe::SECRET);
    println!("STRIPE_SECRET_KEY={key}\nSTRIPE_WEBHOOK_SECRET={secret}\nSTRIPE_ALLOW_TEST=true\nSTRIPE_URL={url}/stripe");
    std::future::pending().await
}
