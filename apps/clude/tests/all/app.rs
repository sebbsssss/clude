//! The app's own calls, as a browser makes them.

use serde_json::{Value, json};

use crate::world::{Answer, Customer, World};

fn cookie_of(answer: &Answer) -> String {
    answer.header("set-cookie").split(';').next().unwrap_or_default().to_owned()
}

async fn sign_in(world: &World, token: &str) -> Answer {
    let body = json!({ "token": token, "label": "ana@example.com" });
    world.call("POST", "/api/app/session", &[("origin", &world.site)], Some(&body)).await
}

#[tokio::test]
async fn signing_in_opens_an_account_and_signing_out_ends_the_visit() {
    let world = World::new().await;
    let nobody = world.call("GET", "/api/app/start", &[], None).await;
    assert_eq!(nobody.ok()["me"], Value::Null);
    assert_eq!(nobody.ok()["sign_in"]["app_id"], "clude-test");
    assert_eq!(world.call("GET", "/api/app/usage", &[], None).await.refused(401), "not_signed_in");

    let token = world.outside.privy.token("did:privy:ana-1", |_| {});
    let answer = sign_in(&world, &token).await;
    assert_eq!(answer.ok()["me"]["label"], "ana@example.com");
    assert_eq!(answer.ok()["usage"]["plan"], "free");
    assert_eq!(answer.ok()["usage"]["adds"], json!({ "used": 0, "limit": 2000 }));
    let whole = answer.header("set-cookie");
    assert!(whole.contains("HttpOnly") && whole.contains("SameSite=Lax") && whole.contains("Max-Age=2592000"), "{whole}");

    let cookie = cookie_of(&answer);
    let again = world.call("GET", "/api/app/start", &[("cookie", &cookie)], None).await;
    assert_eq!(again.ok()["me"]["label"], "ana@example.com");
    // The browser gets it once more, so that it lasts another 30 days from now.
    assert_eq!(cookie_of(&again), cookie);

    let left = world.call("DELETE", "/api/app/session", &[("cookie", &cookie), ("origin", &world.site)], None).await;
    assert_eq!(left.status, 204);
    assert!(left.header("set-cookie").contains("Max-Age=0"));
    assert_eq!(world.call("GET", "/api/app/usage", &[("cookie", &cookie)], None).await.refused(401), "not_signed_in");
}

#[tokio::test]
async fn the_same_login_leads_to_the_same_account() {
    let world = World::new().await;
    let token = world.outside.privy.token("did:privy:twice-1", |_| {});
    let first = cookie_of(&sign_in(&world, &token).await);
    let second = cookie_of(&sign_in(&world, &token).await);
    assert_ne!(first, second);
    let add = json!({ "memory": "Plays the cello" });
    world.call("POST", "/api/app/memories", &[("cookie", &first), ("origin", &world.site)], Some(&add)).await.ok();
    let seen = world.call("GET", "/api/app/memories", &[("cookie", &second)], None).await.ok();
    assert_eq!(seen["results"][0]["memory"], "Plays the cello");
}

#[tokio::test]
async fn only_fresh_tokens_from_privy_for_this_site_open_the_door() {
    let world = World::new().await;
    let privy = &world.outside.privy;
    let id = "did:privy:mallory-1";
    let wrong = [
        privy.token(id, |c| c["aud"] = "another-app".into()),
        privy.token(id, |c| c["iss"] = "evil.example".into()),
        privy.token(id, |c| c["exp"] = 1_000.into()),
        privy.token(id, |c| c["iat"] = 1_000.into()),
        privy.token(id, |c| c["sub"] = "someone".into()),
        privy.token(id, |c| drop(c.as_object_mut().unwrap().remove("aud"))),
        // Signed by somebody else, with the right name on it.
        crate::stand_ins::StandIns::start().await.privy.token(id, |_| {}),
        "x".into(),
    ];
    for token in wrong {
        assert_eq!(sign_in(&world, &token).await.refused(401), "sign_in_failed");
    }
    let unsigned = {
        let real = privy.token(id, |_| {});
        let parts: Vec<&str> = real.split('.').collect();
        // {"alg":"none","kid":"stand-in"}
        format!("eyJhbGciOiJub25lIiwia2lkIjoic3RhbmQtaW4ifQ.{}.", parts[1])
    };
    assert_eq!(sign_in(&world, &unsigned).await.refused(401), "sign_in_failed");
    // However many tokens come in, Privy is asked for its keys only once.
    assert_eq!(world.outside.seen("privy-keys").len(), 1);
}

