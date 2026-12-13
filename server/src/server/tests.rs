use std::sync::atomic::{AtomicUsize, Ordering};

use axum::body::Body as AxBody;
use axum::http::{Request, StatusCode};
use tower::ServiceExt;

use super::*;

fn app() -> AppState {
    static N: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!("runverse-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    AppState::new(Config::for_tests(dir)).unwrap()
}

async fn send(router: &Router, req: Request<AxBody>) -> (StatusCode, HeaderMap, Value) {
    let res = router.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    let v = if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).unwrap_or(Value::String(String::from_utf8_lossy(&bytes).into())) };
    (status, headers, v)
}

fn get_req(uri: &str) -> Request<AxBody> {
    Request::get(uri).body(AxBody::empty()).unwrap()
}

fn post_json(uri: &str, body: Value) -> Request<AxBody> {
    Request::post(uri).header("content-type", "application/json").body(AxBody::from(body.to_string())).unwrap()
}

#[tokio::test]
async fn health_version_and_404() {
    let a = app();
    let r = build_router(&a);
    let (s, h, v) = send(&r, get_req("/api/health")).await;
    assert_eq!((s, v), (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(h["content-type"], "application/json; charset=utf-8");
    let (_, _, v) = send(&r, get_req("/api/version")).await;
    assert_eq!(v, json!({ "version": "test", "commit": "unknown" }));
    let (s, _, v) = send(&r, get_req("/api/nope?x=1")).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert_eq!(v, json!({ "message": "Route GET:/api/nope?x=1 not found", "error": "Not Found", "statusCode": 404 }));
    // A known path with another method is a 404 too, as in Fastify.
    let (s, _, v) = send(&r, Request::put("/api/health").body(AxBody::empty()).unwrap()).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert_eq!(v["message"], "Route PUT:/api/health not found");
}

#[tokio::test]
async fn auth_me_when_off() {
    let a = app();
    let r = build_router(&a);
    let (_, _, v) = send(&r, get_req("/api/auth/me")).await;
    assert_eq!(v, json!({ "authEnabled": false, "authenticated": true }));
    let (s, _, v) = send(&r, post_json("/api/auth/login", json!({ "username": "a", "password": "b" }))).await;
    assert_eq!((s, v), (StatusCode::OK, json!({ "ok": true })));
    let (s, _, v) = send(&r, post_json("/api/auth/login", json!({ "username": "a" }))).await;
    assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({ "message": "body must have required property 'password'" })));
    let res = r.clone().oneshot(Request::post("/api/auth/logout").header("x-forwarded-proto", "http, https").body(AxBody::empty()).unwrap()).await.unwrap();
    assert_eq!(res.headers()["set-cookie"], "rv_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure");
}

#[tokio::test]
async fn sign_in_flow() {
    let a = app();
    a.auth.switch_on().unwrap();
    let r = build_router(&a);
    let (s, _, v) = send(&r, get_req("/api/languages")).await;
    assert_eq!((s, v), (StatusCode::UNAUTHORIZED, json!({ "message": "Sign in to continue." })));
    let (s, _, _) = send(&r, get_req("/api/health")).await;
    assert_eq!(s, StatusCode::OK);
    let (s, _, v) = send(&r, post_json("/api/auth/login", json!({ "username": "admin", "password": "wrong" }))).await;
    assert_eq!((s, v["message"].as_str()), (StatusCode::UNAUTHORIZED, Some("Wrong username or password.")));
}

