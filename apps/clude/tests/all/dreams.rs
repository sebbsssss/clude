//! What Clude notices while somebody is away.
//!
//! The stand-in finds that whatever somebody has goes together with whatever they like.

use std::time::Duration;

use clude::upkeep;
use serde_json::{Value, json};

use crate::{
    stand_ins::{Planned, Step},
    world::{Customer, MODEL, World},
};

const FIVE: [&str; 5] = ["Has a bike", "Likes rivers", "Speaks Dutch", "Works as a nurse", "Lives in Porto"];
const RIVERS: &str = "This could go together: has a bike, and likes rivers.";

impl World {
    async fn note(&self, who: &Customer, texts: &[&str]) {
        for text in texts {
            self.app(who, "POST", "/memories", json!({ "memory": text })).await.ok();
        }
    }

    /// Everybody has been away for long enough.
    async fn night(&self) {
        self.app.db.rows("UPDATE clude.jobs SET run_at = now() WHERE kind = 'dream'", &[]).await.unwrap();
        upkeep::round(&self.app).await.unwrap();
    }

    async fn dreams(&self, who: &Customer) -> Vec<Value> {
        self.app(who, "GET", "/dreams", None).await.ok()["results"].as_array().unwrap().clone()
    }

    async fn sentences(&self, who: &Customer) -> Vec<String> {
        self.dreams(who).await.iter().map(|it| it["dream"].as_str().unwrap().to_owned()).collect()
    }

    /// Somebody with five notes, two of which go together.
    async fn dreamer(&self) -> Customer {
        let who = self.customer().await;
        self.note(&who, &FIVE).await;
        self.night().await;
        assert_eq!(self.sentences(&who).await, [RIVERS]);
        who
    }

    async fn one<T: for<'a> tokio_postgres::types::FromSql<'a>>(&self, who: &Customer, sql: &str) -> T {
        self.app.db.one(sql, clude::params![who.account]).await.unwrap().get(0)
    }
}

fn material(request: &Value) -> &str {
    request["messages"][0]["content"].as_str().or(request["messages"][0]["content"][0]["text"].as_str()).unwrap()
}

#[tokio::test]
async fn what_goes_together_is_noticed_while_they_are_away() {
    let world = World::alone().await;
    let ada = world.customer().await;
    let pause = "SELECT round(extract(epoch FROM run_at - now()) / 3600)::int FROM clude.jobs WHERE kind = 'dream' AND about = $1::text";

    world.note(&ada, &FIVE[..4]).await;
    assert_eq!(world.one::<i32>(&ada, pause).await, 6);
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.one::<i32>(&ada, pause).await, 6, "not while they are here");
    world.night().await;
    assert!(world.outside.seen("dreams").is_empty(), "four notes are too few");

    // What is about somebody else, or word for word, is no reason to dream and is not dreamed over.
    world.sql(&ada, "INSERT INTO clude.memories (account_id, user_id, run_id, memory) VALUES ($1, ' me', 'ben', 'Likes chess')").await;
    world.note(&ada, &[&"So long. ".repeat(60)]).await;
    world.night().await;
    assert!(world.outside.seen("dreams").is_empty());

    world.note(&ada, &FIVE[4..]).await;
    world.night().await;
    let asked = world.outside.seen("dreams");
    assert_eq!(asked.len(), 1);
    let shown = material(&asked[0]);
    assert!(shown.contains("\n{\"note\":1,\"text\":\"Lives in Porto\",\"noted\":\"20"), "{shown}");
    assert!(shown.contains("\n{\"note\":5,\"text\":\"Has a bike\",") && !shown.contains("chess") && !shown.contains("So long"), "{shown}");
    // Whoever writes the sentence has only seen what it rests on.
    let told = world.outside.seen("told");
    assert_eq!((told.len(), material(&told[0]).matches("{\"text\":").count()), (1, 2));

    let dreams = world.dreams(&ada).await;
    assert_eq!(dreams.len(), 1);
    assert_eq!(dreams[0]["dream"], RIVERS);
    let rests_on: Vec<&str> = dreams[0]["rests_on"].as_array().unwrap().iter().map(|it| it["memory"].as_str().unwrap()).collect();
    assert_eq!(rests_on, ["Has a bike", "Likes rivers"]);

    // It is no note: it does not count as one, nothing finds it, and it has used up nothing.
    let usage = world.app(&ada, "GET", "/usage", None).await.ok();
    assert_eq!((&usage["memories"]["own"], &usage["adds"]["used"], &usage["chat"]), (&json!(7), &json!(6), &json!(0.0)));
    let found = world.app(&ada, "POST", "/memories/search", json!({ "query": "This could go together" })).await.ok();
    assert!(!found.to_string().contains("This could"));
    assert!(world.one::<i64>(&ada, "SELECT cost FROM clude.free_days WHERE $1::uuid IS NOT NULL").await > 0, "but it counts for us");

    // The same night comes only once a day, and only when there is enough that is new.
    assert_eq!(world.one::<i64>(&ada, "SELECT count(*) FROM clude.jobs WHERE about = $1::text").await, 0);
    world.note(&ada, &["Has a boat"]).await;
    assert_eq!(world.one::<i32>(&ada, pause).await, 20);
    world.sql(&ada, "UPDATE clude.jobs SET created_at = now() - interval '23 hours' WHERE about = $1::text").await;
    world.note(&ada, &["Has a tent"]).await;
    assert_eq!(world.one::<i32>(&ada, pause).await, 1, "somebody who never stops gets to dream, too");
    world.night().await;
    assert_eq!(world.outside.seen("dreams").len(), 1);
}

