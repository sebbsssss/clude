//! Taking everything along, and deleting the account.

use clude::upkeep;
use serde_json::{Value, json};

use crate::world::{Customer, MODEL, World};

impl World {
    async fn left(&self, who: &Customer, table: &str) -> i64 {
        let sql = format!("SELECT count(*) FROM clude.{table} WHERE account_id = $1");
        self.app.db.one(&sql, clude::params![who.account]).await.unwrap().get(0)
    }
}

#[tokio::test]
async fn deleting_the_account_leaves_nothing() {
    let world = World::new().await;
    clude::billing::setup::run(&world.app.billing.as_ref().unwrap().stripe, "https://clude.example").await.unwrap();
    let (who, other) = (world.customer().await, world.customer().await);
    for it in [&who, &other] {
        world.app(it, "POST", "/memories", json!({ "memory": "Plays the cello" })).await.ok();
        world.api(it, "POST", "/memories", json!({ "user_id": "ben", "messages": "I like tea", "infer": false })).await.ok();
    }
    let file = world.raw(&who, "POST", "/files?name=a.txt", b"hello".to_vec()).await.ok();
    assert_eq!(world.outside.files(), 1);
    world.app(&who, "POST", "/chats", json!({ "text": "Hi", "files": [file["id"]], "model": MODEL })).await;
    let url = world.app(&who, "POST", "/checkout", json!({ "plan": "pro" })).await.ok()["url"].as_str().unwrap().to_owned();
    let subscription = world.outside.bank.pay(url.rsplit('/').next().unwrap());
    world.app(&who, "POST", "/usage/refresh", json!({})).await.ok();

    let dream = "INSERT INTO clude.dreams (account_id, dream, rests_on, until) VALUES ($1, 'x', ARRAY[$1, $1]::uuid[], 'infinity')";
    world.sql(&who, dream).await;

    // Not by accident.
    for body in [json!({}), json!({ "confirm": true }), json!({ "confirm": "yes" })] {
        assert_eq!(world.app(&who, "DELETE", "/account", body).await.refused(400), "invalid_request");
    }
    let from_elsewhere = [("cookie", &*world.cookie(&who)), ("origin", "https://evil.example")];
    let answer = world.call("DELETE", "/api/app/account", &from_elsewhere, Some(&json!({ "confirm": "delete" }))).await;
    assert_eq!(answer.status, 403);

    // As long as the payments cannot be stopped, nothing is deleted.
    world.outside.bank.fall_asleep(true);
    assert_eq!(world.app(&who, "DELETE", "/account", json!({ "confirm": "delete" })).await.refused(503), "unavailable");
    assert_eq!(world.left(&who, "memories").await, 2);
    world.outside.bank.fall_asleep(false);

    let answer = world.app(&who, "DELETE", "/account", json!({ "confirm": "delete" })).await;
    assert_eq!(answer.status, 204, "{}", answer.text);
    assert!(answer.header("set-cookie").contains("Max-Age=0"));
    let bank = &world.outside.bank;
    assert_eq!(bank.get(subscription["id"].as_str().unwrap()).unwrap()["status"], "canceled");
    assert_eq!(bank.get(subscription["customer"].as_str().unwrap()).unwrap()["deleted"], true);
    for table in ["memories", "dreams", "chats", "files", "sessions", "api_keys", "usage"] {
        assert_eq!(world.left(&who, table).await, 0, "{table}");
    }
    assert_eq!(world.app(&who, "GET", "/usage", None).await.refused(401), "not_signed_in");
    assert_eq!(world.api(&who, "GET", "/memories?user_id=ben", None).await.refused(401), "invalid_key");
    assert_eq!(world.left(&other, "memories").await, 2, "nobody else is touched");

    // What lies elsewhere goes a little later.
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.outside.files(), 0);
    assert_eq!(world.outside.seen("privy-deleted").len(), 1);
}

#[tokio::test]
async fn a_login_stays_when_its_owner_came_back() {
    let world = World::new().await;
    let sign_in = async || world.accounts().sign_in("did:privy:back-1", "test").await.unwrap().0.account;
    let first = sign_in().await;
    world.accounts().delete(first, true).await.unwrap();
    assert_ne!(sign_in().await, first);
    upkeep::round(&world.app).await.unwrap();
    assert!(world.outside.seen("privy-deleted").is_empty());
}

