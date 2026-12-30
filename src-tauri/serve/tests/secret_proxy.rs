//! Headless integration tests for host-scoped egress secret proxy rules,
//! placeholder generation, header injection isolation, and metadata persistence.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use raccoon_lib::enterprise_secrets::{
    EnterpriseSecretsError, OpSecretRef, RedactedSecret, SecretProvider,
};
use raccoon_lib::secret_proxy::{
    build_placeholder_env, inject_egress_headers, placeholder_for_rule, validate_header_name,
    validate_header_prefix, validate_host, validate_hosts, validate_proxied_env_name,
    EgressHeaderOutcome, OutboundHttpRequest, ProxiedSecretInput, ProxiedSecretRule,
    ProxiedSecretSource, ProxiedSecretSourceInput, SecretProxyBackend, SecretProxyError,
    SecretProxyStore, DEFAULT_HEADER_NAME, DEFAULT_HEADER_PREFIX, SECRET_PROXY_KEYCHAIN_SERVICE,
};

#[derive(Default)]
struct TestKeyBackend {
    items: Mutex<BTreeMap<(String, String), Vec<u8>>>,
}

impl SecretProxyBackend for TestKeyBackend {
    fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(self
            .items
            .lock()
            .unwrap()
            .get(&(service.to_string(), account.to_string()))
            .cloned())
    }

    fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), String> {
        self.items
            .lock()
            .unwrap()
            .insert((service.to_string(), account.to_string()), secret.to_vec());
        Ok(())
    }

    fn delete(&self, service: &str, account: &str) -> Result<(), String> {
        self.items
            .lock()
            .unwrap()
            .remove(&(service.to_string(), account.to_string()));
        Ok(())
    }
}

struct StaticOpProvider {
    secrets: BTreeMap<String, String>,
}

impl SecretProvider for StaticOpProvider {
    fn provider_name(&self) -> &'static str {
        "static-test-op"
    }

    fn resolve(
        &self,
        secret_ref: &OpSecretRef,
    ) -> Result<RedactedSecret, EnterpriseSecretsError> {
        let uri = secret_ref.to_uri();
        self.secrets
            .get(&uri)
            .map(|val| RedactedSecret::new(val.clone()))
            .ok_or(EnterpriseSecretsError::SecretNotFound { uri })
    }
}

fn stripe_rule(projects: Vec<String>) -> ProxiedSecretRule {
    ProxiedSecretRule {
        id: "rule-stripe".into(),
        env_name: "STRIPE_SECRET_KEY".into(),
        source: ProxiedSecretSource::OnePassword {
            op_uri: "op://Engineering/Stripe/api_key".into(),
        },
        hosts: vec!["api.stripe.com".into()],
        header_name: DEFAULT_HEADER_NAME.into(),
        header_prefix: DEFAULT_HEADER_PREFIX.into(),
        value_prefixes: vec!["rk_test_".into(), "sk_test_".into()],
        projects,
    }
}

#[test]
fn host_allowlist_validates_exact_hosts_and_rejects_wildcards_ips_localhost_and_empty() {
    assert_eq!(validate_host("API.Stripe.COM").unwrap(), "api.stripe.com");
    assert_eq!(
        validate_hosts(&[
            "API.Stripe.com".into(),
            "api.stripe.com".into(),
            "files.stripe.com".into(),
        ])
        .unwrap(),
        vec!["api.stripe.com".to_string(), "files.stripe.com".to_string()]
    );
    assert_eq!(validate_hosts(&[]), Err(SecretProxyError::EmptyHosts));

    for bad in [
        "",
        "   ",
        "*.stripe.com",
        "*",
        "localhost",
        "api.localhost",
        "127.0.0.1",
        "10.0.0.1",
        "169.254.169.254",
        "::1",
        "[::1]",
        "2130706433",
        "127.1",
        "https://api.stripe.com",
        "api.stripe.com/v1/charges",
        "api.stripe.com:443",
        "user@api.stripe.com",
        ".api.stripe.com",
        "api.stripe.com.",
        "api..stripe.com",
        "-api.stripe.com",
        "intranet",
        "api.stripe.com\r\nX-Evil: 1",
    ] {
        assert!(
            validate_host(bad).is_err(),
            "expected invalid host `{bad}` to be rejected"
        );
    }
}

#[test]
fn placeholder_env_preserves_matched_prefix_without_leaking_real_secret() {
    let rule = stripe_rule(vec!["/code/storefront".into()]);
    let secret = RedactedSecret::new("rk_test_51RealStripeKey999999");

    assert_eq!(
        placeholder_for_rule(&rule, Some(&secret)),
        "rk_test_tx_proxy_placeholder"
    );
    assert_eq!(
        placeholder_for_rule(&rule, None),
        "rk_test_tx_proxy_placeholder"
    );

    let env = build_placeholder_env(std::slice::from_ref(&rule), Some("/code/storefront"), |_| {
        Some(secret.clone())
    })
    .unwrap();
    assert_eq!(
        env.get("STRIPE_SECRET_KEY").map(String::as_str),
        Some("rk_test_tx_proxy_placeholder")
    );
    assert!(!env.values().any(|v| v.contains("RealStripeKey")));

    let unrelated =
        build_placeholder_env(&[rule], Some("/code/other"), |_| Some(secret.clone())).unwrap();
    assert!(unrelated.is_empty());
}

