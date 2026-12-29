//! People and programs that come from the Clude before this one.

use clude::upkeep;
use serde_json::{Value, json};
use tokio_postgres::NoTls;

use crate::{
    stand_ins::Planned,
    world::{Answer, Customer, MODEL, World},
};

const ADA: &str = "did:privy:ada1";
const WALLET: &str = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const OTHER_WALLET: &str = "4Nd1mYQKwUyqzJjJrWGbQhXx5YqGk7rVvWkL2tq9aBcD";

/// The key of the person with this number.
fn old_key(number: usize) -> String {
    format!("clk_{number:048x}")
}

impl World {
    /// A call of the API of the old Clude.
    async fn cortex(&self, key: &str, method: &str, path: &str, body: impl Into<Option<Value>>) -> Answer {
        let headers = [("authorization", &*format!("Bearer {key}"))];
        self.call(method, &format!("/api/cortex{path}"), &headers, body.into().as_ref()).await
    }

    /// Runs a whole file, as `psql` would.
    async fn script(&self, sql: &str) {
        let (client, connection) = tokio_postgres::connect(&self.app.config.database_url, NoTls).await.unwrap();
        tokio::spawn(connection);
        client.batch_execute(sql).await.unwrap();
    }

    async fn how_many(&self, sql: &str) -> i64 {
        self.app.db.one(sql, &[]).await.unwrap().get(0)
    }

    /// The next people, and what was brought over with them: memories, left out, doubles, cut, chats, messages, unread, too large.
    async fn bring_over(&self, many: i32, largest: i32) -> (i64, [i64; 8]) {
        let sql = "SELECT people, ARRAY[memories, left_out, doubles, cut, chats, messages, unread, too_large]::bigint[]
                     FROM clude.bring_over($1, $2)";
        let row = self.app.db.one(sql, clude::params![many, largest]).await.unwrap();
        (row.get(0), row.get::<_, Vec<i64>>(1).try_into().unwrap())
    }

    /// The tables of the old Clude, as far as they are needed here, with a few people in them.
    async fn before() -> Self {
        let world = Self::alone().await;
        world.script(include_str!("from_before.sql")).await;
        world.script(include_str!("../../bring-over.sql")).await;
        world
    }

    async fn sign_in(&self, login_id: &str) -> Answer {
        let token = self.outside.privy.token(login_id, |_| {});
        let body = json!({ "token": token, "label": "test" });
        self.call("POST", "/api/app/session", &[("origin", &self.site)], Some(&body)).await
    }

    /// Somebody who signed in, with an old key.
    async fn visitor(&self, login_id: &str, key: &str) -> Customer {
        let (session, cookie) = self.accounts().sign_in(login_id, "test").await.unwrap();
        Customer { account: session.account, key: key.into(), cookie }
    }
}

fn texts(answer: &Value, list: &str) -> Vec<String> {
    let text = |it: &Value| ["content", "memory", "title"].iter().find_map(|name| it[name].as_str()).map(str::to_owned);
    let list = answer[list].as_array().unwrap_or_else(|| panic!("no {list}: {answer}"));
    list.iter().map(|it| text(it).unwrap_or_else(|| panic!("no text: {it}"))).collect()
}

