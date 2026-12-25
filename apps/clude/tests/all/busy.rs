//! One customer, or one who hangs up, must not keep the database from working for the others.

use std::time::{Duration, Instant};

use clude::{db::Db, params};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::world::World;

fn db(world: &World, connections: usize) -> Db {
    Db::new(&world.app.config.database_url, None, connections).unwrap()
}

async fn number(db: &Db, sql: &str) -> i64 {
    db.one(sql, &[]).await.unwrap().get(0)
}

#[tokio::test]
async fn a_query_nobody_waits_for_is_still_done_and_in_nobodys_way() {
    let world = World::alone().await;
    let db = db(&world, 2);
    number(&db, "SELECT 1::bigint").await;
    db.rows("CREATE TABLE clude.noted (id bigint)", &[]).await.unwrap();

    let slow = "WITH slow AS MATERIALIZED (SELECT pg_sleep(0.6)) INSERT INTO clude.noted SELECT 7 FROM slow";
    assert!(tokio::time::timeout(Duration::from_millis(100), db.rows(slow, &[])).await.is_err());
    let start = Instant::now();
    for n in 0..5 {
        assert_eq!(number(&db, &format!("SELECT {n}::bigint")).await, n);
    }
    assert!(start.elapsed() < Duration::from_millis(300), "they got the other connection: {:?}", start.elapsed());
    assert_eq!(number(&db, "SELECT count(*) FROM clude.noted").await, 0);
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(number(&db, "SELECT count(*) FROM clude.noted WHERE id = 7").await, 1);
}

#[tokio::test]
async fn looking_through_a_lot_leaves_room_for_others_and_ends_in_time() {
    let world = World::new().await;
    // Two of five are for what is quick, one of the others for each account.
    let db = db(&world, 5);
    let (greedy, other) = (Uuid::from_u128(1), Uuid::from_u128(2));
    let look = |account: Uuid, seconds: f64| {
        let db = db.clone();
        tokio::spawn(async move {
            let start = Instant::now();
            let done = db.look_through(account, "SELECT pg_sleep($1)", params![seconds]).await;
            (done.is_ok(), start.elapsed())
        })
    };
    // The first would take a minute, and the second has to wait for it.
    let (endless, waiting) = (look(greedy, 60.0), look(greedy, 0.0));
    tokio::time::sleep(Duration::from_millis(100)).await;
    let (done, took) = look(other, 0.0).await.unwrap();
    assert!(done && took < Duration::from_secs(1), "{took:?}");
    let start = Instant::now();
    assert_eq!(number(&db, "SELECT 1::bigint").await, 1);
    assert!(start.elapsed() < Duration::from_secs(1));

    let (done, took) = endless.await.unwrap();
    assert!(!done && took > Duration::from_secs(4) && took < Duration::from_secs(8), "{took:?}");
    assert!(waiting.await.unwrap().0, "afterwards everything works again");
    // Nothing may be changed on this way, and no setting stays behind on the connection.
    assert!(db.look_through(other, "CREATE TABLE clude.never (id int)", &[]).await.is_err());
    for _ in 0..5 {
        let limit: String = db.one("SELECT current_setting('statement_timeout')", &[]).await.unwrap().get(0);
        assert_eq!(limit, "0");
    }
}

#[tokio::test]
async fn looking_through_everything_counts_as_a_search() {
    let world = World::new().await;
    let who = world.customer().await;
    let cortex = async |method: &str, path: &str, body: Value| {
        let headers = [("authorization", &*format!("Bearer {}", who.key))];
        let body = Some(body).filter(|it| !it.is_null());
        world.call(method, &format!("/api/cortex{path}"), &headers, body.as_ref()).await
    };
    let searches = async || world.api(&who, "GET", "/usage", None).await.ok()["searches"]["used"].as_i64().unwrap();
    for (text, shop) in [("Shoe size 38", 1), ("Likes red", 2)] {
        let one = json!({ "user_id": "mia", "messages": text, "infer": false, "metadata": { "shop": shop } });
        world.api(&who, "POST", "/memories", one).await.ok();
    }
    cortex("POST", "/store", json!({ "content": "Deploy with make ship", "summary": "Deploying", "tags": ["work"] })).await.ok();

    // Lists that follow the index cost nothing.
    let all = world.api(&who, "GET", "/memories?user_id=mia", None).await;
    assert_eq!((all.ok()["results"].as_array().unwrap().len(), all.header("clude-monthly-limit")), (2, ""));
    world.api(&who, "GET", "/memories?user_id=mia&metadata=%7B%7D", None).await.ok();
    cortex("GET", "/recent", Value::Null).await.ok();
    cortex("POST", "/recall/summaries", json!({})).await.ok();
    assert_eq!(searches().await, 0);

    let by_shop = world.api(&who, "GET", "/memories?user_id=mia&metadata=%7B%22shop%22%3A2%7D", None).await;
    assert_eq!(by_shop.ok()["results"][0]["memory"], "Likes red");
    assert_eq!(by_shop.header("clude-monthly-remaining"), "9999");
    cortex("POST", "/recall", json!({ "tags": ["work"] })).await.ok();
    cortex("GET", "/recent?types=episodic", Value::Null).await.ok();
    cortex("GET", "/self-model", Value::Null).await.ok();
    assert_eq!(cortex("GET", "/stats", Value::Null).await.ok()["total"], 1);
    assert_eq!(searches().await, 5);

    world.set(&who, "searches_per_month = 5").await;
    for (method, path, body) in
        [("GET", "/stats", Value::Null), ("GET", "/self-model", Value::Null), ("POST", "/recall", json!({ "tags": ["work"] }))]
    {
        assert_eq!(cortex(method, path, body).await.refused(402), "monthly_limit_reached");
    }
    let refused = world.api(&who, "GET", "/memories?user_id=mia&metadata=%7B%22shop%22%3A2%7D", None).await;
    assert_eq!(refused.refused(402), "monthly_limit_reached");
    cortex("GET", "/recent", Value::Null).await.ok();

    let nested = world.api(&who, "GET", "/memories?user_id=mia&metadata=%7B%22a%22%3A%7B%22b%22%3A1%7D%7D", None).await;
    assert_eq!(nested.refused(400), "invalid_request");
}