#[tokio::test]
async fn other_sites_cannot_use_a_signed_in_browser() {
    let world = World::new().await;
    let ana = world.customer().await;
    let body = json!({ "memory": "Was here" });
    let cookie = world.cookie(&ana);
    for origin in ["https://evil.example", "null"] {
        let answer = world.call("POST", "/api/app/memories", &[("cookie", &cookie), ("origin", origin)], Some(&body)).await;
        assert_eq!(answer.refused(403), "wrong_origin");
    }
    assert_eq!(world.call("POST", "/api/app/memories", &[("cookie", &cookie)], Some(&body)).await.refused(403), "wrong_origin");
    assert_eq!(world.app(&ana, "GET", "/memories", None).await.ok()["results"], json!([]));
}

#[tokio::test]
async fn memories_can_be_added_found_changed_and_deleted_by_hand() {
    let world = World::new().await;
    let ana = world.customer().await;
    let added = world.app(&ana, "POST", "/memories", json!({ "memory": "I live in Berlin. ", "event_date": "2024-02-01" })).await.ok();
    assert_eq!((&added["event"], &added["note"]["memory"]), (&json!("ADD"), &json!("I live in Berlin.")));
    assert_eq!((&added["note"]["source"], &added["note"]["event_date"]), (&json!("you"), &json!("2024-02-01")));
    let id = added["note"]["id"].as_str().unwrap().to_owned();
    let again = world.app(&ana, "POST", "/memories", json!({ "memory": "I live in Berlin." })).await.ok();
    assert_eq!((&again["event"], &again["note"]["id"]), (&json!("NONE"), &json!(id)));

    let found = world.app(&ana, "POST", "/memories/search", json!({ "query": "Which town?" })).await.ok();
    assert_eq!(found["results"][0]["memory"], "I live in Berlin.");
    let changed = world.app(&ana, "PATCH", &format!("/memories/{id}"), json!({ "memory": "I live in Porto." })).await.ok();
    assert_eq!(
        (&changed["memory"], &changed["event_date"], &changed["source"]),
        (&json!("I live in Porto."), &json!("2024-02-01"), &json!("you"))
    );
    let versions = world.app(&ana, "GET", &format!("/memories/{id}/history"), None).await.ok();
    assert_eq!(versions["results"].as_array().unwrap().len(), 2);

    assert_eq!(world.app(&ana, "DELETE", &format!("/memories/{id}"), None).await.ok()["deleted"], 1);
    assert_eq!(world.app(&ana, "DELETE", &format!("/memories/{id}"), None).await.refused(404), "not_found");
    assert_eq!(world.app(&ana, "PATCH", "/memories/x", json!({ "memory": "a" })).await.refused(404), "not_found");

    let usage = world.app(&ana, "GET", "/usage", None).await.ok();
    // Two adds and one change. What did not exist cost nothing.
    assert_eq!((&usage["adds"]["used"], &usage["searches"]["used"]), (&json!(3), &json!(1)));
}