#[tokio::test]
async fn old_programs_find_everything_where_it_was() {
    let world = World::new().await;
    let who = world.customer().await;
    let call =
        async |method: &str, path: &str, body: Value| world.cortex(&who.key, method, path, Some(body).filter(|it| !it.is_null())).await;
    let store = async |body: Value| call("POST", "/store", body).await.ok();

    // What was sent is checked with the words of the old Clude.
    let full = json!({ "content": "Met Ana at the port on Monday", "summary": "Met Ana" });
    for (missing, message) in [("content", "content is required (string)"), ("summary", "summary is required (string)")] {
        let mut body = full.clone();
        body[missing] = Value::Null;
        assert_eq!(call("POST", "/store", body).await.json()["error"], message);
    }
    let mut wrong = full.clone();
    wrong["type"] = "opinion".into();
    let refused = call("POST", "/store", wrong).await;
    assert_eq!(refused.refused(400), "invalid_request");
    assert_eq!(refused.json()["error"], "type must be one of: episodic, semantic, procedural, self_model, introspective");

    let trip = store(json!({
        "content": "Met Ana at the port on Monday", "summary": "Met Ana", "tags": ["trip", "people", 7], "concepts": ["travel"],
        "importance": 0.9, "emotional_valence": 0.4, "source": "my-agent", "source_id": "m-1", "related_user": "ana",
        "metadata": { "where": "port" }, "unknown": true
    }))
    .await;
    assert_eq!(trip["stored"], true);
    let id = trip["memory_id"].as_i64().unwrap();
    assert!(id >= 10_000_000);
    let twice = store(json!({ "content": "Met Ana at the port on Monday", "summary": "Again", "related_user": "ana" })).await;
    assert_eq!(twice, trip, "the same text about the same person is the same memory");
    store(json!({ "content": "Deploy with make ship", "summary": "Deploying", "type": "procedural", "tags": ["work"], "importance": 0.3 }))
        .await;
    store(json!({ "content": "I am curious", "summary": "Curious", "type": "self_model", "importance": 0.4 })).await;
    store(json!({ "content": "I am careful", "summary": "Careful", "type": "self_model", "importance": 0.8 })).await;
    // What Clude found out by itself has no type of its own.
    world.app(&who, "POST", "/memories", json!({ "memory": "Lives in Lisbon" })).await.ok();

    // Everything about a memory, as it was.
    let found = call("POST", "/recall", json!({ "query": "Who did I meet at the port?", "limit": 1, "skip_expansion": true })).await.ok();
    assert_eq!(found["count"], 1);
    let mut met = found["memories"][0].clone();
    assert!(met["_score"].as_f64().unwrap() > 0.1);
    assert!(met["created_at"].is_string() && met["last_accessed"].is_string());
    for name in ["_score", "created_at", "last_accessed"] {
        met.as_object_mut().unwrap().remove(name);
    }
    assert_eq!(
        met,
        json!({
            "id": id, "type": "episodic", "memory_type": "episodic", "summary": "Again", "content": "Met Ana at the port on Monday",
            "tags": ["trip", "people"], "concepts": ["travel"], "importance": 0.9, "decay_factor": 1, "access_count": 0,
            "emotional_valence": 0.4, "source": "my-agent", "source_id": "m-1", "related_user": "ana", "related_wallet": null,
            "metadata": { "where": "port" }
        })
    );

    // Looking for it in other ways.
    let recall = async |body: Value| texts(&call("POST", "/recall", body).await.ok(), "memories");
    let (port, ship, lisbon) = ("Met Ana at the port on Monday", "Deploy with make ship", "Lives in Lisbon");
    assert_eq!(recall(json!({ "tags": ["work", "trip"] })).await, [ship, port]);
    assert_eq!(recall(json!({ "tags": ["nothing"] })).await, [""; 0]);
    assert_eq!(recall(json!({ "memory_types": ["semantic"] })).await, [lisbon]);
    assert_eq!(recall(json!({ "memory_types": ["semantic", "procedural"] })).await, [lisbon, ship]);
    assert_eq!(recall(json!({ "memory_types": ["episodic"], "tags": ["work"] })).await, [""; 0]);
    assert_eq!(recall(json!({ "memory_types": ["opinion"] })).await, [""; 0]);
    assert_eq!(recall(json!({ "query": "port", "related_user": "ana" })).await, [port]);
    assert_eq!(recall(json!({ "query": "port", "related_user": "ben" })).await, [""; 0]);
    assert_eq!(recall(json!({ "query": "anything", "min_importance": 0.7 })).await.len(), 2);
    assert_eq!(call("POST", "/recall", json!({ "limit": 5 })).await.refused(400), "invalid_request");
    let short = call("POST", "/recall/summaries", json!({ "tags": ["trip"] })).await.ok();
    assert_eq!(
        (&short["count"], &short["summaries"][0]["summary"], &short["summaries"][0]["content"]),
        (&json!(1), &json!("Again"), &Value::Null)
    );

    // By number, and only what is one's own.
    let read = async |key: &str, ids: Value| world.cortex(key, "POST", "/hydrate", json!({ "ids": ids })).await;
    assert_eq!(texts(&read(&who.key, json!([id, 1])).await.ok(), "memories"), [port]);
    let other = world.customer().await;
    assert_eq!(read(&other.key, json!([id])).await.ok(), json!({ "count": 0, "memories": [] }));
    assert_eq!(read(&who.key, json!([])).await.json()["error"], "ids is required (number[])");
    assert_eq!(read(&who.key, json!((0..101).collect::<Vec<_>>())).await.json()["error"], "Maximum 100 IDs per request");

    world
        .sql(&who, "UPDATE clude.memories SET created_at = created_at - interval '3 hours' WHERE account_id = $1 AND memory LIKE 'Met%'")
        .await;
    let recent = async |query: &str| texts(&call("GET", &format!("/recent{query}"), Value::Null).await.ok(), "memories");
    assert_eq!(recent("").await.len(), 5);
    assert_eq!(recent("?hours=2").await.len(), 4);
    assert_eq!(recent("?hours=9&types=episodic,procedural&limit=5").await, [ship, port]);
    assert_eq!(texts(&call("GET", "/self-model", Value::Null).await.ok(), "memories"), ["I am careful", "I am curious"]);

    let stats = call("GET", "/stats", Value::Null).await.ok();
    assert_eq!((&stats["total"], &stats["embeddedCount"], &stats["uniqueUsers"]), (&json!(5), &json!(5), &json!(1)));
    assert_eq!(stats["byType"], json!({ "episodic": 1, "semantic": 1, "procedural": 1, "self_model": 2, "introspective": 0 }));
    assert_eq!(stats["topTags"], json!([{ "tag": "people", "count": 1 }, { "tag": "trip", "count": 1 }, { "tag": "work", "count": 1 }]));
    let nobody = world.cortex(&other.key, "GET", "/stats", None).await.ok();
    assert_eq!((&nobody["total"], &nobody["topTags"], &nobody["oldestMemory"]), (&json!(0), &json!([]), &Value::Null));

    // It is the same memory as in the app. A summary goes with the text it was written for.
    let mine = world.app(&who, "GET", "/memories", None).await.ok();
    let note = mine["results"].as_array().unwrap().iter().find(|it| it["memory"] == port).unwrap().clone();
    assert_eq!(note["source"], "api");
    let path = format!("/memories/{}", note["id"].as_str().unwrap());
    world.app(&who, "PATCH", &path, json!({ "memory": "Met Ana at the station on Monday" })).await.ok();
    let changed = read(&who.key, json!([id])).await.ok();
    assert_eq!(changed["memories"][0]["summary"], "Met Ana at the station on Monday");
    assert_eq!(changed["memories"][0]["tags"], json!(["trip", "people"]));

    // Seven texts were stored or changed. Four questions were asked, and ten times everything had to be
    // looked through for something else.
    let usage = world.app(&who, "GET", "/usage", None).await.ok();
    assert_eq!((&usage["adds"]["used"], &usage["searches"]["used"]), (&json!(7), &json!(14)));

    // What is gone says so.
    assert_eq!(call("POST", "/link", json!({ "source_id": 1, "target_id": 2, "link_type": "supports" })).await.ok(), json!({ "ok": true }));
    let register = call("POST", "/register", json!({ "name": "x" })).await;
    assert_eq!(register.refused(410), "gone");
    assert!(register.text.contains("/app/developers"));
    assert_eq!(call("POST", "/packs/export", json!({})).await.refused(410), "gone");
    assert_eq!(call("DELETE", "/store", Value::Null).await.refused(410), "gone");
    for path in ["/stats", "/recent", "/self-model"] {
        assert_eq!(world.cortex(&old_key(99), "GET", path, None).await.refused(401), "invalid_key");
    }
    assert_eq!(world.cortex("clk_short", "POST", "/store", full).await.refused(401), "invalid_key");
}

