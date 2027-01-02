//! One key of Vercel's AI Gateway instead of two: everything works as it does without, except attachments.

use clude::access::{self, Access, Pass};
use serde_json::{Value, json};

use crate::{
    stand_ins::gateway::{KEY, PASS},
    world::{MODEL, World},
};

async fn world(access: impl Into<Access>) -> World {
    World::with(|config| {
        let url = config.anthropic_url.take().expect("the stand-in").replace("/claude", "/gateway");
        (config.anthropic_key, config.embedding) = (None, None);
        config.use_gateway(access, &url);
    })
    .await
}

/// What a chat and an add have cost, in millionths of a dollar, without what is made for the server itself.
async fn costs(world: &World) -> (i64, i64) {
    let ana = world.customer().await;
    world.app(&ana, "POST", "/memories", json!({ "memory": "Is allergic to peanuts" })).await.ok();
    world.ask(&ana, "/chats", json!({ "text": "Hi" })).await;
    let sql = "SELECT chat_cost, add_cost FROM clude.usage WHERE account_id = $1";
    let row = async || world.app.db.one(sql, clude::params![ana.account]).await.unwrap();
    let before = row().await;
    world.ask(&ana, "/chats", json!({ "text": "I live in Oslo. What should I cook?" })).await;
    world.api(&ana, "POST", "/memories", json!({ "user_id": "mia", "messages": "I have a dog." })).await.ok();
    let after = row().await;
    let cost = |place: usize| after.get::<_, i64>(place) - before.get::<_, i64>(place);
    (cost(0), cost(1))
}

#[tokio::test]
async fn one_key_is_enough_for_the_chat_and_the_memory() {
    let world = world(KEY).await;
    let ana = world.customer().await;
    let added = world.api(&ana, "POST", "/memories", json!({ "user_id": "mia", "messages": "I live in Berlin and I have a dog." }));
    assert_eq!(added.await.ok()["results"].as_array().unwrap().len(), 2);
    let found = world.api(&ana, "POST", "/memories/search", json!({ "user_id": "mia", "query": "Where is her home?" })).await.ok();
    assert_eq!(found["results"][0]["memory"], "Lives in Berlin");

    world.app(&ana, "POST", "/memories", json!({ "memory": "Is allergic to peanuts" })).await.ok();
    let answer = world.ask(&ana, "/chats", json!({ "text": "I live in Oslo. What should I cook tonight?" })).await;
    assert_eq!(answer.state(), "done");
    assert_eq!(answer.one("answer")["recalled"][0]["memory"], "Is allergic to peanuts");
    assert_eq!(answer.one("answer")["model"], MODEL, "our own name, whatever it is called there");
    assert_eq!(answer.learned(), [("ADD".into(), "Lives in Oslo".into())]);
    assert!(answer.one("title")["title"].as_str().unwrap().starts_with("About: "));

    // Nobody else than Anthropic reads what people write.
    for (kind, name) in [("chat", "anthropic/claude-opus-5.6"), ("claude", "anthropic/claude-haiku-5.5")] {
        let asked = world.outside.seen(kind);
        assert!(!asked.is_empty());
        for request in asked {
            assert_eq!((&request["model"], &request["providerOptions"]["gateway"]["only"]), (&json!(name), &json!(["anthropic"])));
        }
    }
    let roles: Vec<Value> = world.outside.seen("vectors").iter().map(|v| v["providerOptions"]["voyage"]["inputType"].clone()).collect();
    assert!(roles.contains(&json!("document")) && roles.contains(&json!("query")), "{roles:?}");
    assert!(world.outside.seen("vectors").iter().all(|v| v["dimensions"] == 1024));
}

#[tokio::test]
async fn it_costs_the_same_and_takes_no_attachments() {
    let (world, direct) = tokio::join!(world(KEY), World::alone());
    assert_eq!(costs(&world).await, costs(&direct).await);

    let ana = world.customer().await;
    let start = world.app(&ana, "GET", "/start", None).await.ok();
    assert_eq!((&start["chat"], &start["largest_file"]), (&json!(true), &json!(0)));
    assert_eq!(world.upload(&ana, "a.txt", "one").await.refused(503), "unavailable");
}

#[tokio::test]
async fn on_vercel_it_works_without_a_key() {
    let world = world(Pass::of("prj_ours")).await;
    let ana = world.customer().await;
    let add = async || world.api(&ana, "POST", "/memories", json!({ "user_id": "mia", "messages": "I have a dog." })).await;
    let comes = async |pass: &str| {
        world.call("GET", "/health", &[(access::HEADER, pass)], None).await.ok();
    };

    assert_eq!(add().await.refused(503), "unavailable", "no pass has come yet");
    // With that of somebody else, they could see what we ask.
    comes("e30.eyJwcm9qZWN0X2lkIjoicHJqX290aGVyIn0.c2lnbmVk").await;
    assert_eq!(add().await.refused(503), "unavailable");
    assert!(world.outside.seen("claude").is_empty());

    comes(PASS).await;
    assert_eq!(add().await.ok()["results"][0]["memory"], "Has a dog");
    let found = world.api(&ana, "POST", "/memories/search", json!({ "user_id": "mia", "query": "Is there a pet?" })).await.ok();
    assert_eq!(found["results"][0]["memory"], "Has a dog");
    assert_eq!(world.ask(&ana, "/chats", json!({ "text": "What should I cook?" })).await.state(), "done");
}

#[tokio::test]
async fn a_key_of_its_own_goes_first() {
    let world = World::with(|config| {
        config.embedding = None;
        let url = config.anthropic_url.clone().unwrap().replace("/claude", "/gateway");
        config.use_gateway(KEY, &url);
    })
    .await;
    let ana = world.customer().await;
    world.app(&ana, "POST", "/memories", json!({ "memory": "Is allergic to peanuts" })).await.ok();
    world.upload(&ana, "a.txt", "one").await.ok();
    assert_eq!(world.ask(&ana, "/chats", json!({ "text": "What should I cook?" })).await.state(), "done");
    assert!(world.outside.seen("chat").iter().all(|asked| asked["model"] == MODEL && asked["providerOptions"].is_null()));
    assert!(world.outside.seen("vectors").iter().all(|asked| asked["model"].as_str().unwrap().starts_with("voyage/voyage-4-")));
}