#[tokio::test]
async fn a_dream_goes_with_any_of_its_notes() {
    let world = World::alone().await;
    let (ana, other) = (world.dreamer().await, world.dreamer().await);
    let id = async |text: &str| -> String {
        let notes = world.app(&ana, "GET", "/memories?limit=100", None).await.ok();
        let note = notes["results"].as_array().unwrap().iter().find(|note| note["memory"] == text).cloned();
        note.unwrap_or_else(|| panic!("{text}: {notes}"))["id"].as_str().unwrap().to_owned()
    };
    // Once more the same dream, without waiting for a night.
    let again = async || {
        let sql = "INSERT INTO clude.dreams (account_id, dream, rests_on, until)
                   SELECT $1, 'Again', array_agg(id ORDER BY memory), current_date + 9 FROM clude.memories
                    WHERE account_id = $1 AND user_id = ' me' AND memory IN ('Has a bike', 'Likes rivers')";
        world.sql(&ana, sql).await;
        assert!(world.sentences(&ana).await.contains(&"Again".to_owned()));
    };
    let none = async |why: &str| assert_eq!(world.sentences(&ana).await, [""; 0], "{why}");

    // As long as its own notes stay as they are, so does the dream.
    let nurse = format!("/memories/{}", id("Works as a nurse").await);
    world.app(&ana, "PATCH", &nurse, json!({ "memory": "Works as a doctor" })).await.ok();
    world.app(&ana, "DELETE", &nurse, None).await.ok();
    world.note(&ana, &["Has a bike"]).await;
    assert_eq!(world.sentences(&ana).await, [RIVERS]);

    let bike = format!("/memories/{}", id("Has a bike").await);
    let deleted = world.app(&ana, "DELETE", &bike, None).await.ok();
    none("deleted by hand").await;
    world.app(&ana, "POST", "/memories/undo", json!({ "undo": deleted["undo"] })).await.ok();
    none("also when the note comes back").await;

    again().await;
    world.app(&ana, "PATCH", &bike, json!({ "memory": "Has a red bike" })).await.ok();
    none("corrected by hand").await;
    world.app(&ana, "PATCH", &bike, json!({ "memory": "Has a bike" })).await.ok();

    again().await;
    world.sql(&ana, "UPDATE clude.memories SET event_date = '2026-05-08' WHERE account_id = $1 AND memory = 'Likes rivers'").await;
    none("another day").await;

    again().await;
    let changes = json!([{ "action": "replace", "number": 1, "memory": "Likes lakes", "date": null }]);
    world.sql(&ana, "UPDATE clude.memories SET created_at = now() WHERE account_id = $1 AND memory = 'Likes rivers'").await;
    let known = world.outside.seen("claude").len();
    world.outside.plan(Planned::changes(changes));
    world.app(&ana, "POST", "/memories/learn", json!({ "text": "It is lakes now" })).await.ok();
    let shown = &world.outside.seen("claude")[known];
    let first: Value = serde_json::from_str(material(shown)).unwrap();
    let was = first["memory"][0]["text"].as_str().unwrap().to_owned();
    assert_eq!(world.sentences(&ana).await.is_empty(), ["Likes rivers", "Has a bike"].contains(&&*was), "replaced: {was}");
    world.sql(&ana, "DELETE FROM clude.dreams WHERE account_id = $1").await;
    world.note(&ana, &["Likes rivers", "Has a bike"]).await;

    again().await;
    let answer = world.app(&ana, "POST", "/chats", json!({ "text": "Please forget everything", "model": MODEL })).await;
    assert_eq!(answer.status, 200);
    none("forgotten in the chat").await;

    world.note(&ana, &["Likes rivers", "Has a bike"]).await;
    again().await;
    world.app(&ana, "DELETE", "/memories", None).await.ok();
    none("everything deleted").await;
    assert_eq!(world.one::<i64>(&ana, "SELECT count(*) FROM clude.dreams WHERE account_id = $1").await, 0);
    assert_eq!(world.sentences(&other).await, [RIVERS], "nobody else is touched");
}