#[tokio::test]
async fn people_are_brought_over_with_all_they_have() {
    let world = World::before().await;
    assert_eq!(world.bring_over(1, 20).await, (1, [5, 5, 1, 1, 2, 5, 4, 1]));
    assert_eq!(world.bring_over(50, 20).await, (4, [3, 0, 0, 0, 0, 0, 0, 1]));
    assert_eq!(world.bring_over(50, 20).await, (0, [0, 0, 0, 0, 0, 0, 0, 1]), "nobody twice");
    assert_eq!(world.bring_over(50, 100).await, (1, [25, 0, 0, 0, 0, 0, 0, 0]));
    assert_eq!(world.how_many("SELECT count(*) FROM clude.accounts").await, 6);

    // The same free account as everybody else has. What they bring along takes nobody's room away.
    let ada = world.visitor(ADA, &old_key(1)).await;
    let new = world.customer().await;
    let plan = "SELECT to_jsonb(p) FROM (SELECT plan, adds_per_month, searches_per_month, max_memories, chat_budget FROM clude.accounts WHERE id = $1) p";
    let plan = async |who: &Customer| -> Value { world.app.db.one(plan, clude::params![who.account]).await.unwrap().get(0) };
    let mut hers = plan(&ada).await;
    assert_eq!(hers["max_memories"], 10_005);
    hers["max_memories"] = json!(10_000);
    assert_eq!(hers, plan(&new).await);

    // Her key opens every door: the old API, the new one, and the one for apps.
    let stats = world.cortex(&ada.key, "GET", "/stats", None).await.ok();
    assert_eq!((&stats["total"], &stats["oldestMemory"]), (&json!(5), &json!("2026-03-01T10:00:00+00:00")));
    world.api(&ada, "POST", "/memories", json!({ "user_id": "ben", "messages": "Likes tea", "infer": false })).await.ok();
    let headers =
        [("authorization", &*format!("Bearer {}", ada.key)), ("content-type", "application/json"), ("accept", "application/json")];
    let ask = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "recall_memories", "arguments": {} } });
    let answer = world.call("POST", "/mcp", &headers, Some(&ask)).await.ok();
    let recalled: Value = serde_json::from_str(answer["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let recalled = recalled["memories"].as_array().unwrap();
    // Apps hear when it was said, and only what is about her.
    assert_eq!(recalled.len(), 4, "{answer}");
    assert_eq!((&recalled[3]["memory"], &recalled[3]["stored"]), (&json!("Prefers short answers"), &json!("2026-03-02")));

    // Everything about a memory is still there, under its old number.
    let old = world.cortex(&ada.key, "POST", "/hydrate", json!({ "ids": [101] })).await.ok();
    assert_eq!(
        old["memories"][0],
        json!({
            "id": 101, "type": "semantic", "memory_type": "semantic", "summary": "Short answers", "content": "Prefers short answers",
            "tags": ["style"], "concepts": ["writing"], "importance": 0.8, "decay_factor": 1, "access_count": 0, "emotional_valence": 0.0,
            "source": "my-agent", "source_id": null, "related_user": "ada", "related_wallet": null, "metadata": { "a": 1 },
            "created_at": "2026-03-01T10:00:00Z", "last_accessed": "2026-03-01T10:00:00Z", "_score": null
        })
    );

    // And in the app.
    let mine = world.app(&ada, "GET", "/memories", None).await.ok();
    let list = texts(&mine, "results");
    assert_eq!(list[1..], ["Works as a nurse", "Has a dog", "Prefers short answers", "Prefers short answers"]);
    assert_eq!(list[0].chars().count(), 8_000);
    let oldest = &mine["results"][4];
    assert_eq!(
        (&oldest["source"], &oldest["created_at"], &oldest["about"]),
        (&json!("import"), &json!("2026-03-01T10:00:00Z"), &json!("ada"))
    );
    assert_eq!(mine["results"][3]["about"], Value::Null);
    assert_eq!((&mine["results"][1]["event_date"], &mine["results"][2]["event_date"]), (&json!("2026-02-20"), &Value::Null));
    let usage = world.app(&ada, "GET", "/usage", None).await.ok();
    assert_eq!((&usage["memories"]["used"], &usage["memories"]["own"]), (&json!(6), &json!(5)));
    let keys = world.app(&ada, "GET", "/keys", None).await.ok();
    let key = &keys["results"][0];
    assert_eq!(
        (&key["name"], &key["hint"], &key["created_at"]),
        (&json!("Ada's agent"), &json!("clk_0000…"), &json!("2026-02-01T00:00:00Z"))
    );

    let chats = world.app(&ada, "GET", "/chats", None).await.ok();
    assert_eq!(texts(&chats, "results"), ["I moved to Lisbon and I have a cat", "Where to live"]);
    let chat = world.app(&ada, "GET", &format!("/chats/{}", chats["results"][1]["id"].as_str().unwrap()), None).await.ok();
    assert_eq!(texts(&chat, "messages"), ["I live in Berlin", "Nice! And do you like tea?", "I love it"]);

    // Then the server does the rest: vectors, and facts from what was said, each on its day.
    assert_eq!(world.how_many("SELECT count(*) FROM clude.memories WHERE embedding IS NULL").await, 33);
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.how_many("SELECT count(*) FROM clude.memories WHERE embedding IS NULL").await, 0);
    assert_eq!(
        world.how_many("SELECT (SELECT count(*) FROM clude.unread) + (SELECT count(*) FROM clude.jobs WHERE kind <> 'dream')").await,
        0
    );
    let mine = texts(&world.app(&ada, "GET", "/memories", None).await.ok(), "results");
    assert_eq!(mine.len(), 9);
    for fact in ["Has a cat", "Lives in Lisbon", "Is allergic to nuts"] {
        assert!(mine.iter().any(|it| it == fact), "{fact}: {mine:?}");
    }
    let read: Vec<String> = world.outside.seen("claude").iter().map(Value::to_string).collect();
    assert_eq!(read.len(), 4);
    assert!(read[0].contains("2026-02-02") && read[0].contains("I live in Berlin"), "{}", read[0]);
    assert!(read[1].contains("do you like tea?") && read[1].contains("I love it"), "{}", read[1]);
    let found = world.cortex(&ada.key, "POST", "/recall", json!({ "query": "Which dog?", "limit": 1 })).await.ok();
    assert_eq!(texts(&found, "memories"), ["Has a dog"]);
    assert!(found["memories"][0]["_score"].as_f64().unwrap() > 0.5);

    // Somebody who has left does not come back with the next round.
    world.app(&ada, "DELETE", "/account", json!({ "confirm": "delete" })).await;
    assert_eq!(world.bring_over(50, 100).await.0, 0);
}