#[test]
fn egress_injector_never_leaks_to_disallowed_hosts_redirects_wrong_projects_or_forbidden_vars() {
    let rule = stripe_rule(vec!["/code/storefront".into()]);
    let real = "rk_test_real_live_secret_xyz";
    let calls = AtomicUsize::new(0);
    let resolver = |_: &ProxiedSecretRule| {
        calls.fetch_add(1, Ordering::SeqCst);
        Ok(RedactedSecret::new(real))
    };

    // Allowed host + scoped project injects real header and replaces placeholder.
    let mut allowed = OutboundHttpRequest {
        host: "API.Stripe.COM:443".into(),
        headers: vec![(
            "Authorization".into(),
            "Bearer rk_test_tx_proxy_placeholder".into(),
        )],
        redirect_from_host: None,
    };
    let outcome = inject_egress_headers(
        std::slice::from_ref(&rule),
        &mut allowed,
        Some("/code/storefront"),
        resolver,
    )
    .unwrap();
    assert!(matches!(outcome, EgressHeaderOutcome::Injected { ref applied } if applied.len() == 1));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        allowed.headers,
        vec![("authorization".to_string(), format!("Bearer {real}"))]
    );

    // Disallowed hosts never resolve or inject.
    for host in [
        "evil.com",
        "evil.api.stripe.com",
        "api.stripe.com.evil.com",
        "127.0.0.1",
        "localhost",
    ] {
        let mut req = OutboundHttpRequest {
            host: host.into(),
            headers: vec![],
            redirect_from_host: None,
        };
        let res = inject_egress_headers(
            std::slice::from_ref(&rule),
            &mut req,
            Some("/code/storefront"),
            resolver,
        )
        .unwrap();
        assert!(matches!(res, EgressHeaderOutcome::NoMatch { .. }));
        assert!(req.headers.is_empty());
    }
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    // Wrong project never resolves or injects.
    let mut wrong_project = OutboundHttpRequest {
        host: "api.stripe.com".into(),
        headers: vec![],
        redirect_from_host: None,
    };
    let res = inject_egress_headers(
        std::slice::from_ref(&rule),
        &mut wrong_project,
        Some("/code/other"),
        resolver,
    )
    .unwrap();
    assert!(matches!(res, EgressHeaderOutcome::NoMatch { .. }));
    assert!(wrong_project.headers.is_empty());

    // Cross-host redirects never resolve or inject.
    let mut redirect = OutboundHttpRequest {
        host: "api.stripe.com".into(),
        headers: vec![],
        redirect_from_host: Some("evil.example".into()),
    };
    let res = inject_egress_headers(
        std::slice::from_ref(&rule),
        &mut redirect,
        Some("/code/storefront"),
        resolver,
    )
    .unwrap();
    assert!(matches!(res, EgressHeaderOutcome::BlockedRedirect { .. }));
    assert!(redirect.headers.is_empty());
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    // Forbidden env vars and unsafe headers are rejected.
    for bad_env in ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PATH", "BASH_ENV", "TERMINALX_NEXT_TOKEN"] {
        assert!(validate_proxied_env_name(bad_env).is_err());
    }
    for bad_header in ["host", "content-length", "transfer-encoding", "X-Bad\r\nHeader"] {
        assert!(validate_header_name(bad_header).is_err());
    }
    assert!(validate_header_prefix("Bearer \r\nInjected: 1").is_err());
}

#[test]
fn persistent_store_never_writes_plaintext_secrets_to_json_and_supports_crud() {
    let dir = tempfile::tempdir().unwrap();
    let keychain = TestKeyBackend::default();
    let store = SecretProxyStore::new(dir.path().to_path_buf(), &keychain);
    let raw_secret = "sk_test_never_write_to_disk_987654";

    let saved = store
        .save(ProxiedSecretInput {
            id: None,
            env_name: "OPENAI_API_KEY".into(),
            source: ProxiedSecretSourceInput::Keychain {
                secret_value: Some(raw_secret.into()),
            },
            hosts: vec!["API.OpenAI.com".into()],
            header_name: None,
            header_prefix: None,
            value_prefixes: vec!["sk_test_".into()],
            projects: vec!["/code/storefront".into()],
        })
        .unwrap();

    let json_on_disk = std::fs::read_to_string(dir.path().join("secret_proxy.json")).unwrap();
    assert!(!json_on_disk.contains(raw_secret));
    assert!(json_on_disk.contains("OPENAI_API_KEY"));
    assert!(json_on_disk.contains("api.openai.com"));

    let op_provider = StaticOpProvider {
        secrets: BTreeMap::from([(
            "op://Engineering/Stripe/api_key".into(),
            "rk_test_op_value".into(),
        )]),
    };
    assert_eq!(
        store
            .resolve_secret(&saved, &op_provider)
            .unwrap()
            .expose_secret(),
        raw_secret
    );

    let ProxiedSecretSource::Keychain { ref key_id } = saved.source else {
        panic!("expected keychain source");
    };
    assert!(store.delete(&saved.id).unwrap());
    assert_eq!(
        keychain
            .get(SECRET_PROXY_KEYCHAIN_SERVICE, key_id)
            .unwrap(),
        None
    );
    assert!(store.list().unwrap().is_empty());
}
