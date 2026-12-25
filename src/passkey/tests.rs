//! One approval, one signature, through the real session: with the question
//! in Relay's viewer and with one from latch. spec/p5/passkey.qnt covers the
//! signer alone (src/passkey/p5.rs), and passkey.test.ts a real browser.
use super::*;
use crate::{
    Message, Peer, latch, oplog,
    tests::{admitted, last, latched},
};
use ed25519_dalek::SigningKey as LatchKey;
use latch_seam::{sign::sign_envelope, types::PayloadType};
use p256::ecdsa::{VerifyingKey, signature::Verifier};
use std::{collections::HashMap, sync::Mutex};
use tokio::sync::mpsc;

type Lines = mpsc::Receiver<V>;

/// A store that lives as long as the test.
#[derive(Default)]
struct Memory(Mutex<HashMap<String, Vec<u8>>>);
impl Memory {
    fn names(&self) -> Vec<String> {
        self.0.lock().unwrap().keys().cloned().collect()
    }
}
impl Keys for Memory {
    fn load(&self, credential: &str) -> Result<SigningKey> {
        let all = self.0.lock().unwrap();
        let bytes = all.get(credential).context("The passkey's key is gone")?;
        SigningKey::from_slice(bytes).map_err(|_| anyhow!("damaged"))
    }
    fn save(&self, credential: &str, key: &SigningKey) -> Result<()> {
        let mut all = self.0.lock().unwrap();
        all.insert(credential.into(), key.to_bytes().to_vec());
        Ok(())
    }
    fn delete(&self, credential: &str) -> Result<()> {
        self.0.lock().unwrap().remove(credential);
        Ok(())
    }
}

/// Gives the session's browser a passkey for each of these accounts.
fn give(s: &mut Session, accounts: &[(&str, &str)]) -> Result<Vec<Passkey>> {
    let keys = Memory::default();
    let mut all = vec![];
    for (rp_id, account) in accounts {
        let made = make(&New {
            challenge: b64url_encode(&[0; 32]),
            rp_id: (*rp_id).into(),
            origin: format!("https://{rp_id}"),
            account: (*account).into(),
            user: b64url_encode(account.as_bytes()),
            peer: 0,
            made: None,
            given: false,
        })?;
        keys.save(&made.passkey.credential, &made.key)?;
        all.push(made.passkey);
    }
    change(&s.dir, |book| {
        book.on = true;
        book.passkeys = all.clone();
        Ok(())
    })?;
    s.passkeys.keys = Arc::new(keys);
    Ok(all)
}