#[tokio::test]
async fn snippets_round_trip() {
    let a = app();
    let r = build_router(&a);
    let body = json!({ "language": "python", "files": [{ "name": "main.py", "content": "print(1)" }], "expiresIn": "1h" });
    let (s, _, saved) = send(&r, post_json("/api/snippets", body)).await;
    assert_eq!(s, StatusCode::CREATED);
    let id = saved["id"].as_str().unwrap().to_string();
    let token = saved["deleteToken"].as_str().unwrap().to_string();
    assert!(saved["expiresAt"].as_i64().unwrap() > now_ms());

    let (s, _, got) = send(&r, get_req(&format!("/api/snippets/{id}"))).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(got["kind"], "snippet");
    assert_eq!(got["files"], json!([{ "name": "main.py", "content": "print(1)" }]));
    assert_eq!(got["folders"], json!([]));
    assert_eq!(got["stdin"], "");

    let del = |t: &str| Request::delete(format!("/api/snippets/{id}")).header("x-delete-token", t).body(AxBody::empty()).unwrap();
    let (s, _, v) = send(&r, del("wrong")).await;
    assert_eq!((s, v), (StatusCode::NOT_FOUND, json!({ "message": "This link was not found, or you cannot delete it." })));
    let (s, _, _) = send(&r, del(&token)).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _, v) = send(&r, get_req(&format!("/api/snippets/{id}"))).await;
    assert_eq!((s, v), (StatusCode::NOT_FOUND, json!({ "message": "This link has expired or never existed." })));
    let (s, _, _) = send(&r, get_req("/api/snippets/NOTANID")).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn snippet_checks() {
    let a = app();
    let r = build_router(&a);
    let (s, _, v) = send(&r, post_json("/api/snippets", json!({ "language": "nope", "files": [{ "name": "a", "content": "" }] }))).await;
    assert_eq!((s, v), (StatusCode::BAD_REQUEST, json!({ "message": "Unknown language \"nope\"." })));
    let (_, _, v) = send(&r, post_json("/api/snippets", json!({ "language": "python", "files": [] }))).await;
    assert_eq!(v, json!({ "message": "body/files must NOT have fewer than 1 items" }));
    let (_, _, v) = send(&r, post_json("/api/snippets", json!({ "language": "python", "files": [{ "name": "../x", "content": "" }] }))).await;
    assert_eq!(v["message"], format!("body/files/0/name must match pattern \"{PATH}\""));
    // Bodies Fastify cannot parse go through the root error handler: 502.
    let bad = Request::post("/api/snippets").header("content-type", "application/json").body(AxBody::from("{")).unwrap();
    let (s, _, v) = send(&r, bad).await;
    assert_eq!((s, v), (StatusCode::BAD_GATEWAY, json!({ "message": INTERNAL_MESSAGE })));
}

#[tokio::test]
async fn csrf() {
    let a = app();
    let r = build_router(&a);
    let req = |origin: Option<&str>, cookie: Option<&str>| {
        let mut b = Request::post("/api/auth/logout").header("host", "rv.example.com");
        if let Some(o) = origin {
            b = b.header("origin", o);
        }
        if let Some(c) = cookie {
            b = b.header("cookie", c);
        }
        b.body(AxBody::empty()).unwrap()
    };
    assert_eq!(send(&r, req(Some("https://rv.example.com"), None)).await.0, StatusCode::OK);
    assert_eq!(send(&r, req(None, None)).await.0, StatusCode::OK);
    let (s, _, v) = send(&r, req(Some("https://evil.example.com"), None)).await;
    assert_eq!((s, v), (StatusCode::FORBIDDEN, json!({ "message": "This request did not come from Runverse." })));
    assert_eq!(send(&r, req(None, Some("a=1; __Host-rv_account=x"))).await.0, StatusCode::FORBIDDEN);
    assert!(csrf_ok(Some("https://rv.example.com"), &Method::POST, "/api/run", &{
        let mut h = HeaderMap::new();
        h.insert("origin", "https://rv.example.com".parse().unwrap());
        h
    }));
    assert!(csrf_ok(None, &Method::GET, "/api/run", &HeaderMap::new()));
}