#[tokio::test]
async fn whoever_has_the_wallet_gets_the_account() {
    let world = World::before().await;
    world.bring_over(50, 100).await;
    let bo = "SELECT login_id FROM clude.accounts WHERE id = (SELECT account_id FROM clude.old_accounts WHERE old_id = 2)";
    let bo = async || world.app.db.one(bo, &[]).await.unwrap().get::<_, String>(0);
    assert_eq!(bo().await, format!("wallet:{WALLET}"));
    // It works with its key in the meantime.
    assert_eq!(world.cortex(&old_key(2), "GET", "/stats", None).await.ok()["total"], 2);
    let made_up = world.how_many("SELECT count(*) FROM clude.accounts WHERE login_id LIKE 'key:%'").await;
    assert_eq!(made_up, 4, "ids that were made up, or nobody at all");
    let accounts = "SELECT count(*) FROM clude.accounts";
    let before = world.how_many(accounts).await;

    // Another wallet, or the right one on another chain.
    let link = |login: &str, chain: &str, address: &str| {
        world.outside.privy.link(login, json!({ "type": "wallet", "chain_type": chain, "address": address }));
    };
    link("did:privy:eve", "solana", OTHER_WALLET);
    link("did:privy:eve", "ethereum", WALLET);
    world.outside.privy.link("did:privy:eve", json!({ "type": "email", "address": WALLET }));
    world.sign_in("did:privy:eve").await.ok();
    assert_eq!(world.how_many(accounts).await, before + 1);
    assert_eq!(bo().await, format!("wallet:{WALLET}"));

    // Privy cannot be asked right now, or not by us. Nobody has to wait outside for that.
    link("did:privy:bo", "solana", WALLET);
    let copy = async |change: &dyn Fn(&mut clude::config::Privy)| {
        let copy = World::with(|config| {
            config.database_url = world.app.config.database_url.clone();
            change(config.privy.as_mut().unwrap());
        });
        copy.await
    };
    let wrong = copy(&|privy| privy.secret = Some("wrong".into())).await;
    wrong.sign_in("did:privy:zoe").await.ok();
    let cut_off = copy(&|privy| privy.api_url = "http://127.0.0.1:9".into()).await;
    cut_off.sign_in("did:privy:bo").await.ok();
    assert_eq!((bo().await, world.how_many(accounts).await), (format!("wallet:{WALLET}"), before + 3));
    // What he does until then is not lost, and what he said once more is not there twice.
    let who = world.visitor("did:privy:bo", &old_key(2)).await;
    for note in ["Has a cat", "Speaks Dutch"] {
        world.app(&who, "POST", "/memories", json!({ "memory": note })).await.ok();
    }
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.how_many(accounts).await, before + 3, "its time has not come yet");
    world.script("UPDATE clude.jobs SET run_at = now()").await;
    upkeep::round(&world.app).await.unwrap();
    assert_eq!((bo().await, world.how_many(accounts).await), ("did:privy:bo".into(), before + 2));
    let mine = world.app(&who, "GET", "/memories", None).await.ok();
    assert_eq!(texts(&mine, "results"), ["Speaks Dutch", "Has a cat", "Plays chess"]);
    assert_eq!(world.cortex(&who.key, "GET", "/stats", None).await.ok()["total"], 3);
    let counted = "SELECT memories_stored = 3 AND max_memories = 10001 FROM clude.accounts WHERE id = $1";
    assert!(world.app.db.one(counted, clude::params![who.account]).await.unwrap().get::<_, bool>(0));

    // Nobody is waiting any more, so Privy is not asked again.
    let asked = world.outside.seen("privy-user").len();
    world.sign_in("did:privy:bo").await.ok();
    world.sign_in("did:privy:new").await.ok();
    assert_eq!(world.outside.seen("privy-user").len(), asked);

    // Others only have their key.
    assert_eq!(world.cortex(&old_key(3), "GET", "/stats", None).await.ok()["total"], 1);
    assert_eq!(world.cortex(&old_key(4), "GET", "/stats", None).await.ok()["total"], 0);
    assert_eq!(world.cortex(&old_key(5), "GET", "/stats", None).await.refused(401), "invalid_key", "was switched off");
}