const SITE: &str = "https://site.example";
fn from(origin: &str, top: bool) -> V {
    json!({"remoteDesktopClientOverride":{"origin":origin,"sameOriginWithAncestors":top}})
}
/// A page's request to sign in, as the driver passes it on.
fn get(request: u64, more: V) -> V {
    let mut details = json!({"challenge":b64url_encode(&[request as u8; 32]),
        "rpId":"site.example","userVerification":"preferred","timeout":60000,
        "extensions":from(SITE, true)});
    for (k, v) in more.as_object().into_iter().flatten() {
        details[k] = v.clone();
    }
    json!({"passkey":{"request":request,"kind":"get","details":details}})
}
fn create(request: u64, more: V) -> V {
    let mut details = json!({"challenge":b64url_encode(&[request as u8; 32]),
        "rp":{"id":"site.example","name":"Site"},
        "user":{"id":b64url_encode(b"u"),"name":"agent@site.example","displayName":"Agent"},
        "pubKeyCredParams":[{"type":"public-key","alg":-7}],"timeout":60000,
        "extensions":from(SITE, true)});
    for (k, v) in more.as_object().into_iter().flatten() {
        details[k] = v.clone();
    }
    json!({"passkey":{"request":request,"kind":"create","details":details}})
}
/// Everything the driver was told about passkeys since the last look.
fn told(driver: &mut Lines) -> Vec<V> {
    std::iter::from_fn(|| driver.try_recv().ok())
        .filter_map(|mut v| v.get_mut("passkey").map(V::take))
        .collect()
}
fn refused(request: u64) -> V {
    json!({"request":request,"error":"NotAllowedError"})
}
fn person(s: &mut Session, id: Id) -> Result<mpsc::Receiver<Message>> {
    person_at(s, id, None)
}
/// A person whose viewer runs on the paired device `from`.
fn person_at(s: &mut Session, id: Id, from: Option<&str>) -> Result<mpsc::Receiver<Message>> {
    let (tx, rx) = mpsc::channel(64);
    let peer = Peer {
        role: Role::Viewer,
        tx,
        sent: 0,
        waiting: false,
        watch: false,
        hidden: false,
        bound: None,
        from: from.map(String::from),
    };
    s.event(Event::Join(id, peer))?;
    Ok(rx)
}
/// What a person who answered was told.
fn heard(replies: &mut mpsc::Receiver<Message>) -> Option<V> {
    std::iter::from_fn(|| replies.try_recv().ok())
        .filter_map(|m| match m {
            Message::Text(t) => serde_json::from_str::<V>(&t).ok(),
            _ => None,
        })
        .filter(|v| v["id"] == 1)
        .last()
}
fn answer_as(s: &mut Session, id: Id, step: &V, yes: bool) -> Result<()> {
    let epoch = s.epoch.clone();
    s.event(Event::Request(
        id,
        json!({"op":"answer","id":1,"epoch":epoch,"step":step,"approve":yes}),
    ))
}
/// Checks an answer as the site would. Returns its flags and counter.
fn verify(p: &Passkey, answer: &V, request: u64) -> Result<(u8, u32)> {
    let part = |name: &str| -> Result<Vec<u8>> {
        let text = answer["response"][name].as_str().context("missing")?;
        b64url_decode(text).map_err(|tag| anyhow!("{tag}"))
    };
    let (client, data) = (part("clientDataJSON")?, part("authenticatorData")?);
    let public = b64url_decode(&p.public_key).map_err(|tag| anyhow!("{tag}"))?;
    let public = VerifyingKey::from_sec1_bytes(&public)?;
    let signature = Signature::from_der(&part("signature")?)?;
    public.verify(&[&data[..], &sha256(&client)].concat(), &signature)?;
    let client: V = serde_json::from_slice(&client)?;
    let challenge = b64url_encode(&[request as u8; 32]);
    assert_eq!(
        client,
        json!({"type":"webauthn.get","challenge":challenge,"origin":SITE,"crossOrigin":false})
    );
    assert_eq!(answer["id"], *p.id);
    assert_eq!(answer["response"]["userHandle"], *p.user);
    assert_eq!(data[..32], sha256(p.rp_id.as_bytes()));
    Ok((data[32], u32::from_be_bytes(data[33..].try_into()?)))
}
fn states(s: &Session) -> Result<Vec<(String, V)>> {
    let text = fs::read_to_string(s.dir.join(oplog::FILE))?;
    let lines = text.lines().map(|l| Ok(serde_json::from_str::<V>(l)?));
    let lines: Vec<V> = lines.collect::<Result<_>>()?;
    let passkeys = lines.into_iter().filter(|v| v["ticket"].is_null());
    Ok(passkeys
        .map(|v| {
            (
                v["state"].as_str().unwrap_or("").into(),
                v["receipt"].clone(),
            )
        })
        .collect())
}
fn names(states: &[(String, V)]) -> Vec<&str> {
    states.iter().map(|(s, _)| s.as_str()).collect()
}

#[test]
fn one_yes_in_the_viewer_gives_one_signature() -> Result<()> {
    let (account, mut s, mut driver, _replies) = admitted()?;
    let p = give(&mut s, &[("site.example", "agent")])?.remove(0);
    let mut viewer = person(&mut s, 2)?;
    s.driver_event(get(7, json!({})))?;
    assert_eq!(told(&mut driver), Vec::<V>::new(), "a person comes first");
    let question = s.question();
    assert_eq!(question["class"], "passkey");
    assert_eq!(question["agent"], "a");
    assert_eq!(question["site"], SITE);
    assert_eq!(question["account"], "agent");
    assert_eq!(s.status()["passkey"], json!({"waiting":SITE}));
    let shown = std::iter::from_fn(|| viewer.try_recv().ok()).last();
    let shown: V = serde_json::from_str(&shown.context("told")?.into_text()?)?;
    assert_eq!(shown["asks"], question);
    let step = question["step"].clone();
    // An agent cannot answer, whatever it sends.
    answer_as(&mut s, 1, &step, true)?;
    assert_eq!(told(&mut driver), Vec::<V>::new());
    answer_as(&mut s, 2, &step, true)?;
    // Every other way to use the same yes, or the same request, again.
    answer_as(&mut s, 2, &step, true)?;
    s.driver_event(get(7, json!({})))?;
    let mut lines = told(&mut driver);
    assert_eq!(lines.pop(), Some(refused(7)), "still busy with the first");
    assert_eq!(lines.len(), 1, "{lines:?}");
    let (flags, counter) = verify(&p, &lines[0]["response"], 7)?;
    // A viewer knows a device, not a person, so the site is not told so.
    assert_eq!((flags, counter), (PRESENT, 1));
    s.driver_event(json!({"passkey":{"request":7,"returned":true}}))?;
    assert!(!s.passkeys.busy() && s.question().is_null());
    assert_eq!(s.status().get("passkey"), None);
    answer_as(&mut s, 2, &step, true)?;
    assert_eq!(told(&mut driver), Vec::<V>::new());
    let log = states(&s)?;
    assert_eq!(
        names(&log),
        ["admitted", "awaiting", "dispatching", "done"],
        "each on disk"
    );
    let receipt = &log[3].1;
    assert_eq!(receipt["credential"], *p.credential);
    assert_eq!(receipt["rp_id"], "site.example");
    assert_eq!(
        read(&s.dir)?.used,
        [receipt["approval_id"].as_str().unwrap()]
    );
    // The action in flight was no part of it.
    assert_eq!(s.last["state"], "admitted");
    fs::remove_dir_all(account)?;
    Ok(())
}