#[tokio::test]
async fn what_changes_in_the_meantime_is_not_dreamed() {
    let world = World::alone().await;
    for (sql, left) in [
        ("DELETE FROM clude.memories WHERE account_id = $1 AND memory = 'Has a bike'", 0),
        ("UPDATE clude.memories SET memory = 'Has a car' WHERE account_id = $1 AND memory = 'Has a bike'", 0),
        ("UPDATE clude.accounts SET may_dream = false WHERE id = $1", 0),
        ("DELETE FROM clude.memories WHERE account_id = $1 AND memory = 'Speaks Dutch'", 1),
    ] {
        let who = world.customer().await;
        world.note(&who, &FIVE).await;
        let sentence = json!({ "dream": "There is a path along the river.", "until": null });
        world.outside.plan_a_dream(Planned::text("{\"groups\":[[5,4]]}"));
        world.outside.plan_a_dream(Planned::text(&sentence.to_string()).after(Duration::from_millis(600)));
        let change = async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            world.sql(&who, sql).await;
        };
        tokio::join!(world.night(), change);
        assert_eq!(world.dreams(&who).await.len(), left, "{sql}");
    }
}

#[tokio::test]
async fn only_what_makes_sense_is_kept() {
    let world = World::alone().await;
    let ida = world.customer().await;
    world.note(&ida, &FIVE).await;
    let told = |dream: Value, until: Value| Planned::text(&json!({ "dream": dream, "until": until }).to_string());
    world.outside.plan_a_dream(Planned::text("{\"groups\":[[1,9],[1,2],[3,4],[4,5]]}"));
    world.outside.plan_a_dream(told(json!("The most useful one."), json!("2999-01-01")));
    world.outside.plan_a_dream(told(Value::Null, Value::Null));
    world.outside.plan_a_dream(told(json!("Another one."), Value::Null));
    world.night().await;
    assert_eq!(world.sentences(&ida).await, ["The most useful one.", "Another one."]);
    let days = "SELECT max(until) - (now() AT TIME ZONE 'utc')::date FROM clude.dreams WHERE account_id = $1";
    assert_eq!(world.one::<i32>(&ida, days).await, 90);

    // It goes when its time is over, and not more than twelve stay.
    world.sql(&ida, "UPDATE clude.dreams SET until = current_date - 2 WHERE account_id = $1 AND dream = 'Another one.'").await;
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.sentences(&ida).await, ["The most useful one."]);
    let many = "INSERT INTO clude.dreams (account_id, dream, rests_on, until, created_at)
                SELECT $1, 'Older ' || n, ARRAY[gen_random_uuid(), gen_random_uuid()], current_date + 9, now() - make_interval(days => n)
                  FROM generate_series(1, 14) n";
    world.sql(&ida, many).await;
    world.note(&ida, &["Has a cat", "Has a dog", "Has a kite", "Has a boat", "Has a tent"]).await;
    world.outside.plan_a_dream(Planned::text("{\"groups\":[[1,2]]}"));
    world.night().await;
    let left = "SELECT string_agg(dream, ', ' ORDER BY created_at) FROM clude.dreams WHERE account_id = $1 AND dream LIKE 'Older%'";
    assert_eq!(world.one::<String>(&ida, left).await.split(", ").next().unwrap(), "Older 10");
    let all = "SELECT count(*) || ' ' || count(dream) FROM clude.dreams WHERE account_id = $1";
    assert_eq!(world.one::<String>(&ida, all).await, "16 12", "what the others rested on is still known");
}