#[tokio::test]
async fn what_was_deleted_is_not_read_afterwards() {
    let world = World::before().await;
    world.bring_over(50, 20).await;
    let ada = world.visitor(ADA, &old_key(1)).await;
    let unread = async || world.how_many("SELECT count(*) FROM clude.unread").await;
    let chats = world.app(&ada, "GET", "/chats", None).await.ok();
    assert_eq!(unread().await, 4);
    // A note goes, and with it the question it could come from: "I moved to Lisbon and I have a cat".
    let gone = async |text: &str| {
        let note = world.app(&ada, "POST", "/memories", json!({ "memory": text })).await.ok()["note"]["id"].as_str().unwrap().to_owned();
        world.app(&ada, "DELETE", &format!("/memories/{note}"), None).await.ok();
        unread().await
    };
    assert_eq!(gone("Likes Berlin's trams, but would like to live somewhere else").await, 3);
    assert_eq!(gone("Owns a bike").await, 3);
    let again = "INSERT INTO clude.unread (account_id, chat_id, said_at, before, question)
                 SELECT account_id, chat_id, '2026-02-02Z', '', 'I live in Berlin' FROM clude.unread WHERE question = 'I love it'";
    world.script(again).await;
    assert_eq!(unread().await, 4);
    let path = format!("/chats/{}", chats["results"][1]["id"].as_str().unwrap());
    assert_eq!(world.app(&ada, "DELETE", &path, None).await.status, 204);
    assert_eq!(unread().await, 2);
    world.app(&ada, "DELETE", "/memories", None).await;
    assert_eq!(unread().await, 0);
    upkeep::round(&world.app).await.unwrap();
    assert!(texts(&world.app(&ada, "GET", "/memories", None).await.ok(), "results").is_empty());
    assert!(world.outside.seen("claude").is_empty());
}