#[test]
fn a_removed_device_approves_nothing() -> Result<()> {
    let (account, mut s, mut driver, _replies) = admitted()?;
    give(&mut s, &[("site.example", "agent")])?;
    let file = s.dir.join("devices.json");
    let phone = "0a1b2c3d";
    fs::write(
        &file,
        json!({"devices":[{"id":phone}],"removed":[]}).to_string(),
    )?;
    let _viewer = person_at(&mut s, 2, Some(phone))?;
    s.driver_event(get(7, json!({})))?;
    let step = s.question()["step"].clone();
    fs::write(
        &file,
        json!({"devices":[],"removed":[{"id":phone}]}).to_string(),
    )?;
    answer_as(&mut s, 2, &step, true)?;
    assert_eq!(told(&mut driver), Vec::<V>::new());
    assert!(read(&s.dir)?.used.is_empty());
    // It still waits for someone who may.
    let _viewer = person(&mut s, 3)?;
    answer_as(&mut s, 3, &step, true)?;
    assert_eq!(told(&mut driver).len(), 1);
    fs::remove_dir_all(account)?;
    Ok(())
}

#[test]
fn a_request_nobody_may_approve_is_refused_at_once() -> Result<()> {
    let (account, mut s, mut driver, _replies) = admitted()?;
    let all = give(
        &mut s,
        &[
            ("site.example", "one"),
            ("site.example", "two"),
            ("other.example", "three"),
        ],
    )?;
    let _viewer = person(&mut s, 2)?;
    let only = |p: &Passkey| json!({"allowCredentials":[{"type":"public-key","id":p.id}]});
    let mut no = |s: &mut Session, more: V, why: &str| -> Result<()> {
        s.driver_event(get(9, more.clone()))?;
        assert_eq!(told(&mut driver), [refused(9)], "{more}");
        assert_eq!(s.status()["passkey"]["refused"], why, "{more}");
        assert!(s.question().is_null());
        Ok(())
    };
    no(&mut s, json!({}), SEVERAL)?;
    no(&mut s, only(&all[2]), NONE)?;
    no(&mut s, json!({"rpId":"nowhere.example"}), NONE)?;
    let mut strict = only(&all[1]);
    strict["userVerification"] = json!("required");
    no(&mut s, strict, UNVERIFIED)?;
    // The browser checks this too. Neither side trusts the other to.
    no(&mut s, json!({"rpId":"other.example"}), ELSEWHERE)?;
    for extensions in [from(SITE, false), json!({}), V::Null] {
        no(&mut s, json!({"extensions":extensions}), ELSEWHERE)?;
    }
    for challenge in [json!("AAAA"), V::Null] {
        let mut more = only(&all[0]);
        more["challenge"] = challenge;
        no(&mut s, more, ELSEWHERE)?;
    }
    change(&s.dir, |book| {
        book.on = false;
        Ok(())
    })?;
    no(&mut s, only(&all[0]), OFF)?;
    fs::write(s.dir.join(FILE), "{")?;
    assert!(on(&s.dir), "so that the browser still asks here");
    no(&mut s, only(&all[0]), OFF)?;
    // A person signs in with their own, on their own device.
    fs::remove_file(s.dir.join(FILE))?;
    let all = give(&mut s, &[("site.example", "one")])?;
    s.change(Control::Human(2), "take")?;
    no(&mut s, only(&all[0]), ELSEWHERE)?;
    fs::remove_dir_all(account)?;
    Ok(())
}

#[test]
fn a_site_with_two_accounts_gets_the_one_it_named() -> Result<()> {
    let (account, mut s, mut driver, _replies) = admitted()?;
    let all = give(&mut s, &[("site.example", "one"), ("site.example", "two")])?;
    let _viewer = person(&mut s, 2)?;
    let more = json!({"allowCredentials":[{"type":"public-key","id":all[1].id}]});
    s.driver_event(get(3, more))?;
    let question = s.question();
    assert_eq!(question["account"], "two");
    answer_as(&mut s, 2, &question["step"], true)?;
    verify(&all[1], &told(&mut driver)[0]["response"], 3)?;
    let counters = read(&s.dir)?.passkeys;
    assert_eq!((counters[0].counter, counters[1].counter), (0, 1));
    fs::remove_dir_all(account)?;
    Ok(())
}