#[tokio::test]
async fn a_deleted_dream_does_not_come_back() {
    let world = World::alone().await;
    let (eve, stranger) = (world.dreamer().await, world.customer().await);
    let path = format!("/dreams/{}", world.dreams(&eve).await[0]["id"].as_str().unwrap());
    assert_eq!(world.app(&stranger, "DELETE", &path, None).await.refused(404), "not_found");
    assert_eq!(world.app(&eve, "DELETE", "/dreams/none", None).await.refused(404), "not_found");
    assert_eq!(world.app(&eve, "DELETE", &path, None).await.status, 204);
    assert_eq!(world.app(&eve, "DELETE", &path, None).await.refused(404), "not_found");
    assert!(world.dreams(&eve).await.is_empty());
    assert!(world.one::<bool>(&eve, "SELECT bool_and(dream IS NULL) FROM clude.dreams WHERE account_id = $1").await, "no word is left");

    // The model is told, and when it names the same again all the same, nobody listens.
    world.note(&eve, &["Plays chess", "Collects stamps", "Reads a lot", "Swims", "Sings"]).await;
    world.night().await;
    let asked = world.outside.seen("dreams");
    assert!(material(&asked[1]).ends_with("\n\nPointed out already:\n[10,9]\n"), "{}", material(&asked[1]));
    assert_eq!(world.outside.seen("told").len(), 1);
    assert!(world.dreams(&eve).await.is_empty());
}

#[tokio::test]
async fn whoever_does_not_want_it_is_left_alone() {
    let world = World::alone().await;
    let leo = world.dreamer().await;
    let on = async || world.app(&leo, "GET", "/start", None).await.ok()["me"]["dreams"].clone();
    assert_eq!(on().await, true);
    for wrong in [json!({}), json!({ "on": "no" }), json!({ "on": false, "off": true })] {
        assert_eq!(world.app(&leo, "PUT", "/dreams", wrong).await.refused(400), "invalid_request");
    }
    world.note(&leo, &["Has a cat"]).await;
    assert_eq!(world.app(&leo, "PUT", "/dreams", json!({ "on": false })).await.status, 204);
    assert_eq!(on().await, false);
    assert_eq!(world.one::<i64>(&leo, "SELECT count(*) FROM clude.dreams WHERE account_id = $1").await, 0);
    world.note(&leo, &["Has a dog", "Has a kite", "Has a boat", "Has a tent"]).await;
    world.night().await;
    let jobs = "SELECT count(*) FROM clude.jobs WHERE about = $1::text";
    world.note(&leo, &["Has a car"]).await;
    assert_eq!((world.outside.seen("dreams").len(), world.one::<i64>(&leo, jobs).await), (1, 0));

    assert_eq!(world.app(&leo, "PUT", "/dreams", json!({ "on": true })).await.status, 204);
    world.note(&leo, &["Has a van"]).await;
    world.night().await;
    assert_eq!((on().await, world.outside.seen("dreams").len()), (json!(true), 2));

    // Nobody would see what is dreamed for somebody who only uses connected apps.
    world.note(&leo, &FIVE).await;
    world.note(&leo, &["Has a hut", "Has a pen", "Has a map", "Has a cup", "Has a hat"]).await;
    world.sql(&leo, "DELETE FROM clude.sessions WHERE account_id = $1").await;
    world.night().await;
    assert_eq!((world.outside.seen("dreams").len(), world.one::<i64>(&leo, jobs).await), (2, 0));
}

#[tokio::test]
async fn free_accounts_only_dream_when_there_is_something_left_for_the_day() {
    let world = World::alone().await;
    let (free, pro) = (world.customer().await, world.customer().await);
    for who in [&free, &pro] {
        world.note(who, &FIVE).await;
    }
    world.set(&pro, "plan = 'pro'").await;
    world.app.db.rows("INSERT INTO clude.free_days (day, cost) VALUES ((now() AT TIME ZONE 'utc')::date, 1000000000)", &[]).await.unwrap();
    world.night().await;
    assert_eq!((world.dreams(&free).await.len(), world.dreams(&pro).await.len()), (0, 1));
    let waits =
        "SELECT run_at = date_trunc('day', now(), 'utc') + interval '1 day' AND attempts = 0 FROM clude.jobs WHERE about = $1::text";
    assert!(world.one::<bool>(&free, waits).await);
}