#[test]
fn code_checks() {
    let c = Config::for_tests(std::env::temp_dir());
    let f = |n: &str| CodeFile { name: n.into(), content: String::new() };
    assert_eq!(check_code(&c, "python", &[f("__rv_x")]).unwrap(), "File names starting with __rv_ are reserved by Runverse.");
    assert_eq!(check_code(&c, "python", &[f("a"), f("a")]).unwrap(), "Two files have the same name.");
    assert_eq!(check_code(&c, "python", &[f("lib"), f("lib/a.py")]).unwrap(), "lib/a.py is inside a folder that has the same name as a file.");
    // lastIndexOf('/') = -1: the name minus its last character (as the TypeScript did).
    assert_eq!(check_code(&c, "python", &[f("main.p"), f("main.py")]).unwrap(), "main.py is inside a folder that has the same name as a file.");
    assert_eq!(check_code(&c, "python", &[f("main.py")]), None);
}

#[test]
fn c_files() {
    let files = vec![
        CodeFile { name: "main.c".into(), content: "#include \"util.h\"\nint main(){}".into() },
        CodeFile { name: "util.h".into(), content: String::new() },
    ];
    let a = adapt_files("c", files).unwrap();
    assert_eq!(a.files[0].name, "main");
    assert_eq!(a.files[0].content, "#include \"util.h.c\"\nint main(){}");
    assert_eq!(a.tidy("chmod: cannot access 'a.out': x\nmain.c:1: error in util.h.c"), "main.c:1: error in util.h");
    let nested = adapt_files("cpp", vec![CodeFile { name: "src/a.cpp".into(), content: String::new() }]).err().unwrap();
    assert_eq!(nested, "Put .cpp files at the top level. Only headers can go in folders (src/a.cpp).");
}

#[test]
fn terminal_script_and_output() {
    let s = terminal_script(&["a".into(), "b".into()], "b", "ls");
    let lines: Vec<&str> = s.split('\n').collect();
    assert_eq!(lines[0], "__rv_base=$PWD");
    assert_eq!(lines[1], "rm -f -- \"$0\"");
    assert_eq!(
        lines[2],
        "trap 'case \"$PWD\" in \"$__rv_base\") __rv_rel= ;; \"$__rv_base\"/*) __rv_rel=${PWD#\"$__rv_base\"/} ;; *) __rv_rel= ;; esac; printf \"\\n\u{1e}__RV_CWD__%s\" \"$__rv_rel\"' EXIT"
    );
    assert_eq!(&lines[3..], &["mkdir -p 'a' 'b'", "cd 'b'", "ls", ""]);
    assert_eq!(terminal_script(&[], "", "pwd").split('\n').nth(3), Some(":"));

    let stage = Stage {
        stdout: "x\n\n\u{1e}__RV_CWD__src".into(),
        stderr: "./__rv_terminal.sh: line 6: nope: command not found".into(),
        code: Some(127),
        ..Default::default()
    };
    let v = terminal_output(&stage, "", 5);
    assert_eq!(v, json!({ "stdout": "x\n", "stderr": "nope: command not found", "code": 127, "signal": null, "cwd": "src", "durationMs": 5 }));
    let bad = Stage { stdout: "\u{1e}__RV_CWD__../x".into(), ..Default::default() };
    assert_eq!(terminal_output(&bad, "keep", 0)["cwd"], "keep");
}

/// matchit and find-my-way agree: a static segment that leads nowhere falls back to the parameter.
#[tokio::test]
async fn static_segments_fall_back_to_params() {
    let r: Router = Router::new()
        .route("/api/ws/{id}/db/{engine}/rows", get(|Path((_, e)): Path<(String, String)>| async move { format!("param:{e}") }))
        .route("/api/ws/{id}/db/mongo/find", post(|| async { "static" }));
    let res = r.clone().oneshot(get_req("/api/ws/x/db/mongo/rows")).await.unwrap();
    let body = axum::body::to_bytes(res.into_body(), 100).await.unwrap();
    assert_eq!(&body[..], b"param:mongo");
}