/// Whatever ends the wait, the page is refused, and a late yes is too late.
#[test]
fn a_late_yes_signs_nothing() -> Result<()> {
    type End = fn(&mut Session) -> Result<()>;
    let ends: [(&str, End); 8] = [
        ("approval_denied", |s| {
            let step = s.question()["step"].clone();
            answer_as(s, 2, &step, false)
        }),
        ("revalidation_failed", |s| {
            s.driver_event(json!({"passkey":{"request":5,"canceled":true}}))
        }),
        ("epoch_changed", |s| s.driver_event(json!({"changed":true}))),
        ("takeover", |s| s.change(Control::Human(2), "take")),
        ("epoch_changed", |s| s.event(Event::Gone(1))),
        ("revoked", |s| {
            let account = s.dir.parent().context("account")?;
            fs::remove_file(account.join("grants.json"))?;
            s.lapse()
        }),
        ("approval_expired", |s| {
            s.passkeys.open.as_mut().context("open")?.until = now_ms();
            s.lapse()
        }),
        ("revalidation_failed", |s| {
            // Turned off, or the passkey removed, while the person looks.
            change(&s.dir, |book| {
                book.passkeys.clear();
                Ok(())
            })?;
            let step = s.question()["step"].clone();
            answer_as(s, 2, &step, true)
        }),
    ];
    for (reason, end) in ends {
        let (account, mut s, mut driver, _replies) = admitted()?;
        give(&mut s, &[("site.example", "agent")])?;
        let _viewer = person(&mut s, 2)?;
        s.driver_event(get(5, json!({})))?;
        let step = s.question()["step"].clone();
        assert!(step.is_string());
        end(&mut s).with_context(|| reason.to_owned())?;
        let said = told(&mut driver);
        if said.is_empty() {
            assert_eq!(
                reason, "revalidation_failed",
                "only one that left hears none"
            );
        } else {
            assert_eq!(said, [refused(5)], "{reason}");
        }
        answer_as(&mut s, 2, &step, true)?;
        assert_eq!(told(&mut driver), Vec::<V>::new(), "{reason}");
        assert!(!s.passkeys.busy());
        let log = states(&s)?;
        let (state, receipt) = log.last().context("logged")?;
        assert_eq!(
            (state.as_str(), &receipt["reason"]),
            ("refused", &json!(reason))
        );
        let book = read(&s.dir)?;
        assert!(book.used.is_empty() && book.passkeys.iter().all(|p| p.counter == 0));
        fs::remove_dir_all(account)?;
    }
    Ok(())
}

#[test]
fn a_revoke_just_before_the_yes_wins() -> Result<()> {
    let (account, mut s, mut driver, _replies) = admitted()?;
    give(&mut s, &[("site.example", "agent")])?;
    let mut viewer = person(&mut s, 2)?;
    s.driver_event(get(5, json!({})))?;
    // Before any look of the session's own.
    fs::remove_file(account.join("grants.json"))?;
    let step = s.question()["step"].clone();
    answer_as(&mut s, 2, &step, true)?;
    assert_eq!(told(&mut driver), [refused(5)]);
    let reply = heard(&mut viewer).context("a reply")?;
    assert!(reply["error"].is_string(), "not told that it worked");
    assert!(read(&s.dir)?.used.is_empty());
    fs::remove_dir_all(account)?;
    Ok(())
}

/// Relay started again on what is on disk now: a copy, so `s` can go on.
fn restarted(s: &Session) -> Result<(Session, Lines)> {
    let dir = s.dir.with_file_name(format!("again-{}", fresh()));
    fs::create_dir(&dir)?;
    for file in fs::read_dir(&s.dir)? {
        let file = file?;
        if file.file_type()?.is_file() {
            fs::copy(file.path(), dir.join(file.file_name()))?;
        }
    }
    let (tx, rx) = mpsc::channel(64);
    Ok((Session::new(dir, tx, vec!["inspect".into()])?, rx))
}

#[test]
fn a_crash_never_gives_a_second_signature() -> Result<()> {
    let (account, mut s, mut driver, _replies) = admitted()?;
    s.driver_event(json!({"error":true,"refused":"x"}))?;
    let p = give(&mut s, &[("site.example", "agent")])?.remove(0);
    let _viewer = person(&mut s, 2)?;
    s.driver_event(get(5, json!({})))?;
    // While the person was asked: nothing was signed, and it says so.
    let (again, _) = restarted(&s)?;
    assert_eq!(states(&again)?.last().context("line")?.0, "refused");
    assert!(again.control == Control::Agent);

    let step = s.question()["step"].clone();
    answer_as(&mut s, 2, &step, true)?;
    verify(&p, &told(&mut driver)[0]["response"], 5)?;
    let (again, _) = restarted(&s)?;
    // The site may have had it, so a person looks before an agent goes on.
    assert_eq!(states(&again)?.last().context("line")?.0, "unknown");
    assert!(again.control == Control::Paused);
    let book = read(&s.dir)?;
    assert_eq!((book.used.len(), book.passkeys[0].counter), (1, 1));
    // The passkey's operation is no action's receipt.
    assert_ne!(again.last["state"], "unknown");
    fs::remove_dir_all(account)?;
    Ok(())
}