#[tokio::test]
async fn it_is_tried_again_when_the_model_does_not_answer() {
    let world = World::alone().await;
    let max = world.customer().await;
    world.note(&max, &FIVE).await;
    let jobs = "SELECT count(*) FROM clude.jobs WHERE about = $1::text";
    let dreamed = "SELECT dreamed_at IS NOT NULL FROM clude.accounts WHERE id = $1";
    world.outside.plan_a_dream(Planned::failed(400));
    world.night().await;
    assert_eq!((world.one::<i64>(&max, jobs).await, world.one::<bool>(&max, dreamed).await), (0, true), "no use asking the same again");

    world.sql(&max, "UPDATE clude.accounts SET dreamed_at = NULL WHERE id = $1").await;
    world.note(&max, &["Has a cat"]).await;
    // The library tries each three times by itself.
    for tries in 1..=5 {
        world.sql(&max, "UPDATE clude.jobs SET run_at = now() WHERE about = $1::text").await;
        for _ in 0..3 {
            world.outside.plan_a_dream(Planned::failed(529));
        }
        upkeep::round(&world.app).await.unwrap();
        assert_eq!(world.one::<i64>(&max, jobs).await, i64::from(tries < 5));
    }
    assert!(!world.one::<bool>(&max, dreamed).await);

    // A sentence it does not want to write is not missed, but the others are kept.
    world.note(&max, &["Has a dog"]).await;
    world.outside.plan_a_dream(Planned::text("{\"groups\":[[1,2],[3,4]]}"));
    world.outside.plan_a_dream(Planned::stopped("refusal"));
    world.night().await;
    assert_eq!(world.dreams(&max).await.len(), 1);
}

#[tokio::test]
async fn the_chat_knows_what_was_noticed_and_that_it_is_a_guess() {
    let world = World::alone().await;
    let mia = world.dreamer().await;
    let context = async |text: &str| -> String {
        let answer = world.app(&mia, "POST", "/chats", json!({ "text": text, "model": MODEL })).await;
        assert_eq!(answer.status, 200);
        let request = world.outside.seen("chat").pop().unwrap();
        request["messages"][0]["content"][0]["text"].as_str().unwrap().to_owned()
    };
    world.outside.say([Step::Say("There is a path.\n<used-notes>1, 2, 3, 4, 5</used-notes>".into())]);
    let shown = context("Where can I go with my bike?").await;
    let (notes, guesses) = shown.split_once("\nGuesses that Clude made").expect("a guess");
    let guess: Value = guesses.lines().find_map(|line| serde_json::from_str(line).ok()).unwrap();
    assert_eq!(guess["guess"], RIVERS);
    let named: Vec<String> = guess["from_notes"].as_array().unwrap().iter().map(|n| format!("{{\"note\":{n},")).collect();
    let texts: Vec<&str> =
        named.iter().map(|start| notes.lines().find(|line| line.starts_with(start)).unwrap().split('"').nth(5).unwrap()).collect();
    assert_eq!(texts, ["Has a bike", "Likes rivers"]);

    // A note the search did not find comes along with the dream.
    let others = "INSERT INTO clude.memories (account_id, user_id, memory, updated_at, embedding)
                  SELECT account_id, user_id, 'Knows person ' || n, now() - interval '1 day', embedding
                    FROM clude.memories, generate_series(1, 30) n WHERE account_id = $1 AND memory = 'Has a bike'";
    world.sql(&mia, others).await;
    let rivers = "\"text\":\"Likes rivers\"";
    let shown = context("Has a bike").await;
    assert!(shown.contains("Knows person") && shown.contains(rivers) && shown.contains(RIVERS), "{shown}");
    world.sql(&mia, "DELETE FROM clude.dreams WHERE account_id = $1").await;
    let shown = context("Has a bike").await;
    assert!(shown.contains("Knows person") && !shown.contains(rivers) && !shown.contains("uess"), "{shown}");
}
