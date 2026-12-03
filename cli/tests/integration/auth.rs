use super::common::*;
use obsink_protocol::testkit::{env_refs, issuer};
use std::time::Duration;

#[test]
fn oidc_login_with_device_grant_syncs_with_a_paired_device() {
    let iss = issuer();
    let env = iss.oidc_env("user-1");
    let s = Server::start_with(&env_refs(&env));
    let a = Dev::new(&s, "A");
    let o = Dev::unpaired(&s, "O");
    let out = o
        .cmd()
        .args(["login", "--server", &s.url(), "--name", "O"])
        .output()
        .unwrap();
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{err}");
    assert!(
        err.contains("WDJB-MJHT") && err.contains("/activate"),
        "{err}"
    );
    assert!(o.unlock_status().success());
    #[cfg(unix)]
    assert_eq!(mode(&o.cfg.path().join("refresh.token")), 0o600);
    let status = o.cmd().arg("status").output().unwrap();
    let text = String::from_utf8_lossy(&status.stdout);
    assert!(
        text.contains(&format!("login:   oidc ({})", iss.url)),
        "{text}"
    );
    a.write("from-a.md", "hello from a\n");
    a.once();
    o.once();
    assert_eq!(o.read("from-a.md").as_deref(), Some("hello from a\n"));
    o.write("from-o.md", "hello from o\n");
    o.once();
    a.once();
    assert_eq!(a.read("from-o.md").as_deref(), Some("hello from o\n"));
    let list = s.admin(&["devices", "list"]);
    let list = String::from_utf8_lossy(&list.stdout);
    assert!(list.contains("\tO\t") && list.contains("\toidc"), "{list}");
}

#[test]
fn live_socket_refreshes_its_session() {
    let s = Server::start_with(&[("OBSINK_SESSION_TTL_SECS", "3")]);
    let mut a = Dev::new(&s, "A");
    let b = Dev::new(&s, "B");
    a.start();
    a.wait_log("session refreshed", T);
    std::thread::sleep(Duration::from_secs(4));
    assert!(a.count_log("session refreshed") >= 2, "{}", a.log_text());
    assert_eq!(a.count_log("connection lost"), 0, "{}", a.log_text());
    b.write("late.md", "after expiry\n");
    b.once();
    a.expect_file("late.md", "after expiry\n");
}

#[test]
fn pairing_again_clears_the_vault_pin() {
    let s1 = Server::start();
    let a = Dev::new(&s1, "A");
    let s2 = Server::start();
    assert!(a.pair_status(&s2).success(), "pair failed");
    assert_eq!(a.unlock_status().code(), Some(0));
}