#[test]
fn a_page_that_never_took_its_answer_leaves_the_outcome_unknown() -> Result<()> {
    for hears in [true, false] {
        let (account, mut s, mut driver, _replies) = admitted()?;
        give(&mut s, &[("site.example", "agent")])?;
        let mut viewer = person(&mut s, 2)?;
        s.driver_event(get(5, json!({})))?;
        let step = s.question()["step"].clone();
        answer_as(&mut s, 2, &step, true)?;
        assert_eq!(told(&mut driver).len(), 1);
        let reply = heard(&mut viewer).context("a reply")?;
        assert_eq!(reply["result"]["approved"], true);
        // A change of control then takes nothing back.
        s.change(Control::Human(2), "take")?;
        assert_eq!(told(&mut driver), Vec::<V>::new());
        assert_eq!(states(&s)?.last().context("line")?.0, "dispatching");
        if hears {
            s.driver_event(json!({"passkey":{"request":5,"returned":false}}))?;
        } else {
            s.passkeys.open.as_mut().context("open")?.until = now_ms();
            s.lapse()?;
        }
        assert_eq!(states(&s)?.last().context("line")?.0, "unknown");
        assert!(!s.passkeys.busy());
        fs::remove_dir_all(account)?;
    }
    Ok(())
}

/// latch's own signed answer to the request it was sent.
fn approval(request: &V, more: &V) -> Result<V> {
    let mut a = json!({"type":"passkey_approval","approval_id":format!("ap-{}", fresh()),
        "agent":"a","ceremony":request["ceremony"],"outcome":"approved","user_verified":true,
        "issued_at_ms":now_ms(),"expires_at_ms":now_ms() + 60_000});
    for (k, v) in more.as_object().into_iter().flatten() {
        match k.strip_prefix("ceremony.") {
            Some(k) => a["ceremony"][k] = v.clone(),
            None => a[k] = v.clone(),
        }
    }
    let key = LatchKey::from_bytes(&[1; 32]);
    let sealed = sign_envelope(&key, PayloadType::PasskeyApproval, a.to_string().as_bytes())
        .map_err(|tag| anyhow!("{tag}"))?;
    Ok(json!({"type":"passkey_approval","approval":sealed}))
}
fn hear(s: &mut Session, frame: &V) -> Result<()> {
    s.wired(latch::Wire::Line(frame.to_string().into_bytes()))
}
fn sent(rx: &mut Lines, kind: &str) -> Vec<V> {
    std::iter::from_fn(|| rx.try_recv().ok())
        .filter(|v| v["type"] == kind)
        .collect()
}

#[test]
fn latch_approves_one_signature() -> Result<()> {
    let (account, mut s, mut driver, mut far) = latched()?;
    let p = give(&mut s, &[("site.example", "agent")])?.remove(0);
    let latch = s.latch.clone().context("latch")?;
    s.driver_event(get(4, json!({})))?;
    assert_eq!(told(&mut driver), [refused(4)], "it did not offer to ask");
    assert_eq!(s.status()["passkey"]["refused"], CANNOT_ASK);
    latch.agree(Some(CAPABILITY));
    let required = json!({"userVerification":"required"});
    s.driver_event(get(5, required.clone()))?;
    let request = sent(&mut far.rx, "passkey_request").remove(0);
    assert_eq!(request["ceremony"]["verification_required"], true);
    assert_eq!(request["ceremony"]["identity"], "work");
    assert_eq!(request["ceremony"]["account"], "agent");
    let bound = s.peers[&1].bound.clone().context("bound")?;
    assert_eq!(request["ceremony"]["lease_id"], bound.lease_id());
    let question = s.question();
    assert_eq!(question["latch"], true);
    // Not answered in the viewer, by a person or anyone.
    let _viewer = person(&mut s, 2)?;
    answer_as(&mut s, 2, &question["step"], true)?;

    // Signed by latch, and about something else in one respect.
    let other = b64url_encode(&[9; 32]);
    for (more, tag) in [
        (json!({"agent":"b"}), "meaning.wrong_operation"),
        (
            json!({"ceremony.challenge":other}),
            "meaning.wrong_operation",
        ),
        (
            json!({"ceremony.account":"boss"}),
            "meaning.wrong_operation",
        ),
        (
            json!({"ceremony.credential":"pk-2"}),
            "meaning.wrong_operation",
        ),
        (
            json!({"ceremony.lease_id":"l-2"}),
            "meaning.wrong_operation",
        ),
        (
            json!({"ceremony.browser_run":"run-2"}),
            "meaning.wrong_operation",
        ),
        (
            json!({"ceremony.browser_request":6}),
            "meaning.wrong_operation",
        ),
        (json!({"ceremony.epoch":99}), "meaning.stale_epoch"),
    ] {
        hear(&mut s, &approval(&request, &more)?)?;
        let error = sent(&mut far.rx, "error").remove(0);
        assert_eq!(error["tag"], tag, "{more}");
        assert_eq!(error["operation_id"], request["ceremony"]["operation_id"]);
    }
    // Another session's, which this host's other sessions hear too.
    let elsewhere = json!({"ceremony.operation_id":"op-2"});
    hear(&mut s, &approval(&request, &elsewhere)?)?;
    assert!(sent(&mut far.rx, "error").is_empty());
    assert_eq!(told(&mut driver), Vec::<V>::new());
    assert!(read(&s.dir)?.used.is_empty(), "none of those was used up");

    let good = approval(&request, &json!({}))?;
    hear(&mut s, &good)?;
    hear(&mut s, &good)?;
    let lines = told(&mut driver);
    assert_eq!(lines.len(), 1);
    let checked = verify(&p, &lines[0]["response"], 5)?;
    assert_eq!(checked, (PRESENT | VERIFIED, 1), "as latch vouched");
    s.driver_event(json!({"passkey":{"request":5,"returned":true}}))?;
    s.receipts();
    let receipt = sent(&mut far.rx, "receipt").pop().context("a receipt")?;
    let receipt = &receipt["receipt"];
    assert_eq!(receipt["operation_id"], request["ceremony"]["operation_id"]);
    assert_eq!(receipt["outcome"]["type"], "done");
    assert!(receipt["approval_id"].is_string());

    // The same approval, for what the page asks next: even one that repeats
    // everything it can.
    s.driver_event(get(5, required))?;
    let next = sent(&mut far.rx, "passkey_request").remove(0);
    hear(&mut s, &good)?;
    let used = read(&s.dir)?.used[0].clone();
    hear(&mut s, &approval(&next, &json!({"approval_id":used}))?)?;
    assert_eq!(sent(&mut far.rx, "error")[0]["tag"], "meaning.replay");
    assert_eq!(told(&mut driver), Vec::<V>::new());
    // latch says no.
    hear(&mut s, &approval(&next, &json!({"outcome":"denied"}))?)?;
    assert_eq!(told(&mut driver), [refused(5)]);
    hear(&mut s, &approval(&next, &json!({}))?)?;
    assert_eq!(told(&mut driver), Vec::<V>::new());
    s.receipts();
    let receipt = sent(&mut far.rx, "receipt").pop().context("a receipt")?;
    let outcome = json!({"type":"refused","reason":"approval_denied"});
    assert_eq!(receipt["receipt"]["outcome"], outcome);
    fs::remove_dir_all(account)?;
    Ok(())
}