#[tokio::test]
async fn a_note_deleted_by_mistake_comes_back_as_it_was() {
    let world = World::new().await;
    let (ana, eve) = (world.customer().await, world.customer().await);
    // From somebody's program, about somebody else, with labels.
    let body = json!({ "content": "Met Ben at the port", "summary": "Met Ben", "related_user": "ben", "tags": ["trip"] });
    world.call("POST", "/api/cortex/store", &[("authorization", &format!("Bearer {}", ana.key))], Some(&body)).await.ok();
    let puppy = world.app(&ana, "POST", "/memories", json!({ "memory": "Has a puppy", "event_date": "2024-02-01" })).await.ok();
    let path = format!("/memories/{}", puppy["note"]["id"].as_str().unwrap());
    for now in ["Has a \"young\" dog", "Has a dog"] {
        world.app(&ana, "PATCH", &path, json!({ "memory": now })).await.ok();
    }
    world.sql(&ana, "UPDATE clude.memories SET created_at = '2025-01-01Z', updated_at = '2025-01-02Z', said_at = '2025-01-01Z' WHERE account_id = $1").await;
    // Who brings something back says it now. Everything else is as it was, also its number in the old API.
    let all = "SELECT coalesce(jsonb_agg(to_jsonb(m) - 'said_at' || jsonb_build_object('before', (
                        SELECT jsonb_agg(to_jsonb(h) - 'id' ORDER BY h.id) FROM clude.memory_history h WHERE h.memory_id = m.id
                      ), 'number', (SELECT number FROM clude.memory_numbers n WHERE n.memory_id = m.id)) ORDER BY memory), '[]')
                 FROM clude.memories m WHERE account_id = $1";
    let all = async || -> Value { world.app.db.one(all, clude::params![ana.account]).await.unwrap().get(0) };
    let before = all().await;
    assert_eq!(before[0]["before"].as_array().unwrap().len(), 2);
    assert!(before[1]["number"].is_i64());
    // Also when there is no room for anything new.
    world.set(&ana, "max_memories = 1").await;

    for note in before.as_array().unwrap() {
        let gone = world.app(&ana, "DELETE", &format!("/memories/{}", note["id"].as_str().unwrap()), None).await.ok();
        assert_eq!(all().await.as_array().unwrap().len(), 1);
        let undo = gone["undo"].as_str().unwrap().to_owned();
        let bring_back = async |who: &Customer, undo: &str| world.app(who, "POST", "/memories/undo", json!({ "undo": undo })).await;
        // Only what was deleted here, only by whoever deleted it, and only once.
        assert_eq!(bring_back(&eve, &undo).await.refused(409), "too_late");
        assert_eq!(bring_back(&ana, &undo.replace("Has", "Had").replace("Met", "Saw")).await.refused(409), "too_late");
        assert_eq!(bring_back(&ana, "{}").await.refused(409), "too_late");
        assert_eq!(bring_back(&ana, &undo).await.ok()["note"]["memory"], note["memory"]);
        assert_eq!(all().await, before);
        assert_eq!(bring_back(&ana, &undo).await.refused(409), "too_late");
    }
    let usage = world.app(&ana, "GET", "/usage", None).await.ok();
    assert_eq!((&usage["adds"]["used"], &usage["memories"]["used"]), (&json!(4), &json!(2)), "bringing back costs nothing");
    assert_eq!(world.app(&eve, "GET", "/usage", None).await.ok()["memories"]["used"], 0);
}

#[tokio::test]
async fn a_long_note_with_a_long_past_comes_back_too() {
    let world = World::new().await;
    let ana = world.customer().await;
    let note = world.app(&ana, "POST", "/memories", json!({ "memory": "😀".repeat(8_000) })).await.ok()["note"].clone();
    let path = format!("/memories/{}", note["id"].as_str().unwrap());
    for n in 0..20 {
        world.app(&ana, "PATCH", &path, json!({ "memory": format!("{n}{}", "😀".repeat(7_990)) })).await.ok();
    }
    let undo = world.app(&ana, "DELETE", &path, None).await.ok()["undo"].clone();
    assert!(undo.as_str().unwrap().len() > 1_100_000);
    assert_eq!(world.app(&ana, "POST", "/memories/undo", json!({ "undo": undo })).await.ok()["note"]["id"], note["id"]);
    // A character the database cannot keep.
    assert_eq!(world.app(&ana, "POST", "/memories/undo", json!({ "undo": "a\u{0}b" })).await.refused(400), "invalid_request");
}

#[tokio::test]
async fn a_note_deleted_at_the_same_moment_is_not_added_and_costs_nothing() {
    let world = World::new().await;
    let ana = world.customer().await;
    // As if the deletion came between the beginning of the call and the writing.
    let deleted = "INSERT INTO clude.wipes (account_id, user_id, agent_id, app_id, run_id, memory, at)
                     VALUES ($1, ' me', '', '', '', md5('Has a dog'), now() + interval '2 seconds')";
    world.sql(&ana, deleted).await;
    assert_eq!(world.app(&ana, "POST", "/memories", json!({ "memory": "Has a dog" })).await.refused(409), "just_deleted");
    assert_eq!(world.app(&ana, "GET", "/usage", None).await.ok()["adds"]["used"], 0);
}