#[tokio::test]
async fn an_old_question_that_is_corrected_is_not_learned_as_it_was() {
    let world = World::before().await;
    world.bring_over(50, 20).await;
    let ada = world.visitor(ADA, &old_key(1)).await;
    let chats = world.app(&ada, "GET", "/chats", None).await.ok();
    let chat = format!("/chats/{}", chats["results"][0]["id"].as_str().unwrap());
    let question = world.app(&ada, "GET", &chat, None).await.ok()["messages"][0].clone();
    assert_eq!(question["content"], "I moved to\n Lisbon and I have a cat");
    let body = json!({ "question": question["id"], "text": "I moved to Porto", "model": MODEL });
    assert_eq!(world.app(&ada, "POST", &format!("{chat}/retry"), body).await.status, 200);
    upkeep::round(&world.app).await.unwrap();
    let known = texts(&world.app(&ada, "GET", "/memories", None).await.ok(), "results");
    assert!(known.contains(&"Lives in Porto".to_owned()) && !known.iter().any(|it| it.contains("cat")), "{known:?}");
}

#[tokio::test]
async fn settling_waits_until_the_services_are_back() {
    let world = World::before().await;
    world.bring_over(1, 20).await;
    let missing = "SELECT count(*) FROM clude.memories WHERE embedding IS NULL";
    let cut_off = World::with(|config| {
        config.database_url = world.app.config.database_url.clone();
        config.embedding.as_mut().unwrap().url = "http://127.0.0.1:9/nobody".into();
    });
    let cut_off = cut_off.await;
    let refused = upkeep::settle(&cut_off.app).await.unwrap_err();
    assert!(refused.starts_with("The services do not work yet"), "{refused}");
    upkeep::round(&cut_off.app).await.unwrap();
    assert_eq!(world.how_many(missing).await, 5);
    assert_eq!(cut_off.outside.seen("claude").len(), 1, "old chats wait until what is known can be found");
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.how_many(missing).await, 5, "its time has not come yet");
    // Before the site is opened, somebody waits for it.
    upkeep::settle(&world.app).await.unwrap();
    assert_eq!((world.how_many(missing).await, world.how_many("SELECT count(*) FROM clude.unread").await), (0, 0));
    upkeep::settle(&world.app).await.unwrap();
}

#[tokio::test]
async fn an_old_question_that_cannot_be_read_does_not_hold_up_the_others() {
    let world = World::before().await;
    world.bring_over(1, 20).await;
    // After each failure comes a test question: is it this text, or is it us?
    let (fails, nothing) = (|| Planned::failed(400), || Planned::changes(json!([])));
    for planned in [fails(), nothing(), nothing(), nothing(), nothing(), fails(), nothing(), fails(), nothing()] {
        world.outside.plan(planned);
    }
    upkeep::round(&world.app).await.unwrap();
    let asked: String = world
        .outside
        .seen("claude")
        .iter()
        .map(Value::to_string)
        .map(|it| {
            if it.contains("I live in Berlin") {
                'B'
            } else if it.contains("I live in Lisbon.") {
                '?'
            } else {
                '.'
            }
        })
        .collect();
    assert_eq!(asked, "B?...B?B?", "three times, and in between the others");
    assert_eq!(
        world.how_many("SELECT (SELECT count(*) FROM clude.unread) + (SELECT count(*) FROM clude.jobs WHERE kind <> 'dream')").await,
        0
    );
}

#[tokio::test]
async fn no_old_question_is_given_up_when_it_is_our_fault() {
    let world = World::before().await;
    world.bring_over(1, 20).await;
    for _ in 0..2 {
        world.outside.plan(Planned::failed(400));
    }
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.outside.seen("claude").len(), 2);
    let as_before = "SELECT count(*) FROM clude.unread WHERE tries = 0";
    assert_eq!(world.how_many(as_before).await, 4);
    world.outside.plan(Planned::failed(400));
    let refused = upkeep::settle(&world.app).await.unwrap_err();
    assert_eq!(refused, "The services do not work yet: The model could not read this conversation");
    assert_eq!(world.how_many(as_before).await, 4);
}