#[test]
fn a_site_that_needs_the_person_verified_gets_nothing_less() -> Result<()> {
    let (account, mut s, mut driver, mut far) = latched()?;
    give(&mut s, &[("site.example", "agent")])?;
    s.latch.clone().context("latch")?.agree(Some(CAPABILITY));
    s.driver_event(get(5, json!({"userVerification":"required"})))?;
    let request = sent(&mut far.rx, "passkey_request").remove(0);
    hear(
        &mut s,
        &approval(&request, &json!({"user_verified":false}))?,
    )?;
    assert_eq!(told(&mut driver), Vec::<V>::new());
    assert!(read(&s.dir)?.used.is_empty());
    fs::remove_dir_all(account)?;
    Ok(())
}

#[test]
fn a_request_outlives_a_new_channel_but_not_a_lost_latch() -> Result<()> {
    let (account, mut s, mut driver, mut far) = latched()?;
    let p = give(&mut s, &[("site.example", "agent")])?.remove(0);
    let latch = s.latch.clone().context("latch")?;
    latch.agree(Some(CAPABILITY));
    s.driver_event(get(5, json!({})))?;
    let first = sent(&mut far.rx, "passkey_request").remove(0);
    s.wired(latch::Wire::Down)?;
    far.connect(&mut s)?;
    let ours = |v: &&V| v["type"] == "passkey_request";
    assert_eq!(far.heard.iter().find(ours), Some(&first), "asked again");
    assert_eq!(told(&mut driver), Vec::<V>::new(), "it still waits");
    let yes = approval(&first, &json!({}))?;
    hear(&mut s, &yes)?;
    hear(&mut s, &yes)?;
    let lines = told(&mut driver);
    assert_eq!(lines.len(), 1);
    verify(&p, &lines[0]["response"], 5)?;
    s.driver_event(json!({"passkey":{"request":5,"returned":true}}))?;
    // latch comes back as one that takes no such request.
    s.driver_event(get(6, json!({})))?;
    s.wired(latch::Wire::Down)?;
    latch.agree(None);
    far.connect(&mut s)?;
    assert_eq!(told(&mut driver), [refused(6)]);
    // It does not come back.
    latch.agree(Some(CAPABILITY));
    s.driver_event(get(7, json!({})))?;
    s.wired(latch::Wire::Down)?;
    s.lapse()?;
    assert_eq!(told(&mut driver), [refused(7)]);
    let log = states(&s)?;
    assert_eq!(
        log.last().context("line")?.1["reason"],
        "provider_unreachable"
    );
    fs::remove_dir_all(account)?;
    Ok(())
}