#[tokio::test]
async fn a_text_from_another_assistant_can_be_taken_over() {
    let world = World::new().await;
    let ana = world.customer().await;
    let text = "I live in Lisbon.\nI have two cats.";
    let learned = world.app(&ana, "POST", "/memories/learn", json!({ "text": text })).await.ok();
    assert_eq!(learned["results"].as_array().unwrap().len(), 2);
    let list = world.app(&ana, "GET", "/memories", None).await.ok();
    assert_eq!(list["results"][0]["source"], "import");
    assert_eq!(world.app(&ana, "DELETE", "/memories", None).await.ok(), json!({ "deleted": 2 }));
    assert_eq!(world.app(&ana, "GET", "/memories", None).await.ok()["results"], json!([]));
}

#[tokio::test]
async fn developers_see_what_is_known_about_the_people_in_their_app() {
    let world = World::new().await;
    let dev = world.customer().await;
    for (who, text) in [("mia", "I love tea"), ("ben", "I like snow"), ("ben", "I have a dog")] {
        world.api(&dev, "POST", "/memories", json!({ "user_id": who, "messages": text })).await.ok();
    }
    world.app(&dev, "POST", "/memories", json!({ "memory": "Builds apps" })).await.ok();

    let people = world.app(&dev, "GET", "/people", None).await.ok();
    let names: Vec<_> = people["results"].as_array().unwrap().iter().map(|p| (&p["user_id"], &p["memories"])).collect();
    assert_eq!(names, [(&json!("ben"), &json!(2)), (&json!("mia"), &json!(1))]);
    let usage = world.app(&dev, "GET", "/usage", None).await.ok();
    assert_eq!((&usage["memories"]["used"], &usage["memories"]["own"]), (&json!(4), &json!(1)));

    let mias = world.app(&dev, "GET", "/memories?user_id=mia", None).await.ok();
    let id = mias["results"][0]["id"].as_str().unwrap().to_owned();
    // The own memory and that of others are two different doors.
    assert_eq!(world.app(&dev, "DELETE", &format!("/memories/{id}"), None).await.refused(404), "not_found");
    world.app(&dev, "DELETE", &format!("/memories/{id}?user_id=mia"), None).await.ok();
    assert_eq!(world.app(&dev, "DELETE", "/memories?user_id=ben", None).await.ok(), json!({ "deleted": 2 }));
    let own = world.app(&dev, "GET", "/memories", None).await.ok();
    assert_eq!(own["results"].as_array().unwrap().len(), 1);
    assert_eq!(world.app(&dev, "GET", "/memories?user_id=%20me", None).await.refused(400), "invalid_request");
    assert_eq!(world.app(&dev, "GET", "/memories?userid=mia", None).await.refused(400), "invalid_request");
}

#[tokio::test]
async fn keys_are_shown_once_and_stop_working_when_deleted() {
    let world = World::new().await;
    let dev = world.customer().await;
    let made = world.app(&dev, "POST", "/keys", json!({ "name": "Laptop" })).await.ok();
    let key = made["key"].as_str().unwrap().to_owned();
    let use_it = async || world.call("GET", "/api/v1/usage", &[("authorization", &format!("Bearer {key}"))], None).await;
    use_it().await.ok();
    let list = world.app(&dev, "GET", "/keys", None).await;
    assert!(!list.text.contains(&key));
    assert_eq!(list.ok()["results"][0]["name"], "Laptop");
    let id = made["about"]["id"].as_str().unwrap().to_owned();

    // Somebody else cannot delete it.
    let other = world.customer().await;
    assert_eq!(world.app(&other, "DELETE", &format!("/keys/{id}"), None).await.refused(404), "not_found");
    assert_eq!(world.app(&dev, "DELETE", &format!("/keys/{id}"), None).await.status, 204);
    assert_eq!(use_it().await.refused(401), "invalid_key");
}

#[tokio::test]
async fn own_wishes_for_the_chat_are_kept() {
    let world = World::new().await;
    let ana = world.customer().await;
    let set = async |text: &str| world.app(&ana, "PUT", "/instructions", json!({ "instructions": text })).await;
    assert_eq!(set(" Short answers, please. ").await.status, 204);
    let me = world.app(&ana, "GET", "/start", None).await.ok();
    assert_eq!(me["me"]["instructions"], "Short answers, please.");
    assert_eq!(set(&"x".repeat(2001)).await.refused(400), "invalid_request");
    assert_eq!(set("").await.status, 204);
}