#[tokio::test]
async fn old_questions_wait_until_there_is_room() {
    let world = World::before().await;
    world.bring_over(1, 20).await;
    let ada = world.visitor(ADA, &old_key(1)).await;
    world.set(&ada, "max_memories = 5").await;
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.how_many("SELECT count(*) FROM clude.unread").await, 4);
    let stuck = upkeep::settle(&world.app).await.unwrap_err();
    assert!(stuck.starts_with("1 accounts have to wait"), "{stuck}");
    assert_eq!(world.how_many("SELECT count(*) FROM clude.unread").await, 4);
    assert_eq!(world.outside.seen("claude").len(), 1, "only to try it out: nobody pays for reading what cannot be kept");
    world.set(&ada, "max_memories = 100").await;
    upkeep::settle(&world.app).await.unwrap();
    assert_eq!(world.how_many("SELECT count(*) FROM clude.unread").await, 0);
}

#[tokio::test]
async fn two_keys_for_the_same_memories_open_the_same_account() {
    let world = World::before().await;
    let more = |owner: &str| {
        format!(
            "INSERT INTO public.agent_keys (api_key, agent_id, agent_name, is_active, owner_wallet, privy_did)
             VALUES ('{}', 'agent-8', 'Ada''s second agent', true, '{owner}', NULL)",
            old_key(8)
        )
    };
    world.script(&more("ada-wallet")).await;
    assert_eq!(world.bring_over(1, 20).await, (1, [5, 5, 1, 1, 2, 5, 4, 1]));
    assert_eq!(world.bring_over(50, 20).await, (5, [3, 0, 0, 0, 0, 0, 0, 1]));
    assert_eq!(world.how_many("SELECT count(*) FROM clude.accounts").await, 5);
    for key in [1, 8] {
        assert_eq!(world.cortex(&old_key(key), "GET", "/stats", None).await.ok()["total"], 5);
    }
    let ada = world.visitor(ADA, &old_key(1)).await;
    assert_eq!(world.app(&ada, "GET", "/keys", None).await.ok()["results"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn it_is_enough_when_one_of_the_keys_knows_the_login() {
    let world = World::before().await;
    let known = format!(
        "INSERT INTO public.agent_keys (api_key, agent_id, agent_name, is_active, owner_wallet, privy_did)
         VALUES ('{}', 'agent-8', 'Bo''s second agent', true, '{WALLET}', 'did:privy:bo')",
        old_key(8)
    );
    world.script(&known).await;
    world.bring_over(50, 20).await;
    let bo = world.visitor("did:privy:bo", &old_key(2)).await;
    assert_eq!(texts(&world.app(&bo, "GET", "/memories", None).await.ok(), "results"), ["Plays chess", "Speaks Dutch"]);
}

#[tokio::test]
async fn somebody_with_two_old_wallets_gets_both_accounts_as_one() {
    let world = World::before().await;
    // The second one is larger, has a chat, a note that is also in the first, and an old question.
    let second = format!(
        "INSERT INTO public.agent_keys (api_key, agent_id, agent_name, is_active, owner_wallet) VALUES ('{}', 'agent-8', 'Two', true, '{OTHER_WALLET}');
         INSERT INTO public.memories (owner_wallet, created_at, memory_type, content, summary, source) VALUES
           ('{OTHER_WALLET}', '2026-04-01Z', 'semantic', 'Speaks Dutch', 'x', 'my-agent'),
           ('{OTHER_WALLET}', '2026-04-02Z', 'semantic', 'Rides a bike', 'x', 'my-agent'),
           ('{OTHER_WALLET}', '2026-04-03Z', 'semantic', 'Collects stamps', 'x', 'my-agent'),
           ('{OTHER_WALLET}', '2026-04-04Z', 'episodic', 'User said: I live in Bern', 'x', 'chat');
         INSERT INTO public.chat_conversations (id, owner_wallet, title) VALUES ('00000000-0000-4000-8000-000000000005', '{OTHER_WALLET}', 'Bern');
         INSERT INTO public.chat_messages (conversation_id, role, content) VALUES ('00000000-0000-4000-8000-000000000005', 'user', 'I live in Bern');",
        old_key(8)
    );
    world.script(&second).await;
    world.bring_over(50, 100).await;
    let accounts = world.how_many("SELECT count(*) FROM clude.accounts").await;
    for address in [WALLET, OTHER_WALLET] {
        world.outside.privy.link("did:privy:bo", json!({ "type": "wallet", "chain_type": "solana", "address": address }));
    }
    world.sign_in("did:privy:bo").await.ok();
    assert_eq!(world.how_many("SELECT count(*) FROM clude.accounts").await, accounts - 1);
    let bo = world.visitor("did:privy:bo", &old_key(2)).await;
    let notes = async || texts(&world.app(&bo, "GET", "/memories", None).await.ok(), "results");
    assert_eq!(notes().await, ["Collects stamps", "Rides a bike", "Speaks Dutch", "Plays chess"]);
    assert_eq!(texts(&world.app(&bo, "GET", "/chats", None).await.ok(), "results"), ["Bern"]);
    // Both keys work, and what was still to do is done.
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(notes().await[0], "Lives in Bern");
    for key in [2, 8] {
        assert_eq!(world.cortex(&old_key(key), "GET", "/stats", None).await.ok()["total"], 5);
    }
    let counted = "SELECT memories_stored = 5 AND max_memories = 10004 FROM clude.accounts WHERE id = $1";
    assert!(world.app.db.one(counted, clude::params![bo.account]).await.unwrap().get::<_, bool>(0));
    assert_eq!(world.how_many("SELECT count(*) FROM clude.jobs WHERE kind <> 'dream'").await, 0);
}

#[tokio::test]
async fn what_is_about_different_people_stays_apart() {
    let world = World::new().await;
    let who = world.customer().await;
    let store = async |text: &str, about: Value| {
        let mut body = json!({ "content": text, "summary": text });
        body.as_object_mut().unwrap().extend(about.as_object().unwrap().clone());
        world.cortex(&who.key, "POST", "/store", body).await.ok()["memory_id"].as_i64().unwrap()
    };
    let recall = async |body: Value| {
        let mut found = texts(&world.cortex(&who.key, "POST", "/recall", body).await.ok(), "memories");
        found.sort();
        found
    };
    // The same words about three people, and about the holder of the account.
    let ana = store("Lives in Berlin", json!({ "related_user": "ana" })).await;
    let ben = store("Lives in Berlin", json!({ "related_user": "ben" })).await;
    let wallet = store("Lives in Berlin", json!({ "related_user": "ana", "related_wallet": OTHER_WALLET })).await;
    let own = store("Lives in Berlin", json!({})).await;
    assert_eq!([ana, ben, wallet, own].iter().collect::<std::collections::HashSet<_>>().len(), 4);
    assert_eq!(store("Lives in Berlin", json!({ "related_user": " ana " })).await, ana);
    // An id can be a number. What we cannot read is refused, otherwise it would be about the holder.
    assert_eq!(
        store("Lives in Berlin", json!({ "related_user": 42 })).await,
        store("Lives in Berlin", json!({ "related_user": "42" })).await
    );
    for (path, about) in [("/store", json!({ "id": 7 })), ("/store", json!(["ana"])), ("/store", json!("\u{0}")), ("/recall", json!(true))]
    {
        let body = json!({ "content": "Lives in Rome", "summary": "Rome", "query": "Rome", "related_user": about });
        assert_eq!(world.cortex(&who.key, "POST", path, body).await.refused(400), "invalid_request");
    }
    world
        .app
        .db
        .rows("DELETE FROM clude.memories WHERE account_id = $1 AND metadata->>'related_user' = '42'", clude::params![who.account])
        .await
        .unwrap();
    assert_eq!(recall(json!({ "query": "Berlin" })).await.len(), 4);
    assert_eq!(recall(json!({ "query": "Berlin", "related_user": "ana" })).await.len(), 2);

    // What the holder says is about the holder.
    let learn = async |text: &str| world.app(&who, "POST", "/memories/learn", json!({ "text": text })).await.ok()["results"].clone();
    let moved = learn("I moved to Porto").await;
    assert_eq!((moved.as_array().unwrap().len(), &moved[0]["event"]), (1, &json!("UPDATE")));
    assert_eq!(recall(json!({ "query": "Where?" })).await, ["Lives in Berlin", "Lives in Berlin", "Lives in Berlin", "Lives in Porto"]);
    assert_eq!(learn("Forget where I live").await.as_array().unwrap().len(), 1);
    assert_eq!(recall(json!({ "query": "Where?", "related_user": "ben" })).await, ["Lives in Berlin"]);

    // The page shows everything, and says whom it is about.
    let page = world.app(&who, "GET", "/memories", None).await.ok();
    let mut about: Vec<_> = page["results"].as_array().unwrap().iter().map(|it| it["about"].as_str().unwrap().to_owned()).collect();
    about.sort();
    assert_eq!(about, ["ana".to_owned(), format!("ana, {OTHER_WALLET}"), "ben".to_owned()]);
    assert_eq!(world.app(&who, "GET", "/usage", None).await.ok()["memories"]["own"], 3);
    assert_eq!(world.app(&who, "DELETE", "/memories", None).await.ok()["deleted"], 3);
}