/// latch sends the answer it holds before its first heartbeat, and only once.
#[test]
fn an_answer_that_comes_as_latch_comes_back_is_used() -> Result<()> {
    let (account, mut s, mut driver, mut far) = latched()?;
    let p = give(&mut s, &[("site.example", "agent")])?.remove(0);
    let latch = s.latch.clone().context("latch")?;
    latch.agree(Some(CAPABILITY));
    s.driver_event(get(5, json!({})))?;
    let request = sent(&mut far.rx, "passkey_request").remove(0);
    s.wired(latch::Wire::Down)?;
    far.deaf = true;
    far.greet(&mut s)?;
    hear(&mut s, &approval(&request, &json!({}))?)?;
    assert_eq!(told(&mut driver), Vec::<V>::new(), "latch is not back yet");
    assert!(read(&s.dir)?.used.is_empty());
    far.beat(&mut s)?;
    let lines = told(&mut driver);
    assert_eq!(lines.len(), 1);
    verify(&p, &lines[0]["response"], 5)?;
    fs::remove_dir_all(account)?;
    Ok(())
}

/// latch answers a request once, so a yes that cannot be used ends it.
#[test]
fn a_yes_from_latch_that_cannot_be_used_ends_the_request() -> Result<()> {
    let (account, mut s, mut driver, mut far) = latched()?;
    give(&mut s, &[("site.example", "agent")])?;
    s.latch.clone().context("latch")?.agree(Some(CAPABILITY));
    s.driver_event(get(5, json!({})))?;
    let request = sent(&mut far.rx, "passkey_request").remove(0);
    let late = json!({"expires_at_ms":now_ms()});
    hear(&mut s, &approval(&request, &late)?)?;
    assert_eq!(sent(&mut far.rx, "error")[0]["tag"], "meaning.expired");
    assert_eq!(told(&mut driver), [refused(5)]);
    let reason =
        |s: &Session| -> Result<V> { Ok(states(s)?.pop().context("line")?.1["reason"].clone()) };
    assert_eq!(reason(&s)?, "approval_expired");
    // Turned off while latch asked.
    s.driver_event(get(6, json!({})))?;
    let request = sent(&mut far.rx, "passkey_request").remove(0);
    change(&s.dir, |book| {
        book.on = false;
        Ok(())
    })?;
    hear(&mut s, &approval(&request, &json!({}))?)?;
    assert_eq!(told(&mut driver), [refused(6)]);
    assert_eq!(reason(&s)?, "revalidation_failed");
    assert!(!s.passkeys.busy() && read(&s.dir)?.used.is_empty());
    fs::remove_dir_all(account)?;
    Ok(())
}

#[test]
fn only_a_person_in_control_adds_a_passkey() -> Result<()> {
    let (account, mut s, mut driver, _replies) = admitted()?;
    s.driver_event(json!({"error":true,"refused":"x"}))?;
    give(&mut s, &[])?;
    let keys = Arc::new(Memory::default());
    s.passkeys.keys = keys.clone();
    let _viewer = person(&mut s, 2)?;
    let _other = person(&mut s, 3)?;
    s.driver_event(create(5, json!({})))?;
    assert_eq!(told(&mut driver), [refused(5)], "an agent drives");
    assert_eq!(s.status()["passkey"]["refused"], PERSON_ADDS);
    s.change(Control::Human(2), "take")?;
    for more in [
        json!({"extensions":from(SITE, false)}),
        json!({"extensions":from("https://evil.example", true)}),
        json!({"authenticatorSelection":{"userVerification":"required"}}),
        // Shown to who approves it later as something else.
        json!({"user":{"id":b64url_encode(b"u"),"name":"a\u{202e}b"}}),
        json!({"user":{"id":b64url_encode(b"u"),"name":" "}}),
        json!({"user":{"id":"","name":"a"}}),
    ] {
        s.driver_event(create(5, more.clone()))?;
        assert_eq!(told(&mut driver), [refused(5)], "{more}");
    }
    let rsa = json!({"pubKeyCredParams":[{"type":"public-key","alg":-257}]});
    s.driver_event(create(5, rsa))?;
    assert_eq!(told(&mut driver)[0]["error"], "NotSupportedError");
    // Asked of who is in control, and nobody else.
    s.driver_event(create(5, json!({})))?;
    let question = s.question();
    assert_eq!(question["class"], "passkey_new");
    assert_eq!(question["account"], "agent@site.example");
    answer_as(&mut s, 3, &question["step"], true)?;
    assert_eq!(told(&mut driver), Vec::<V>::new());
    answer_as(&mut s, 2, &question["step"], false)?;
    assert_eq!(told(&mut driver), [refused(5)]);
    // Control goes while they decide.
    s.driver_event(create(5, json!({})))?;
    let step = s.question()["step"].clone();
    s.change(Control::Agent, "release")?;
    assert_eq!(told(&mut driver), [refused(5)]);
    s.change(Control::Human(2), "take")?;
    answer_as(&mut s, 2, &step, true)?;
    assert_eq!(told(&mut driver), Vec::<V>::new());
    assert!(keys.names().is_empty() && read(&s.dir)?.passkeys.is_empty());
    // Agreed to, but the page had gone.
    s.driver_event(create(5, json!({})))?;
    let step = s.question()["step"].clone();
    answer_as(&mut s, 2, &step, true)?;
    assert!(told(&mut driver)[0]["response"].is_object());
    assert_eq!(keys.names().len(), 1);
    s.driver_event(json!({"passkey":{"request":5,"returned":false}}))?;
    assert!(keys.names().is_empty() && read(&s.dir)?.passkeys.is_empty());

    s.driver_event(create(6, json!({})))?;
    let step = s.question()["step"].clone();
    answer_as(&mut s, 2, &step, true)?;
    let mut made = told(&mut driver).remove(0);
    s.driver_event(json!({"passkey":{"request":6,"returned":true}}))?;
    let old = read(&s.dir)?.passkeys.remove(0);
    // The site forgot that one. The next takes its place, once the site has it.
    for (request, ok) in [(9, false), (10, true)] {
        s.driver_event(create(request, json!({})))?;
        let step = s.question()["step"].clone();
        answer_as(&mut s, 2, &step, true)?;
        made = told(&mut driver).remove(0);
        s.driver_event(json!({"passkey":{"request":request,"returned":ok}}))?;
        let kept = read(&s.dir)?.passkeys;
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].credential == old.credential, !ok);
    }
    let p = read(&s.dir)?.passkeys.remove(0);
    assert_eq!(made["response"]["id"], *p.id);
    assert_eq!(keys.names(), std::slice::from_ref(&p.credential));
    let excluded = json!({"excludeCredentials":[{"type":"public-key","id":p.id}]});
    s.driver_event(create(7, excluded))?;
    assert_eq!(told(&mut driver)[0]["error"], "InvalidStateError");
    // And an agent signs in with it.
    s.change(Control::Agent, "release")?;
    let epoch = s.epoch.clone();
    s.request(1, json!({"op":"inspect","epoch":epoch,"id":1}))?;
    s.driver_event(json!({"result":{}}))?;
    s.driver_event(get(8, json!({})))?;
    let step = s.question()["step"].clone();
    answer_as(&mut s, 2, &step, true)?;
    let answer = last(&mut driver, "passkey");
    verify(&p, &answer["passkey"]["response"], 8)?;
    fs::remove_dir_all(account)?;
    Ok(())
}