#[tokio::test]
async fn everything_can_be_taken_along() {
    let world = World::new().await;
    let who = world.customer().await;
    world.app(&who, "PUT", "/instructions", json!({ "instructions": "Say \"hello\" first" })).await;
    let empty = world.app(&who, "GET", "/export", None).await.ok();
    for list in ["memories", "dreams", "memories_of_your_users", "passages_of_your_users", "chats"] {
        assert_eq!(empty[list], json!([]), "{list}");
    }
    assert_eq!(empty["account"], json!({ "signed_in_as": "test", "plan": "free", "instructions": "Say \"hello\" first" }));

    // More than fits on a page, for three people, one of them alone with more than a page.
    world
        .sql(
            &who,
            "INSERT INTO clude.memories (account_id, user_id, memory, metadata, created_at)
             SELECT $1, CASE WHEN n <= 700 THEN 'ana' WHEN n <= 1300 THEN 'ben' ELSE 'zoe' END, 'Fact ' || n, jsonb_build_object('n', n),
                    now() - make_interval(secs => n % 7) FROM generate_series(1, 1400) n",
        )
        .await;
    let note = world.app(&who, "POST", "/memories", json!({ "memory": "Lives in Lisbon", "event_date": "2026-03-01" })).await.ok();
    let path = format!("/memories/{}", note["note"]["id"].as_str().unwrap());
    world.app(&who, "PATCH", &path, json!({ "memory": "Lives in \"Porto\"\nsince May" })).await.ok();
    for n in 0..3 {
        let first = world.app(&who, "POST", "/chats", json!({ "text": format!("Question {n}"), "memory": false, "model": MODEL })).await;
        assert_eq!(first.status, 200);
    }
    // Somebody goes on with the first one. That does not move it.
    world
        .sql(
            &who,
            "UPDATE clude.chats SET updated_at = now() + interval '1 hour' WHERE account_id = $1 AND created_at =
                      (SELECT min(created_at) FROM clude.chats WHERE account_id = $1)",
        )
        .await;
    world.sql(&who, "INSERT INTO clude.memories (account_id, user_id, run_id, memory) VALUES ($1, ' me', 'ben', 'Likes chess')").await;
    world
        .sql(
            &who,
            "INSERT INTO clude.passages (account_id, user_id, passage, said_at)
             SELECT $1, CASE WHEN n <= 600 THEN 'ana' WHEN n <= 1200 THEN 'ben' ELSE ' me' END, 'Passage ' || n,
                    now() - make_interval(secs => n % 7) FROM generate_series(1, 1201) n",
        )
        .await;
    let dreams = "INSERT INTO clude.dreams (account_id, dream, rests_on, until)
                  SELECT $1, word, array_agg(id ORDER BY memory DESC), 'infinity' FROM clude.memories, unnest(ARRAY['They could meet', NULL]) word
                   WHERE account_id = $1 AND user_id = ' me' GROUP BY word";
    world.sql(&who, dreams).await;
    let answer = world.app(&who, "GET", "/export", None).await;
    assert!(answer.header("content-disposition").starts_with("attachment; filename=\"clude-20"));
    assert_eq!(answer.header("cache-control"), "no-store");
    let all = answer.ok();

    let mine = &all["memories"][0];
    assert_eq!(all["memories"].as_array().unwrap().len(), 2);
    let about = &all["memories"][1];
    assert_eq!((&about["memory"], &about["about"], about.get("run_id")), (&json!("Likes chess"), &json!("ben"), None));
    assert_eq!((&mine["memory"], &mine["event_date"]), (&json!("Lives in \"Porto\"\nsince May"), &json!("2026-03-01")));
    assert_eq!(mine["before"][0]["memory"], "Lives in Lisbon");
    assert!(["user_id", "agent_id", "run_id", "about"].iter().all(|name| mine.get(*name).is_none()));

    let [dream] = all["dreams"].as_array().unwrap().as_slice() else { panic!("{}", all["dreams"]) };
    assert_eq!((&dream["dream"], &dream["from"]), (&json!("They could meet"), &json!(["Lives in \"Porto\"\nsince May", "Likes chess"])));

    let theirs = all["memories_of_your_users"].as_array().unwrap();
    let mut numbers: Vec<i64> = theirs.iter().map(|it| it["metadata"]["n"].as_i64().unwrap()).collect();
    numbers.sort_unstable();
    assert_eq!(numbers, (1..=1400).collect::<Vec<_>>(), "each exactly once");
    assert_eq!(theirs.iter().filter(|it| it["user_id"] == "ana").count(), 700);

    let said = all["passages_of_your_users"].as_array().unwrap();
    let mut numbers: Vec<i64> = said.iter().map(|it| it["text"].as_str().unwrap()[8..].parse().unwrap()).collect();
    numbers.sort_unstable();
    assert_eq!(numbers, (1..=1200).collect::<Vec<_>>(), "each exactly once, and not our own");
    assert!(said[0]["user_id"] == "ana" && said[0]["said_at"].is_string() && said[0].get("agent_id").is_none());

    let chats = all["chats"].as_array().unwrap();
    assert_eq!(chats.len(), 3);
    assert_eq!((&chats[0]["messages"][0]["from"], &chats[0]["messages"][0]["text"]), (&json!("you"), &json!("Question 2")));
    assert_eq!(chats[0]["messages"][1]["from"], "clude");
    assert_ne!(chats[0]["messages"][1]["text"], Value::Null);

    let stranger = world.customer().await;
    assert_eq!(world.app(&stranger, "GET", "/export", None).await.ok()["memories"], json!([]));
    assert_eq!(world.call("GET", "/api/app/export", &[], None).await.refused(401), "not_signed_in");
}