/// The store is slow: control changes while it saves a new key.
#[test]
fn a_key_nobody_waits_for_is_deleted() -> Result<()> {
    let (account, mut s, _driver, _replies) = admitted()?;
    give(&mut s, &[])?;
    let keys = Arc::new(Memory::default());
    s.passkeys.keys = keys.clone();
    let _viewer = person(&mut s, 2)?;
    s.change(Control::Human(2), "take")?;
    let (tx, mut events) = mpsc::channel(8);
    s.passkeys.events = Some(tx);
    s.driver_event(create(5, json!({})))?;
    let step = s.question()["step"].clone();
    answer_as(&mut s, 2, &step, true)?;
    s.change(Control::Agent, "release")?;
    s.event(events.blocking_recv().context("saved")?)?;
    s.event(events.blocking_recv().context("deleted")?)?;
    assert!(keys.names().is_empty() && read(&s.dir)?.passkeys.is_empty());
    fs::remove_dir_all(account)?;
    Ok(())
}

#[test]
fn a_person_turns_them_on_lists_and_removes_them() -> Result<()> {
    let account = std::env::temp_dir().join(fresh());
    let dir = account.join("work");
    fs::create_dir_all(&dir)?;
    let keys = Memory::default();
    let op = |r: V| handle(&dir, &r, &keys);
    assert!(!on(&dir), "off by default");
    assert_eq!(op(json!({"op":"show"}))?, json!({"on":false,"passkeys":[]}));
    assert!(!dir.join(FILE).exists());
    op(json!({"op":"on"}))?;
    assert!(on(&dir));
    let made = make(&New {
        challenge: String::new(),
        rp_id: "site.example".into(),
        origin: SITE.into(),
        account: "agent".into(),
        user: String::new(),
        peer: 0,
        made: None,
        given: true,
    })?;
    let credential = made.passkey.credential.clone();
    keys.save(&credential, &made.key)?;
    change(&dir, |book| {
        book.passkeys.push(made.passkey);
        Ok(())
    })?;
    let shown = op(json!({"op":"show"}))?;
    assert_eq!(shown["passkeys"][0]["site"], "site.example");
    assert_eq!(shown["passkeys"][0].get("public_key"), None);
    op(json!({"op":"off"}))?;
    assert_eq!(read(&dir)?.passkeys.len(), 1, "kept for the next time");
    assert!(op(json!({"op":"remove","credential":"x"})).is_err());
    op(json!({"op":"remove","credential":credential}))?;
    assert!(keys.names().is_empty() && read(&dir)?.passkeys.is_empty());
    fs::write(dir.join(FILE), "{}")?;
    assert!(op(json!({"op":"on"})).is_err(), "never replaced");
    fs::remove_dir_all(account)?;
    Ok(())
}
