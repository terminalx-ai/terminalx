//! Real-time dual-path SkyCUA client and execution loop for TerminalX Computer Use.
//!
//! Speaks the exact `Accio-org/SkyCUA` v1 serving wire protocol (`GET /readyz`,
//! `POST /v1/cua/act` with automatic `/act` fallback for `vllm_split` / custom mocks),
//! pairing SkyCUA's fast reflex + slow planner policy with TerminalX's visual-only
//! `captureFrame` (zero AX crawl) and single-IPC `executeBatch` (`fastPath: true`)
//! primitives while preserving `WindowLease`, `HidTypingGate`, `OwnAppProtection`,
//! and confirmation-gate safety boundaries.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::{ComputerError, ComputerService};

/// SkyCUA v1 wire protocol version required by `Accio-org/SkyCUA` (`wire.py`).
pub const SKYCUA_PROTOCOL_VERSION: u32 = 1;
/// Maximum prior pre-action observation frames retained in the ring buffer (`wire.py`).
pub const SKYCUA_HISTORY_FRAME_RING_LEN: usize = 9;
/// Default SkyCUA serving endpoint.
pub const DEFAULT_SKYCUA_ENDPOINT: &str = "http://127.0.0.1:8000";
/// Default maximum episode turns if unspecified.
pub const DEFAULT_MAX_STEPS: usize = 30;
/// Hard ceiling on episode turns to prevent runaway loops.
pub const HARD_MAX_STEPS: usize = 200;
/// Default consecutive unchanged frames before setting `routing.stall_detected = true`.
pub const DEFAULT_STALL_THRESHOLD: u32 = 2;
/// Default per-request HTTP timeout to `skycua-serve`.
pub const DEFAULT_HTTP_TIMEOUT_MS: u64 = 30_000;
/// Default transient HTTP retry attempts on dropped connections / 429 / 503.
pub const DEFAULT_HTTP_MAX_RETRIES: usize = 2;
/// Default capture format for real-time visual frames.
pub const DEFAULT_FRAME_FORMAT: &str = "jpeg";
/// Default JPEG quality for real-time visual frames.
pub const DEFAULT_FRAME_QUALITY: f64 = 0.80;
/// Default GPU-scaled max edge matching `ScreenshotScalePolicy`.
pub const DEFAULT_FRAME_MAX_EDGE: u32 = 1280;
/// Upper bound on any single `wait` action inside a batch (matches Swift helper).
pub const MAX_WAIT_ACTION_MS: u64 = 10_000;

/// Compute a fast 64-bit FNV-1a hash formatted as 16 lowercase hex digits.
pub fn fnv1a_64_hex(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

/// Compute lowercase hex SHA-256 over raw image bytes.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn is_zero_u32(v: &u32) -> bool {
    *v == 0
}

fn is_false(v: &bool) -> bool {
    !*v
}

fn default_one_u32() -> u32 {
    1
}

fn default_channels() -> u8 {
    3
}

fn default_dtype() -> String {
    "uint8".to_string()
}

fn default_coord_protocol() -> String {
    "normalized_0_1".to_string()
}

fn default_profile() -> String {
    "default".to_string()
}

fn default_route_reason() -> String {
    "fast_default".to_string()
}

fn default_empty_object() -> Value {
    Value::Object(Map::new())
}

// ------------------------------------------------------------------ wire types

/// SkyCUA v1 inference mode (`types.py::InferenceMode`).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InferenceMode {
    SkycuaFast,
    #[default]
    SkycuaDual,
    NativeThink,
    NativeNoThink,
}

impl InferenceMode {
    pub fn parse(raw: &str) -> Result<Self, ComputerError> {
        match raw.trim() {
            "skycua_fast" => Ok(Self::SkycuaFast),
            "skycua_dual" => Ok(Self::SkycuaDual),
            "native_think" => Ok(Self::NativeThink),
            "native_no_think" => Ok(Self::NativeNoThink),
            other => Err(ComputerError::invalid(format!(
                "Unsupported SkyCUA mode '{other}'; expected skycua_dual, skycua_fast, native_think, or native_no_think"
            ))),
        }
    }

    pub fn is_native_only(self) -> bool {
        matches!(self, Self::NativeThink | Self::NativeNoThink)
    }
}

/// SkyCUA v1 domain (`wire.py::DOMAINS`).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkyCuaDomain {
    Grounding,
    #[default]
    Desktop,
    Browser,
    Mobile,
}

impl SkyCuaDomain {
    pub fn parse(raw: &str) -> Result<Self, ComputerError> {
        match raw.trim() {
            "grounding" => Ok(Self::Grounding),
            "desktop" => Ok(Self::Desktop),
            "browser" => Ok(Self::Browser),
            "mobile" => Ok(Self::Mobile),
            other => Err(ComputerError::invalid(format!(
                "Unsupported SkyCUA domain '{other}'; expected desktop, browser, mobile, or grounding"
            ))),
        }
    }
}

/// SkyCUA v1 route (`types.py::RouteName`).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteName {
    #[default]
    Fast,
    Native,
}

/// SkyCUA v1 image encoding (`types.py::ImageEncoding`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImageEncoding {
    Png,
    Jpeg,
    Rgb,
}

impl ImageEncoding {
    pub fn parse(raw: &str) -> Result<Self, ComputerError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "jpeg" | "jpg" => Ok(Self::Jpeg),
            "png" => Ok(Self::Png),
            "rgb" => Ok(Self::Rgb),
            other => Err(ComputerError::invalid(format!(
                "Unsupported frame format '{other}'; expected jpeg or png"
            ))),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpeg",
            Self::Rgb => "rgb",
        }
    }
}

/// SkyCUA v1 terminal outcome (`types.py::TerminalKind`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalKind {
    Finished,
    Infeasible,
    NeedsUser,
    GroundingRefusal,
}

/// One visual observation frame serialized in `ActRequest` (`types.py::ObservationFrame`).
///
/// Remote `path` is never serialized (`wire.py` explicitly forbids remote paths).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObservationFrame {
    pub width: u32,
    pub height: u32,
    pub encoding: ImageEncoding,
    pub data: String,
    #[serde(default = "default_channels")]
    pub channels: u8,
    #[serde(default = "default_dtype")]
    pub dtype: String,
    #[serde(default)]
    pub stride: Option<u32>,
    #[serde(default)]
    pub pixel_sha256: Option<String>,
}

impl ObservationFrame {
    /// Construct a validated JPEG or PNG `ObservationFrame` from base64 data.
    pub fn from_base64(
        width: u32,
        height: u32,
        encoding: ImageEncoding,
        base64_data: String,
        pixel_sha256: Option<String>,
    ) -> Result<Self, ComputerError> {
        if width == 0 || height == 0 || (width as u64) * (height as u64) > 16_777_216 {
            return Err(ComputerError::invalid(format!(
                "Invalid observation dimensions {width}x{height} (must be positive and <= 16 MP)"
            )));
        }
        if base64_data.is_empty() {
            return Err(ComputerError::invalid("Missing observation image data"));
        }
        Ok(Self {
            width,
            height,
            encoding,
            data: base64_data,
            channels: 3,
            dtype: "uint8".to_string(),
            stride: None,
            pixel_sha256,
        })
    }
}

/// Lossless atomic GUI action (`types.py::AtomicAction`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AtomicAction {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub point: Option<[f64; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_point: Option<[f64; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub amount: Option<i64>,
    #[serde(default = "default_one_u32")]
    pub repeat: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub enter: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub clear: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub select: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub button: Option<String>,
    #[serde(default = "default_empty_object")]
    pub raw_args: Value,
}

impl AtomicAction {
    /// Deterministic fingerprint used to track repeated identical actions across turns.
    fn fingerprint(&self) -> String {
        let pt = self
            .point
            .map(|[x, y]| format!("{:.3},{:.3}", x, y))
            .unwrap_or_default();
        let ep = self
            .end_point
            .map(|[x, y]| format!("{:.3},{:.3}", x, y))
            .unwrap_or_default();
        format!(
            "{}|{pt}|{ep}|{:?}|{:?}|{:?}|{:?}|{:?}",
            self.kind, self.text, self.key, self.keys, self.direction, self.amount
        )
    }
}

/// Ordered action plan + terminal signal (`types.py::ActionPlan`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionPlan {
    #[serde(default)]
    pub actions: Vec<AtomicAction>,
    #[serde(default)]
    pub terminal: Option<TerminalKind>,
    #[serde(default)]
    pub terminal_message: String,
    #[serde(default)]
    pub raw_text: Option<String>,
    #[serde(default = "default_coord_protocol")]
    pub coordinate_protocol: String,
}

impl Default for ActionPlan {
    fn default() -> Self {
        Self {
            actions: Vec::new(),
            terminal: None,
            terminal_message: String::new(),
            raw_text: None,
            coordinate_protocol: default_coord_protocol(),
        }
    }
}

/// One executed historical turn (`types.py::HistoryItem`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoryItem {
    pub step: usize,
    pub accepted_route: RouteName,
    pub plan: ActionPlan,
    #[serde(default)]
    pub feedback: String,
    #[serde(default)]
    pub native_response: Option<String>,
    #[serde(default)]
    pub frame_ref: Option<String>,
}

/// Dual-path routing & stall state (`types.py::RoutingState`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoutingState {
    #[serde(default)]
    pub escalations_used: u32,
    #[serde(default)]
    pub sticky_remaining: u32,
    #[serde(default)]
    pub stall_detected: bool,
    #[serde(default)]
    pub stall_count: u32,
    #[serde(default)]
    pub repeat_action_count: u32,
    #[serde(default)]
    pub same_frame_count: u32,
    #[serde(default)]
    pub verify_before_finish: bool,
    /// Omitted when 0 for legacy v1 server compatibility (`wire.py::encode_request`).
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub max_slow_steps_per_ep: u32,
}

impl Default for RoutingState {
    fn default() -> Self {
        Self {
            escalations_used: 0,
            sticky_remaining: 0,
            stall_detected: false,
            stall_count: 0,
            repeat_action_count: 0,
            same_frame_count: 0,
            verify_before_finish: true,
            max_slow_steps_per_ep: 0,
        }
    }
}

/// Exact `POST /v1/cua/act` request payload (`types.py::ActRequest` + `wire.py`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActRequest {
    pub version: u32,
    pub task: String,
    pub domain: SkyCuaDomain,
    pub mode: InferenceMode,
    pub request_id: String,
    pub episode_id: String,
    pub step: usize,
    pub observation: ObservationFrame,
    #[serde(default)]
    pub history: Vec<HistoryItem>,
    #[serde(default)]
    pub history_frames: Vec<ObservationFrame>,
    #[serde(default = "default_empty_object")]
    pub context: Value,
    #[serde(default)]
    pub routing: RoutingState,
    #[serde(default)]
    pub capabilities: Option<Vec<String>>,
    #[serde(default = "default_profile")]
    pub profile: String,
    #[serde(default)]
    pub max_new_tokens: Option<u32>,
    /// Omitted when `false` for legacy v1 server compatibility (`wire.py::encode_request`).
    #[serde(default, skip_serializing_if = "is_false")]
    pub return_token_ids: bool,
}

/// Route decision metadata returned by `skycua-serve` (`types.py::RouteInfo`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RouteInfo {
    #[serde(default)]
    pub attempted: Vec<RouteName>,
    #[serde(default)]
    pub accepted: RouteName,
    #[serde(default = "default_route_reason")]
    pub reason: String,
    #[serde(default)]
    pub fallback: bool,
    #[serde(default)]
    pub entropy: Option<f64>,
    #[serde(default)]
    pub uncertainty: Option<f64>,
}

impl Default for RouteInfo {
    fn default() -> Self {
        Self {
            attempted: vec![RouteName::Fast],
            accepted: RouteName::Fast,
            reason: default_route_reason(),
            fallback: false,
            entropy: None,
            uncertainty: None,
        }
    }
}

/// Token usage returned by `skycua-serve` (`types.py::UsageInfo`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageInfo {
    #[serde(default)]
    pub input_tokens: Option<u64>,
    #[serde(default)]
    pub prompt_tokens: Option<u64>,
    #[serde(default)]
    pub writer_tokens: u64,
    #[serde(default)]
    pub native_tokens: u64,
    #[serde(default)]
    pub decode_tokens: u64,
    #[serde(default)]
    pub thinking_tokens: u64,
}

/// Server-side stage timings returned by `skycua-serve` (`types.py::TimingMs`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TimingMs {
    #[serde(default)]
    pub queue: Option<f64>,
    #[serde(default)]
    pub preprocess: Option<f64>,
    #[serde(default)]
    pub vision: Option<f64>,
    #[serde(default)]
    pub prefill: Option<f64>,
    #[serde(default)]
    pub head: Option<f64>,
    #[serde(default)]
    pub decode: Option<f64>,
    #[serde(default)]
    pub model_total: Option<f64>,
    #[serde(default)]
    pub server_total: Option<f64>,
}

/// Exact `POST /v1/cua/act` response payload (`types.py::ActResult`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActResult {
    #[serde(default = "default_one_u32")]
    pub version: u32,
    #[serde(default)]
    pub request_id: String,
    pub status: String,
    #[serde(default)]
    pub plan: ActionPlan,
    #[serde(default)]
    pub route: RouteInfo,
    #[serde(default)]
    pub usage: UsageInfo,
    #[serde(default)]
    pub timing_ms: TimingMs,
    #[serde(default = "default_profile")]
    pub profile_id: String,
    #[serde(default)]
    pub failure_kind: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default)]
    pub raw_model_output: Option<String>,
    #[serde(default)]
    pub finish_reason: Option<String>,
    #[serde(default = "default_empty_object")]
    pub metadata: Value,
}

/// Response from `GET /readyz` (`server.py::ready`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadyzResponse {
    pub ready: bool,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub backend: Option<String>,
    #[serde(default)]
    pub supported_modes: Vec<String>,
    #[serde(default)]
    pub protocol_version: Option<u32>,
}

// ----------------------------------------------------------------- HTTP client

/// Synchronous HTTP/1.1 client for `skycua-serve` built on TerminalX's patched `ureq`.
#[derive(Debug, Clone)]
pub struct SkyCuaHttpClient {
    endpoint: String,
    timeout: Duration,
    max_retries: usize,
    agent: ureq::Agent,
}

impl SkyCuaHttpClient {
    pub fn new(endpoint: impl Into<String>, timeout: Duration, max_retries: usize) -> Result<Self, ComputerError> {
        let trimmed = endpoint.into().trim().trim_end_matches('/').to_string();
        if trimmed.is_empty() || (!trimmed.starts_with("http://") && !trimmed.starts_with("https://")) {
            return Err(ComputerError::invalid(format!(
                "Invalid SkyCUA endpoint '{trimmed}'; expected http:// or https:// URL"
            )));
        }
        let timeout = timeout.max(Duration::from_millis(50));
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(timeout.min(Duration::from_secs(5)))
            .timeout_read(timeout)
            .timeout_write(timeout)
            .build();
        Ok(Self {
            endpoint: trimmed,
            timeout,
            max_retries,
            agent,
        })
    }

    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    /// Probe `GET /readyz` and verify the server is ready and speaks protocol v1.
    pub fn check_readyz(&self) -> Result<ReadyzResponse, ComputerError> {
        let url = format!("{}/readyz", self.endpoint);
        let resp = match self.agent.get(&url).call() {
            Ok(resp) => resp,
            Err(ureq::Error::Status(code, resp)) => {
                let body = resp.into_string().unwrap_or_default();
                return Err(ComputerError::new(
                    "skycua_not_ready",
                    format!("SkyCUA /readyz returned HTTP {code}: {}", body.trim()),
                ));
            }
            Err(ureq::Error::Transport(transport)) => {
                return Err(map_transport_error("GET /readyz", &transport));
            }
        };
        let parsed: ReadyzResponse = resp.into_json().map_err(|e| {
            ComputerError::new(
                "skycua_protocol_error",
                format!("Failed to parse SkyCUA /readyz response: {e}"),
            )
        })?;
        if !parsed.ready {
            return Err(ComputerError::new(
                "skycua_not_ready",
                format!("SkyCUA server is not ready (status: {})", parsed.status),
            ));
        }
        if let Some(version) = parsed.protocol_version {
            if version != SKYCUA_PROTOCOL_VERSION {
                return Err(ComputerError::new(
                    "provider_incompatible",
                    format!(
                        "SkyCUA server protocol_version {version} is incompatible with required v{SKYCUA_PROTOCOL_VERSION}"
                    ),
                ));
            }
        }
        Ok(parsed)
    }

    /// Call `POST /v1/cua/act` (auto-falling back to `POST /act` on HTTP 404),
    /// retrying transient transport drops / 429 / 503 with bounded backoff.
    ///
    /// Returns `(result, retries_used)`.
    pub fn act_with_retries(&self, request: &ActRequest) -> Result<(ActResult, usize), ComputerError> {
        let primary_url = format!("{}/v1/cua/act", self.endpoint);
        let fallback_url = format!("{}/act", self.endpoint);
        let mut use_fallback = false;
        let payload = serde_json::to_value(request).map_err(|e| {
            ComputerError::invalid(format!("Failed to serialize SkyCUA ActRequest: {e}"))
        })?;

        let mut attempt: usize = 0;
        loop {
            let url = if use_fallback {
                &fallback_url
            } else {
                &primary_url
            };
            let call_result = self
                .agent
                .post(url)
                .set("Content-Type", "application/json")
                .send_json(payload.clone());

            match call_result {
                Ok(resp) => {
                    let result: ActResult = resp.into_json().map_err(|e| {
                        ComputerError::new(
                            "skycua_protocol_error",
                            format!("Failed to parse SkyCUA act response: {e}"),
                        )
                    })?;
                    return validate_act_result(request, result).map(|r| (r, attempt));
                }
                Err(ureq::Error::Status(404, _)) if !use_fallback => {
                    use_fallback = true;
                    continue;
                }
                Err(ureq::Error::Status(code, resp)) if matches!(code, 429 | 502 | 503 | 504) => {
                    let body = resp.into_string().unwrap_or_default();
                    if attempt < self.max_retries {
                        attempt += 1;
                        retry_backoff(attempt);
                        continue;
                    }
                    return Err(ComputerError::new(
                        "skycua_server_error",
                        format!(
                            "SkyCUA server returned HTTP {code} after {attempt} retries: {}",
                            body.trim()
                        ),
                    ));
                }
                Err(ureq::Error::Status(code, resp)) => {
                    let body = resp.into_string().unwrap_or_default();
                    return Err(ComputerError::new(
                        if code == 422 || code == 400 {
                            "invalid_argument"
                        } else {
                            "skycua_server_error"
                        },
                        format!("SkyCUA act returned HTTP {code}: {}", body.trim()),
                    ));
                }
                Err(ureq::Error::Transport(transport)) => {
                    let err = map_transport_error("POST /v1/cua/act", &transport);
                    if attempt < self.max_retries && is_retryable_transport(&transport) {
                        attempt += 1;
                        retry_backoff(attempt);
                        continue;
                    }
                    return Err(err);
                }
            }
        }
    }

    pub fn act(&self, request: &ActRequest) -> Result<ActResult, ComputerError> {
        self.act_with_retries(request).map(|(result, _)| result)
    }
}

fn retry_backoff(attempt: usize) {
    let delay_ms = match attempt {
        1 => 75,
        2 => 200,
        _ => 400,
    };
    std::thread::sleep(Duration::from_millis(delay_ms));
}

fn is_retryable_transport(transport: &ureq::Transport) -> bool {
    if timed_out(transport) {
        return false;
    }
    matches!(
        transport.kind(),
        ureq::ErrorKind::Io
            | ureq::ErrorKind::ConnectionFailed
            | ureq::ErrorKind::ProxyConnect
            | ureq::ErrorKind::BadStatus
    )
}

/// Whether the server took too long. Known by the kind of the error under it:
/// each system has words of its own for that, and Windows' do not say "timed out".
fn timed_out(transport: &ureq::Transport) -> bool {
    let mut cause = std::error::Error::source(transport);
    while let Some(error) = cause {
        if error.downcast_ref::<std::io::Error>().is_some_and(|error| error.kind() == std::io::ErrorKind::TimedOut) {
            return true;
        }
        cause = error.source();
    }
    let said = transport.to_string().to_ascii_lowercase();
    said.contains("timed out") || said.contains("timeout")
}

fn map_transport_error(op: &str, transport: &ureq::Transport) -> ComputerError {
    let detail = transport.to_string();
    if timed_out(transport) {
        ComputerError::new("action_timeout", format!("SkyCUA {op} timed out: {detail}"))
    } else {
        ComputerError::new(
            "skycua_connection_error",
            format!("SkyCUA {op} connection failed ({:?}): {detail}", transport.kind()),
        )
    }
}

fn validate_act_result(request: &ActRequest, result: ActResult) -> Result<ActResult, ComputerError> {
    if result.version != request.version {
        return Err(ComputerError::new(
            "skycua_protocol_error",
            format!(
                "SkyCUA response version {} did not match request version {}",
                result.version, request.version
            ),
        ));
    }
    if !result.request_id.is_empty() && result.request_id != request.request_id {
        return Err(ComputerError::new(
            "skycua_protocol_error",
            format!(
                "SkyCUA response request_id '{}' did not match '{}'",
                result.request_id, request.request_id
            ),
        ));
    }
    if result.status != "ok" {
        let kind = result.failure_kind.as_deref().unwrap_or("model_error");
        let detail = result
            .error_message
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("SkyCUA inference returned error status");
        return Err(ComputerError::new(
            "skycua_inference_error",
            format!("{kind}: {detail}"),
        ));
    }
    Ok(result)
}

// ------------------------------------------------ coordinate & action mapping

/// Logical window dimensions paired with captured frame pixel dimensions and
/// `ScreenshotScalePolicy` scale (`scale = frame_px / window_pt`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WindowGeometry {
    pub width: f64,
    pub height: f64,
    pub frame_width: u32,
    pub frame_height: u32,
    pub scale: f64,
}

impl WindowGeometry {
    /// Extract geometry from a `captureFrame` response (supports both flat
    /// Swift `captureFrame` shape and nested `screenshot` fallback shape).
    pub fn from_frame_response(frame: &Value) -> Result<Self, ComputerError> {
        let shot = frame.get("screenshot").filter(|v| v.is_object());
        let frame_width = frame
            .get("width")
            .and_then(Value::as_u64)
            .or_else(|| shot.and_then(|s| s.get("width")).and_then(Value::as_u64))
            .unwrap_or(0) as u32;
        let frame_height = frame
            .get("height")
            .and_then(Value::as_u64)
            .or_else(|| shot.and_then(|s| s.get("height")).and_then(Value::as_u64))
            .unwrap_or(0) as u32;
        let scale = frame
            .get("scale")
            .and_then(Value::as_f64)
            .or_else(|| shot.and_then(|s| s.get("scale")).and_then(Value::as_f64))
            .filter(|s| s.is_finite() && *s > 0.0)
            .unwrap_or(1.0);

        let window = frame.get("window").filter(|v| v.is_object());
        let win_w = window
            .and_then(|w| w.get("width"))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v > 0.0)
            .unwrap_or_else(|| (frame_width as f64) / scale);
        let win_h = window
            .and_then(|w| w.get("height"))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v > 0.0)
            .unwrap_or_else(|| (frame_height as f64) / scale);

        if !(win_w.is_finite() && win_w > 0.0 && win_h.is_finite() && win_h > 0.0) {
            return Err(ComputerError::invalid(
                "Captured frame has missing or zero window dimensions",
            ));
        }

        Ok(Self {
            width: win_w,
            height: win_h,
            frame_width: frame_width.max(1),
            frame_height: frame_height.max(1),
            scale,
        })
    }

    /// Convert a SkyCUA coordinate pair into TerminalX window-local logical
    /// points `[0, width] x [0, height]`.
    pub fn to_window_point(&self, coord: [f64; 2], protocol: &str) -> Result<(f64, f64), ComputerError> {
        let [raw_x, raw_y] = coord;
        if !raw_x.is_finite() || !raw_y.is_finite() {
            return Err(ComputerError::invalid("SkyCUA action coordinate must be finite"));
        }
        let proto = protocol.trim().to_ascii_lowercase();
        let (x, y) = match proto.as_str() {
            "normalized_0_1" => (
                raw_x.clamp(0.0, 1.0) * self.width,
                raw_y.clamp(0.0, 1.0) * self.height,
            ),
            "normalized_0_1000" | "0_1000" => (
                (raw_x / 1000.0).clamp(0.0, 1.0) * self.width,
                (raw_y / 1000.0).clamp(0.0, 1.0) * self.height,
            ),
            "normalized_0_999" | "0_999" | "official" | "webarena" => (
                (raw_x / 999.0).clamp(0.0, 1.0) * self.width,
                (raw_y / 999.0).clamp(0.0, 1.0) * self.height,
            ),
            "pixels" | "pixel" | "screenshot_pixels" => (
                (raw_x / self.scale).clamp(0.0, self.width),
                (raw_y / self.scale).clamp(0.0, self.height),
            ),
            "window" | "window_points" => (
                raw_x.clamp(0.0, self.width),
                raw_y.clamp(0.0, self.height),
            ),
            // Unspecified or "auto" protocol: treat [0, 1] as normalized_0_1,
            // (1, 1000] as normalized_0_1000, and > 1000 as screenshot pixels.
            _ => {
                if raw_x > 1.0 || raw_y > 1.0 {
                    if raw_x <= 1000.0 && raw_y <= 1000.0 {
                        (
                            (raw_x / 1000.0).clamp(0.0, 1.0) * self.width,
                            (raw_y / 1000.0).clamp(0.0, 1.0) * self.height,
                        )
                    } else {
                        (
                            (raw_x / self.scale).clamp(0.0, self.width),
                            (raw_y / self.scale).clamp(0.0, self.height),
                        )
                    }
                } else {
                    (
                        raw_x.clamp(0.0, 1.0) * self.width,
                        raw_y.clamp(0.0, 1.0) * self.height,
                    )
                }
            }
        };
        Ok((round2(x), round2(y)))
    }

    /// Normalize a point back to `[0.0, 1.0]` so recorded `HistoryItem.plan`
    /// always satisfies `wire.py::decode_request`'s strict `normalized_0_1` check.
    pub fn to_normalized_0_1(&self, coord: [f64; 2], protocol: &str) -> [f64; 2] {
        match self.to_window_point(coord, protocol) {
            Ok((wx, wy)) => [
                (wx / self.width).clamp(0.0, 1.0),
                (wy / self.height).clamp(0.0, 1.0),
            ],
            Err(_) => [0.0, 0.0],
        }
    }

    pub fn center(&self) -> (f64, f64) {
        (round2(self.width / 2.0), round2(self.height / 2.0))
    }
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

/// Normalize a SkyCUA plan so its stored history copy uses `normalized_0_1`
/// with coordinates strictly in `[0.0, 1.0]`.
pub fn normalize_plan_for_history(plan: &ActionPlan, geom: &WindowGeometry) -> ActionPlan {
    let actions = plan
        .actions
        .iter()
        .map(|a| {
            let mut copy = a.clone();
            if let Some(pt) = copy.point {
                copy.point = Some(geom.to_normalized_0_1(pt, &plan.coordinate_protocol));
            }
            if let Some(ep) = copy.end_point {
                copy.end_point = Some(geom.to_normalized_0_1(ep, &plan.coordinate_protocol));
            }
            copy
        })
        .collect();
    ActionPlan {
        actions,
        terminal: plan.terminal,
        terminal_message: plan.terminal_message.clone(),
        raw_text: plan.raw_text.clone(),
        coordinate_protocol: "normalized_0_1".to_string(),
    }
}

/// Map SkyCUA key names (`Enter`, `ArrowDown`, `Control`, `Meta`, etc.) onto
/// TerminalX's validated key vocabulary (`validation.rs`).
pub fn normalize_key_name(raw: &str) -> String {
    let trimmed = raw.trim();
    match trimmed.to_ascii_lowercase().as_str() {
        "enter" | "return" | "kp_enter" => "Return".to_string(),
        "esc" | "escape" => "Escape".to_string(),
        "tab" => "Tab".to_string(),
        "backspace" => "Backspace".to_string(),
        "delete" | "del" => "Delete".to_string(),
        "space" | " " => "Space".to_string(),
        "arrowup" | "up" => "Up".to_string(),
        "arrowdown" | "down" => "Down".to_string(),
        "arrowleft" | "left" => "Left".to_string(),
        "arrowright" | "right" => "Right".to_string(),
        "pageup" | "page_up" => "PageUp".to_string(),
        "pagedown" | "page_down" => "PageDown".to_string(),
        "home" => "Home".to_string(),
        "end" => "End".to_string(),
        "insert" => "Insert".to_string(),
        "control" | "ctrl" => "Ctrl".to_string(),
        "command" | "cmd" | "meta" | "super" | "win" => "Cmd".to_string(),
        "cmdorctrl" | "commandorcontrol" => "CmdOrCtrl".to_string(),
        "alt" | "option" => "Alt".to_string(),
        "shift" => "Shift".to_string(),
        _ => trimmed.to_string(),
    }
}

/// Build a TerminalX hotkey chord string (`Modifier+...+Key`) from SkyCUA `keys` or `key`.
pub fn normalize_hotkey_chord(keys: &[String], fallback_key: Option<&str>) -> Result<String, ComputerError> {
    let parts: Vec<String> = if !keys.is_empty() {
        keys.iter()
            .flat_map(|part| part.split('+'))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(normalize_key_name)
            .collect()
    } else if let Some(combo) = fallback_key {
        combo
            .split('+')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(normalize_key_name)
            .collect()
    } else {
        Vec::new()
    };
    if parts.len() < 2 {
        return Err(ComputerError::invalid(
            "SkyCUA hotkey action requires at least one modifier and a key",
        ));
    }
    Ok(parts.join("+"))
}

/// Output of translating a SkyCUA `ActionPlan` into TerminalX `executeBatch` actions.
#[derive(Debug, Clone, PartialEq)]
pub struct TranslatedPlan {
    pub batch_actions: Vec<Value>,
    pub terminal: Option<TerminalKind>,
    pub terminal_message: String,
    pub skipped_notes: Vec<String>,
}

/// Translate a SkyCUA `ActionPlan` into TerminalX `executeBatch` JSON action items.
pub fn translate_plan_to_batch_actions(
    plan: &ActionPlan,
    geom: &WindowGeometry,
) -> Result<TranslatedPlan, ComputerError> {
    let mut batch_actions = Vec::new();
    let mut terminal = plan.terminal;
    let mut terminal_message = plan.terminal_message.clone();
    let mut skipped_notes = Vec::new();
    let proto = &plan.coordinate_protocol;

    for action in &plan.actions {
        let kind = action.kind.trim().to_ascii_lowercase();
        match kind.as_str() {
            "done" | "finish" | "finished" | "answer" => {
                terminal = Some(TerminalKind::Finished);
                if terminal_message.is_empty() {
                    if let Some(msg) = &action.text {
                        terminal_message = msg.clone();
                    }
                }
                break;
            }
            "fail" | "infeasible" => {
                terminal = Some(TerminalKind::Infeasible);
                if terminal_message.is_empty() {
                    if let Some(msg) = &action.text {
                        terminal_message = msg.clone();
                    }
                }
                break;
            }
            "call_user" | "calluser" | "needs_user" => {
                terminal = Some(TerminalKind::NeedsUser);
                if terminal_message.is_empty() {
                    if let Some(msg) = &action.text {
                        terminal_message = msg.clone();
                    }
                }
                break;
            }
            "click" => {
                let pt = action.point.ok_or_else(|| {
                    ComputerError::invalid("SkyCUA click action is missing point")
                })?;
                let (x, y) = geom.to_window_point(pt, proto)?;
                let button = action
                    .button
                    .as_deref()
                    .map(str::to_ascii_lowercase)
                    .unwrap_or_else(|| "left".to_string());
                let click_count = action.repeat.max(1);
                let mut item = json!({
                    "type": "click",
                    "x": x,
                    "y": y,
                    "mouseButton": button,
                    "clickCount": click_count,
                });
                if !action.keys.is_empty() {
                    let mods = action
                        .keys
                        .iter()
                        .map(|k| normalize_key_name(k))
                        .collect::<Vec<_>>()
                        .join("+");
                    item["modifiers"] = json!(mods);
                }
                batch_actions.push(item);
            }
            "double_click" | "doubleclick" => {
                let pt = action.point.ok_or_else(|| {
                    ComputerError::invalid("SkyCUA double_click action is missing point")
                })?;
                let (x, y) = geom.to_window_point(pt, proto)?;
                batch_actions.push(json!({ "type": "doubleClick", "x": x, "y": y }));
            }
            "triple_click" | "tripleclick" => {
                let pt = action.point.ok_or_else(|| {
                    ComputerError::invalid("SkyCUA triple_click action is missing point")
                })?;
                let (x, y) = geom.to_window_point(pt, proto)?;
                batch_actions.push(json!({ "type": "tripleClick", "x": x, "y": y }));
            }
            "right_click" | "rightclick" => {
                let pt = action.point.ok_or_else(|| {
                    ComputerError::invalid("SkyCUA right_click action is missing point")
                })?;
                let (x, y) = geom.to_window_point(pt, proto)?;
                batch_actions.push(json!({ "type": "rightClick", "x": x, "y": y }));
            }
            "middle_click" | "middleclick" => {
                let pt = action.point.ok_or_else(|| {
                    ComputerError::invalid("SkyCUA middle_click action is missing point")
                })?;
                let (x, y) = geom.to_window_point(pt, proto)?;
                batch_actions.push(json!({ "type": "middleClick", "x": x, "y": y }));
            }
            "long_press" | "longpress" => {
                let pt = action.point.ok_or_else(|| {
                    ComputerError::invalid("SkyCUA long_press action is missing point")
                })?;
                let (x, y) = geom.to_window_point(pt, proto)?;
                batch_actions.push(json!({ "type": "click", "x": x, "y": y, "mouseButton": "left", "clickCount": 1 }));
                if let Some(ms) = action.duration_ms.filter(|ms| *ms > 0) {
                    batch_actions.push(json!({ "type": "wait", "ms": ms.min(MAX_WAIT_ACTION_MS) }));
                }
            }
            "hover" | "move" | "move_to" => {
                let pt = action.point.ok_or_else(|| {
                    ComputerError::invalid("SkyCUA move/hover action is missing point")
                })?;
                let (x, y) = geom.to_window_point(pt, proto)?;
                batch_actions.push(json!({ "type": "move", "x": x, "y": y }));
            }
            "drag" => {
                let start = action.point.ok_or_else(|| {
                    ComputerError::invalid("SkyCUA drag action is missing start point")
                })?;
                let end = action.end_point.ok_or_else(|| {
                    ComputerError::invalid("SkyCUA drag action is missing end_point")
                })?;
                let (from_x, from_y) = geom.to_window_point(start, proto)?;
                let (to_x, to_y) = geom.to_window_point(end, proto)?;
                batch_actions.push(json!({
                    "type": "drag",
                    "fromX": from_x,
                    "fromY": from_y,
                    "toX": to_x,
                    "toY": to_y,
                }));
            }
            "type" | "type_text" => {
                if let Some(pt) = action.point {
                    let (x, y) = geom.to_window_point(pt, proto)?;
                    batch_actions.push(json!({ "type": "click", "x": x, "y": y, "mouseButton": "left", "clickCount": 1 }));
                }
                if action.clear {
                    batch_actions.push(json!({ "type": "hotkey", "key": "CmdOrCtrl+a" }));
                    batch_actions.push(json!({ "type": "pressKey", "key": "Backspace" }));
                }
                let raw_text = action.text.as_deref().unwrap_or("");
                let normalized = raw_text.replace("\r\n", "\n").replace('\r', "\n");
                for (idx, chunk) in normalized.split('\n').enumerate() {
                    if idx > 0 {
                        batch_actions.push(json!({ "type": "pressKey", "key": "Return" }));
                    }
                    if !chunk.is_empty() {
                        batch_actions.push(json!({ "type": "typeText", "text": chunk }));
                    }
                }
                if action.enter && !normalized.ends_with('\n') {
                    batch_actions.push(json!({ "type": "pressKey", "key": "Return" }));
                }
            }
            "paste" | "paste_text" => {
                let text = action.text.as_deref().filter(|t| !t.is_empty()).ok_or_else(|| {
                    ComputerError::invalid("SkyCUA paste action is missing text")
                })?;
                if let Some(pt) = action.point {
                    let (x, y) = geom.to_window_point(pt, proto)?;
                    batch_actions.push(json!({ "type": "click", "x": x, "y": y }));
                }
                batch_actions.push(json!({ "type": "pasteText", "text": text }));
            }
            "key" | "press_key" => {
                let raw_key = action
                    .key
                    .as_deref()
                    .filter(|k| !k.trim().is_empty())
                    .ok_or_else(|| ComputerError::invalid("SkyCUA key action is missing key"))?;
                let key = normalize_key_name(raw_key);
                let repeat = action.repeat.clamp(1, 20);
                if key.contains('+') && key != "+" {
                    for _ in 0..repeat {
                        batch_actions.push(json!({ "type": "hotkey", "key": key }));
                    }
                } else {
                    batch_actions.push(json!({ "type": "pressKey", "key": key, "repeat": repeat }));
                }
            }
            "hotkey" => {
                let chord = normalize_hotkey_chord(&action.keys, action.key.as_deref())?;
                batch_actions.push(json!({ "type": "hotkey", "key": chord }));
            }
            "scroll" => {
                let (x, y) = match action.point {
                    Some(pt) => geom.to_window_point(pt, proto)?,
                    None => geom.center(),
                };
                let direction = action
                    .direction
                    .as_deref()
                    .map(str::to_ascii_lowercase)
                    .unwrap_or_else(|| "down".to_string());
                if !matches!(direction.as_str(), "up" | "down" | "left" | "right") {
                    return Err(ComputerError::invalid(format!(
                        "Unsupported SkyCUA scroll direction '{direction}'"
                    )));
                }
                let amount = action.amount.unwrap_or(3).abs().max(1);
                batch_actions.push(json!({
                    "type": "scroll",
                    "x": x,
                    "y": y,
                    "direction": direction,
                    "amount": amount,
                }));
            }
            "wait" => {
                let ms = action.duration_ms.unwrap_or(500).min(MAX_WAIT_ACTION_MS);
                batch_actions.push(json!({ "type": "wait", "ms": ms }));
            }
            "navigate_back" => {
                batch_actions.push(json!({ "type": "hotkey", "key": "CmdOrCtrl+[" }));
            }
            "navigate_home" => {
                batch_actions.push(json!({ "type": "hotkey", "key": "CmdOrCtrl+Shift+h" }));
            }
            "screenshot" => {
                skipped_notes.push("screenshot requested (captured automatically next turn)".into());
            }
            other => {
                skipped_notes.push(format!("unsupported SkyCUA action kind '{other}' skipped"));
            }
        }
    }

    Ok(TranslatedPlan {
        batch_actions,
        terminal,
        terminal_message,
        skipped_notes,
    })
}

// -------------------------------------------------- real-time dual-path engine

/// Configuration for `run_skycua_loop`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkyCuaConfig {
    pub app: String,
    pub task: String,
    #[serde(default = "default_endpoint")]
    pub endpoint: String,
    #[serde(default)]
    pub domain: SkyCuaDomain,
    #[serde(default)]
    pub mode: InferenceMode,
    #[serde(default)]
    pub window_id: Option<u64>,
    #[serde(default)]
    pub window_index: Option<u64>,
    #[serde(default)]
    pub restore_window: bool,
    #[serde(default = "default_max_steps")]
    pub max_steps: usize,
    #[serde(default = "default_stall_threshold")]
    pub stall_threshold: u32,
    #[serde(default = "default_http_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default = "default_http_max_retries")]
    pub max_retries: usize,
    #[serde(default = "default_frame_format")]
    pub frame_format: String,
    #[serde(default = "default_frame_quality")]
    pub frame_quality: f64,
    #[serde(default = "default_frame_max_edge")]
    pub frame_max_edge: u32,
    #[serde(default = "default_true")]
    pub fast_path: bool,
    #[serde(default)]
    pub skip_readyz: bool,
    #[serde(default)]
    pub max_new_tokens: Option<u32>,
    #[serde(default = "default_true")]
    pub verify_before_finish: bool,
    #[serde(default)]
    pub max_slow_steps_per_ep: u32,
}

fn default_endpoint() -> String {
    DEFAULT_SKYCUA_ENDPOINT.to_string()
}
fn default_max_steps() -> usize {
    DEFAULT_MAX_STEPS
}
fn default_stall_threshold() -> u32 {
    DEFAULT_STALL_THRESHOLD
}
fn default_http_timeout_ms() -> u64 {
    DEFAULT_HTTP_TIMEOUT_MS
}
fn default_http_max_retries() -> usize {
    DEFAULT_HTTP_MAX_RETRIES
}
fn default_frame_format() -> String {
    DEFAULT_FRAME_FORMAT.to_string()
}
fn default_frame_quality() -> f64 {
    DEFAULT_FRAME_QUALITY
}
fn default_frame_max_edge() -> u32 {
    DEFAULT_FRAME_MAX_EDGE
}
fn default_true() -> bool {
    true
}

impl SkyCuaConfig {
    pub fn from_params(params: &Value) -> Result<Self, ComputerError> {
        let mut cfg: Self = serde_json::from_value(params.clone()).map_err(|e| {
            ComputerError::invalid(format!("Invalid SkyCUA run parameters: {e}"))
        })?;
        cfg.app = cfg.app.trim().to_string();
        cfg.task = cfg.task.trim().to_string();
        if cfg.app.is_empty() {
            return Err(ComputerError::invalid("Missing required app"));
        }
        if cfg.task.is_empty() {
            return Err(ComputerError::invalid("Missing required task"));
        }
        if cfg.window_id.is_some() && cfg.window_index.is_some() {
            return Err(ComputerError::invalid(
                "Window targeting accepts either windowId or windowIndex, not both",
            ));
        }
        if cfg.max_steps == 0 || cfg.max_steps > HARD_MAX_STEPS {
            return Err(ComputerError::invalid(format!(
                "maxSteps must be between 1 and {HARD_MAX_STEPS}"
            )));
        }
        if cfg.stall_threshold == 0 {
            return Err(ComputerError::invalid("stallThreshold must be >= 1"));
        }
        if cfg.timeout_ms < 50 {
            return Err(ComputerError::invalid("timeoutMs must be >= 50"));
        }
        ImageEncoding::parse(&cfg.frame_format)?;
        if !cfg.frame_quality.is_finite() || cfg.frame_quality <= 0.0 || cfg.frame_quality > 1.0 {
            return Err(ComputerError::invalid("frameQuality must be in (0.0, 1.0]"));
        }
        if !(64..=4096).contains(&cfg.frame_max_edge) {
            return Err(ComputerError::invalid("frameMaxEdge must be in [64, 4096]"));
        }
        if cfg.max_slow_steps_per_ep > 0 && cfg.mode.is_native_only() {
            return Err(ComputerError::invalid(
                "maxSlowStepsPerEp cannot be set on native-only modes",
            ));
        }
        Ok(cfg)
    }
}

/// Per-turn telemetry recorded by `SkyCuaSession`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnTelemetry {
    pub step: usize,
    pub request_id: String,
    pub capture_ms: f64,
    pub policy_ms: f64,
    pub exec_ms: f64,
    pub total_ms: f64,
    pub route: RouteName,
    pub route_reason: String,
    pub stall: bool,
    pub unchanged_frame: bool,
    pub actions_count: usize,
    pub frame_bytes: usize,
    pub retries: usize,
    pub cpm: f64,
}

/// Why a SkyCUA episode stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkyCuaStopReason {
    Finished,
    Infeasible,
    NeedsUser,
    GroundingRefusal,
    MaxStepsReached,
}

/// Final structured report returned by `run_skycua_loop`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkyCuaRunResult {
    pub episode_id: String,
    pub stop_reason: SkyCuaStopReason,
    pub terminal_message: String,
    pub steps: usize,
    pub total_actions: usize,
    pub fast_turns: usize,
    pub native_turns: usize,
    pub stall_escalations: usize,
    pub unchanged_frames: usize,
    pub total_retries: usize,
    pub elapsed_ms: f64,
    pub avg_capture_ms: f64,
    pub avg_policy_ms: f64,
    pub avg_exec_ms: f64,
    pub overall_cpm: f64,
    pub turns: Vec<TurnTelemetry>,
}

/// Stateful real-time SkyCUA episode session holding the 9-frame ring buffer,
/// executed history, and frame-hash stall detector.
pub struct SkyCuaSession {
    pub episode_id: String,
    pub task: String,
    pub domain: SkyCuaDomain,
    pub mode: InferenceMode,
    pub stall_threshold: u32,
    pub verify_before_finish: bool,
    pub max_slow_steps_per_ep: u32,
    pub max_new_tokens: Option<u32>,
    history: Vec<HistoryItem>,
    history_frames: VecDeque<ObservationFrame>,
    last_frame_hash: Option<String>,
    last_observation: Option<ObservationFrame>,
    last_geometry: Option<WindowGeometry>,
    same_frame_count: u32,
    stall_count: u32,
    escalations_used: u32,
    sticky_remaining: u32,
    repeat_action_count: u32,
    last_action_fingerprint: Option<String>,
    pending: Option<(ObservationFrame, ActResult, WindowGeometry)>,
    turns: Vec<TurnTelemetry>,
}

impl SkyCuaSession {
    pub fn new(config: &SkyCuaConfig) -> Self {
        Self {
            episode_id: uuid::Uuid::new_v4().simple().to_string(),
            task: config.task.clone(),
            domain: config.domain,
            mode: config.mode,
            stall_threshold: config.stall_threshold,
            verify_before_finish: config.verify_before_finish,
            max_slow_steps_per_ep: if config.mode.is_native_only() {
                0
            } else {
                config.max_slow_steps_per_ep
            },
            max_new_tokens: config.max_new_tokens,
            history: Vec::new(),
            history_frames: VecDeque::with_capacity(SKYCUA_HISTORY_FRAME_RING_LEN),
            last_frame_hash: None,
            last_observation: None,
            last_geometry: None,
            same_frame_count: 0,
            stall_count: 0,
            escalations_used: 0,
            sticky_remaining: 0,
            repeat_action_count: 0,
            last_action_fingerprint: None,
            pending: None,
            turns: Vec::new(),
        }
    }

    pub fn history(&self) -> &[HistoryItem] {
        &self.history
    }

    pub fn history_frames(&self) -> &VecDeque<ObservationFrame> {
        &self.history_frames
    }

    pub fn last_frame_hash(&self) -> Option<&str> {
        if self.last_observation.is_some() && self.last_geometry.is_some() {
            self.last_frame_hash.as_deref()
        } else {
            None
        }
    }

    pub fn same_frame_count(&self) -> u32 {
        self.same_frame_count
    }

    /// Ingest a `captureFrame` response, updating the frame-hash stall detector
    /// and returning `(ObservationFrame, WindowGeometry, frame_bytes, unchanged, stall_detected)`.
    pub fn observe_capture_frame(
        &mut self,
        frame_response: &Value,
    ) -> Result<(ObservationFrame, WindowGeometry, usize, bool, bool), ComputerError> {
        let reported_unchanged = frame_response
            .get("unchanged")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let reported_hash = frame_response
            .get("frameHash")
            .and_then(Value::as_str)
            .filter(|h| !h.is_empty())
            .map(str::to_owned);

        if reported_unchanged {
            let obs = self.last_observation.clone().ok_or_else(|| {
                ComputerError::accessibility(
                    "captureFrame returned unchanged=true without a cached prior frame",
                )
            })?;
            let geom = self.last_geometry.ok_or_else(|| {
                ComputerError::accessibility(
                    "captureFrame returned unchanged=true without cached window geometry",
                )
            })?;
            self.same_frame_count = self.same_frame_count.saturating_add(1);
            let stall = self.same_frame_count >= self.stall_threshold;
            if stall {
                self.stall_count = self.stall_count.saturating_add(1);
            }
            return Ok((obs, geom, 0, true, stall));
        }

        let shot = frame_response.get("screenshot").filter(|v| v.is_object());
        let data_b64 = frame_response
            .get("data")
            .and_then(Value::as_str)
            .or_else(|| shot.and_then(|s| s.get("data")).and_then(Value::as_str))
            .filter(|d| !d.is_empty())
            .ok_or_else(|| {
                ComputerError::new(
                    "screenshot_failed",
                    "captureFrame returned no inline image data",
                )
            })?;

        let raw_bytes = base64::engine::general_purpose::STANDARD
            .decode(data_b64.as_bytes())
            .map_err(|e| {
                ComputerError::new(
                    "screenshot_failed",
                    format!("captureFrame returned invalid base64 image data: {e}"),
                )
            })?;

        let format_str = frame_response
            .get("format")
            .and_then(Value::as_str)
            .or_else(|| shot.and_then(|s| s.get("format")).and_then(Value::as_str))
            .unwrap_or("jpeg");
        let encoding = ImageEncoding::parse(format_str)?;
        let geom = WindowGeometry::from_frame_response(frame_response)?;

        let hash = reported_hash.unwrap_or_else(|| fnv1a_64_hex(&raw_bytes));
        let same_as_previous = self.last_frame_hash.as_deref() == Some(hash.as_str());
        if same_as_previous {
            self.same_frame_count = self.same_frame_count.saturating_add(1);
        } else {
            self.same_frame_count = 0;
        }
        let stall = self.same_frame_count >= self.stall_threshold;
        if stall {
            self.stall_count = self.stall_count.saturating_add(1);
        }

        let obs = ObservationFrame::from_base64(
            geom.frame_width,
            geom.frame_height,
            encoding,
            data_b64.to_string(),
            Some(sha256_hex(&raw_bytes)),
        )?;
        let frame_bytes = raw_bytes.len();
        self.last_frame_hash = Some(hash);
        self.last_observation = Some(obs.clone());
        self.last_geometry = Some(geom);

        Ok((obs, geom, frame_bytes, same_as_previous, stall))
    }

    /// Construct the wire-exact `ActRequest` for the current observation.
    pub fn build_request(
        &self,
        observation: ObservationFrame,
        screen_unchanged: bool,
        stall_detected: bool,
    ) -> ActRequest {
        ActRequest {
            version: SKYCUA_PROTOCOL_VERSION,
            task: self.task.clone(),
            domain: self.domain,
            mode: self.mode,
            request_id: uuid::Uuid::new_v4().simple().to_string(),
            episode_id: self.episode_id.clone(),
            step: self.history.len(),
            observation,
            history: self.history.clone(),
            history_frames: self.history_frames.iter().cloned().collect(),
            context: json!({
                "slow_plan_handoff": true,
                "preserve_thinking": false,
                "screen_unchanged": screen_unchanged,
            }),
            routing: RoutingState {
                escalations_used: self.escalations_used,
                sticky_remaining: self.sticky_remaining,
                stall_detected,
                stall_count: self.stall_count,
                repeat_action_count: self.repeat_action_count,
                same_frame_count: self.same_frame_count,
                verify_before_finish: self.verify_before_finish,
                max_slow_steps_per_ep: self.max_slow_steps_per_ep,
            },
            capabilities: None,
            profile: default_profile(),
            max_new_tokens: self.max_new_tokens,
            return_token_ids: false,
        }
    }

    /// Stage a non-terminal prediction; it enters `history` & the 9-frame ring
    /// buffer ONLY once [`Self::record_execution`] is called (`examples/predict.py`).
    pub fn stage_prediction(
        &mut self,
        observation: ObservationFrame,
        result: ActResult,
        geom: WindowGeometry,
    ) {
        if result.route.accepted == RouteName::Native {
            self.escalations_used = self.escalations_used.saturating_add(1);
        }
        if !result.plan.actions.is_empty() && result.plan.terminal.is_none() {
            self.pending = Some((observation, result, geom));
        } else {
            self.pending = None;
        }
    }

    /// Commit the staged turn into the executed `history` and 9-frame ring buffer.
    pub fn record_execution(&mut self, feedback: impl Into<String>) {
        let Some((frame, result, geom)) = self.pending.take() else {
            return;
        };
        let normalized_plan = normalize_plan_for_history(&result.plan, &geom);
        let fp = normalized_plan
            .actions
            .iter()
            .map(AtomicAction::fingerprint)
            .collect::<Vec<_>>()
            .join(";");
        if self.last_action_fingerprint.as_deref() == Some(fp.as_str()) {
            self.repeat_action_count = self.repeat_action_count.saturating_add(1);
        } else {
            self.repeat_action_count = 0;
            self.last_action_fingerprint = Some(fp);
        }

        if self.history_frames.len() >= SKYCUA_HISTORY_FRAME_RING_LEN {
            self.history_frames.pop_front();
        }
        self.history_frames.push_back(frame);

        let native_response = if result.route.accepted == RouteName::Native {
            normalized_plan.raw_text.clone()
        } else {
            None
        };
        self.history.push(HistoryItem {
            step: self.history.len(),
            accepted_route: result.route.accepted,
            plan: normalized_plan,
            feedback: feedback.into(),
            native_response,
            frame_ref: None,
        });
    }
}

/// Minimal host boundary used by `run_skycua_loop`, implemented by
/// [`ComputerService`] in production and injectable in tests.
pub trait SkyCuaHost {
    fn capture_frame(&self, params: Value, request_id: &str) -> Result<Value, ComputerError>;
    fn execute_batch(&self, params: Value, request_id: &str) -> Result<Value, ComputerError>;
}

impl SkyCuaHost for ComputerService {
    fn capture_frame(&self, params: Value, request_id: &str) -> Result<Value, ComputerError> {
        ComputerService::capture_frame(self, params, request_id)
    }

    fn execute_batch(&self, params: Value, request_id: &str) -> Result<Value, ComputerError> {
        ComputerService::execute_batch(self, params, request_id)
    }
}

fn is_hard_safety_error(err: &ComputerError) -> bool {
    matches!(
        err.code.as_str(),
        "own_app_protected"
            | "confirmation_pending"
            | "app_blocked"
            | "permission_denied"
            | "user_actively_typing"
            | "secure_field_blocked"
            | "window_busy"
    )
}

/// Execute a full real-time dual-path SkyCUA episode against `host`.
pub fn run_skycua_loop(
    host: &dyn SkyCuaHost,
    config: SkyCuaConfig,
    request_id_prefix: &str,
) -> Result<SkyCuaRunResult, ComputerError> {
    let client = SkyCuaHttpClient::new(
        config.endpoint.clone(),
        Duration::from_millis(config.timeout_ms),
        config.max_retries,
    )?;
    if !config.skip_readyz {
        client.check_readyz()?;
    }

    let mut session = SkyCuaSession::new(&config);
    let episode_start = Instant::now();
    let mut stop_reason = SkyCuaStopReason::MaxStepsReached;
    let mut terminal_message = String::new();
    let mut total_actions: usize = 0;
    let mut fast_turns: usize = 0;
    let mut native_turns: usize = 0;
    let mut stall_escalations: usize = 0;
    let mut unchanged_frames: usize = 0;
    let mut total_retries: usize = 0;

    for step in 0..config.max_steps {
        let turn_start = Instant::now();
        let cap_req_id = format!("{request_id_prefix}-s{step}-cap");

        // 1. Visual-only captureFrame (GPU-scaled JPEG/PNG, zero AX tree walk).
        let mut capture_params = json!({
            "app": config.app,
            "format": config.frame_format,
            "quality": config.frame_quality,
            "maxEdge": config.frame_max_edge,
            "inline": true,
        });
        if let Some(wid) = config.window_id {
            capture_params["windowId"] = json!(wid);
        }
        if let Some(widx) = config.window_index {
            capture_params["windowIndex"] = json!(widx);
        }
        if config.restore_window && step == 0 {
            capture_params["restoreWindow"] = json!(true);
        }
        if let Some(prev_hash) = session.last_frame_hash() {
            capture_params["ifNoneMatch"] = json!(prev_hash);
        }

        let cap_t0 = Instant::now();
        let frame_resp = host.capture_frame(capture_params, &cap_req_id)?;
        let capture_ms = cap_t0.elapsed().as_secs_f64() * 1000.0;

        let (obs, geom, frame_bytes, unchanged, stall) = session.observe_capture_frame(&frame_resp)?;
        if unchanged {
            unchanged_frames += 1;
        }
        if stall {
            stall_escalations += 1;
        }

        // 2. Call SkyCUA policy server (`POST /v1/cua/act`).
        let act_req = session.build_request(obs.clone(), unchanged, stall);
        let req_id = act_req.request_id.clone();

        let pol_t0 = Instant::now();
        let (act_res, retries) = client.act_with_retries(&act_req)?;
        let policy_ms = pol_t0.elapsed().as_secs_f64() * 1000.0;
        total_retries += retries;

        match act_res.route.accepted {
            RouteName::Fast => fast_turns += 1,
            RouteName::Native => native_turns += 1,
        }

        let translated = translate_plan_to_batch_actions(&act_res.plan, &geom)?;
        let route_accepted = act_res.route.accepted;
        let route_reason = act_res.route.reason.clone();
        let actions_count = translated.batch_actions.len();

        session.stage_prediction(obs, act_res, geom);

        // 3. Execute multi-action batch in ONE IPC round-trip (if any actions).
        let mut exec_ms = 0.0;
        let mut feedback = translated.skipped_notes.join("; ");

        if !translated.batch_actions.is_empty() {
            let mut batch_params = json!({
                "app": config.app,
                "fastPath": config.fast_path,
                "skipSnapshot": true,
                "captureFrameAfter": false,
                "actions": translated.batch_actions,
            });
            if let Some(wid) = config
                .window_id
                .or_else(|| frame_resp.get("window").and_then(|w| w.get("id")).and_then(Value::as_u64))
            {
                batch_params["windowId"] = json!(wid);
            } else if let Some(widx) = config.window_index {
                batch_params["windowIndex"] = json!(widx);
            }
            let exec_req_id = format!("{request_id_prefix}-s{step}-exec");
            let exec_t0 = Instant::now();
            match host.execute_batch(batch_params, &exec_req_id) {
                Ok(batch_res) => {
                    exec_ms = exec_t0.elapsed().as_secs_f64() * 1000.0;
                    let completed = batch_res
                        .get("completedCount")
                        .or_else(|| batch_res.get("executedCount"))
                        .and_then(Value::as_u64)
                        .unwrap_or(actions_count as u64) as usize;
                    total_actions += completed;
                }
                Err(err) => {
                    if is_hard_safety_error(&err) {
                        return Err(err);
                    }
                    exec_ms = exec_t0.elapsed().as_secs_f64() * 1000.0;
                    feedback = format!("execution_error: {}", err);
                }
            }
            if translated.terminal.is_none() {
                session.record_execution(feedback);
            }
        }

        let total_ms = turn_start.elapsed().as_secs_f64() * 1000.0;
        let turn_cpm = if total_ms > 0.0 && actions_count > 0 {
            (actions_count as f64) * 60_000.0 / total_ms
        } else {
            0.0
        };

        session.turns.push(TurnTelemetry {
            step,
            request_id: req_id,
            capture_ms: round2(capture_ms),
            policy_ms: round2(policy_ms),
            exec_ms: round2(exec_ms),
            total_ms: round2(total_ms),
            route: route_accepted,
            route_reason,
            stall,
            unchanged_frame: unchanged,
            actions_count,
            frame_bytes,
            retries,
            cpm: round2(turn_cpm),
        });

        // 4. Stop cleanly on terminal plans.
        if let Some(term) = translated.terminal {
            stop_reason = match term {
                TerminalKind::Finished => SkyCuaStopReason::Finished,
                TerminalKind::Infeasible => SkyCuaStopReason::Infeasible,
                TerminalKind::NeedsUser => SkyCuaStopReason::NeedsUser,
                TerminalKind::GroundingRefusal => SkyCuaStopReason::GroundingRefusal,
            };
            terminal_message = translated.terminal_message;
            break;
        }
    }

    let elapsed_ms = episode_start.elapsed().as_secs_f64() * 1000.0;
    let steps = session.turns.len();
    let denom = (steps.max(1)) as f64;
    let avg_capture_ms = session.turns.iter().map(|t| t.capture_ms).sum::<f64>() / denom;
    let avg_policy_ms = session.turns.iter().map(|t| t.policy_ms).sum::<f64>() / denom;
    let avg_exec_ms = session.turns.iter().map(|t| t.exec_ms).sum::<f64>() / denom;
    let overall_cpm = if elapsed_ms > 0.0 && total_actions > 0 {
        (total_actions as f64) * 60_000.0 / elapsed_ms
    } else {
        0.0
    };

    Ok(SkyCuaRunResult {
        episode_id: session.episode_id,
        stop_reason,
        terminal_message,
        steps,
        total_actions,
        fast_turns,
        native_turns,
        stall_escalations,
        unchanged_frames,
        total_retries,
        elapsed_ms: round2(elapsed_ms),
        avg_capture_ms: round2(avg_capture_ms),
        avg_policy_ms: round2(avg_policy_ms),
        avg_exec_ms: round2(avg_exec_ms),
        overall_cpm: round2(overall_cpm),
        turns: session.turns,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    };

    /// Minimal valid JPEG bytes (SOI + EOI) for wire validation tests.
    fn fake_jpeg_b64(tag: u8) -> String {
        let bytes = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, tag, tag.wrapping_add(1), 0xff, 0xd9];
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    struct MockHttpServer {
        endpoint: String,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl Drop for MockHttpServer {
        fn drop(&mut self) {
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    /// Spawn a synchronous HTTP/1.1 mock server handling exactly `max_requests`
    /// connections so tests are fast, deterministic, and leave zero threads behind.
    fn spawn_mock_skycua_server<F>(max_requests: usize, handler: F) -> MockHttpServer
    where
        F: Fn(usize, &str, &str, &[u8]) -> MockReply + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            for idx in 0..max_requests {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
                    continue;
                }
                let mut parts = request_line.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_string();
                let path = parts.next().unwrap_or("/").to_string();

                let mut content_length: usize = 0;
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" || header == "\n" {
                        break;
                    }
                    if let Some((k, v)) = header.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_length = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0u8; content_length];
                if content_length > 0 {
                    let _ = reader.read_exact(&mut body);
                }

                match handler(idx, &method, &path, &body) {
                    MockReply::Json { status, payload } => {
                        let json_bytes = serde_json::to_vec(&payload).unwrap();
                        let reason = match status {
                            200 => "OK",
                            404 => "Not Found",
                            503 => "Service Unavailable",
                            _ => "Error",
                        };
                        let resp = format!(
                            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            json_bytes.len()
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.write_all(&json_bytes);
                        let _ = stream.flush();
                    }
                    MockReply::DropConnection => {
                        drop(stream);
                    }
                    MockReply::SleepThenJson { delay, status, payload } => {
                        std::thread::sleep(delay);
                        let json_bytes = serde_json::to_vec(&payload).unwrap();
                        let resp = format!(
                            "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            json_bytes.len()
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.write_all(&json_bytes);
                        let _ = stream.flush();
                    }
                }
            }
        });
        MockHttpServer {
            endpoint: format!("http://{addr}"),
            handle: Some(handle),
        }
    }

    enum MockReply {
        Json { status: u16, payload: Value },
        DropConnection,
        SleepThenJson { delay: Duration, status: u16, payload: Value },
    }

    struct ScriptedHost {
        frames: Vec<Value>,
        capture_idx: AtomicUsize,
        captured_params: Mutex<Vec<Value>>,
        executed_batches: Mutex<Vec<Value>>,
    }

    impl ScriptedHost {
        fn new(frames: Vec<Value>) -> Self {
            Self {
                frames,
                capture_idx: AtomicUsize::new(0),
                captured_params: Mutex::new(Vec::new()),
                executed_batches: Mutex::new(Vec::new()),
            }
        }
    }

    impl SkyCuaHost for ScriptedHost {
        fn capture_frame(&self, params: Value, _request_id: &str) -> Result<Value, ComputerError> {
            self.captured_params.lock().unwrap().push(params.clone());
            let idx = self.capture_idx.fetch_add(1, Ordering::SeqCst);
            let frame = self
                .frames
                .get(idx)
                .unwrap_or_else(|| self.frames.last().unwrap())
                .clone();
            // Simulate helper `ifNoneMatch` unchanged short-circuit when hashes match.
            if let Some(etag) = params.get("ifNoneMatch").and_then(Value::as_str) {
                if frame.get("frameHash").and_then(Value::as_str) == Some(etag) {
                    return Ok(json!({
                        "unchanged": true,
                        "frameHash": etag,
                        "format": frame["format"],
                        "data": null,
                        "width": frame["width"],
                        "height": frame["height"],
                        "scale": frame["scale"],
                        "bytes": 0,
                        "captureMs": 3.5,
                        "encodeMs": 0.0,
                        "engine": "screenCaptureKit",
                        "window": frame["window"],
                        "app": frame["app"],
                    }));
                }
            }
            Ok(frame)
        }

        fn execute_batch(&self, params: Value, _request_id: &str) -> Result<Value, ComputerError> {
            let count = params["actions"].as_array().map(|a| a.len()).unwrap_or(0);
            self.executed_batches.lock().unwrap().push(params);
            Ok(json!({
                "ok": true,
                "completedCount": count,
                "totalCount": count,
                "fastPath": true,
                "totalMs": 18.0,
                "targetWindowId": 42,
                "results": [],
                "frame": null,
            }))
        }
    }

    fn sample_frame(hash: &str, tag: u8) -> Value {
        let data = fake_jpeg_b64(tag);
        json!({
            "unchanged": false,
            "frameHash": hash,
            "format": "jpeg",
            "data": data,
            "width": 1280,
            "height": 800,
            "scale": 0.8888889,
            "bytes": 10,
            "captureMs": 12.0,
            "encodeMs": 1.5,
            "engine": "screenCaptureKit",
            "window": { "id": 42, "title": "Demo", "x": 0, "y": 25, "width": 1440, "height": 900 },
            "app": { "name": "Google Chrome", "bundleId": "com.google.Chrome", "pid": 999 }
        })
    }

    #[test]
    fn coordinate_conversion_handles_normalized_0_1_0_1000_0_999_and_scaled_pixels() {
        let geom = WindowGeometry {
            width: 1440.0,
            height: 900.0,
            frame_width: 1280,
            frame_height: 800,
            scale: 1280.0 / 1440.0,
        };
        assert_eq!(
            geom.to_window_point([0.5, 0.25], "normalized_0_1").unwrap(),
            (720.0, 225.0)
        );
        assert_eq!(
            geom.to_window_point([500.0, 250.0], "normalized_0_1000").unwrap(),
            (720.0, 225.0)
        );
        assert_eq!(
            geom.to_window_point([999.0, 0.0], "normalized_0_999").unwrap(),
            (1440.0, 0.0)
        );
        // Pixel coords divided by ScreenshotScalePolicy scale map back to logical window points.
        assert_eq!(
            geom.to_window_point([640.0, 400.0], "pixels").unwrap(),
            (720.0, 450.0)
        );
        // Out-of-range coordinates clamp safely within window bounds; NaN is rejected.
        assert_eq!(
            geom.to_window_point([-0.2, 1.5], "normalized_0_1").unwrap(),
            (0.0, 900.0)
        );
        assert!(geom.to_window_point([f64::NAN, 0.5], "normalized_0_1").is_err());
    }

    #[test]
    fn action_translation_maps_full_skycua_vocabulary_into_single_execute_batch() {
        let geom = WindowGeometry {
            width: 1000.0,
            height: 500.0,
            frame_width: 1000,
            frame_height: 500,
            scale: 1.0,
        };
        let plan: ActionPlan = serde_json::from_value(json!({
            "coordinate_protocol": "normalized_0_1",
            "actions": [
                { "kind": "click", "point": [0.1, 0.2] },
                { "kind": "double_click", "point": [0.2, 0.2] },
                { "kind": "right_click", "point": [0.3, 0.2] },
                { "kind": "middle_click", "point": [0.4, 0.2] },
                { "kind": "hover", "point": [0.5, 0.2] },
                { "kind": "drag", "point": [0.1, 0.1], "end_point": [0.9, 0.8] },
                { "kind": "type", "point": [0.5, 0.5], "text": "line1\nline2", "clear": true, "enter": true },
                { "kind": "key", "key": "ArrowDown", "repeat": 2 },
                { "kind": "hotkey", "keys": ["Control", "Shift", "t"] },
                { "kind": "scroll", "direction": "down", "amount": 4 },
                { "kind": "wait", "duration_ms": 250 }
            ]
        }))
        .unwrap();

        let translated = translate_plan_to_batch_actions(&plan, &geom).unwrap();
        assert_eq!(translated.terminal, None);
        let types: Vec<&str> = translated
            .batch_actions
            .iter()
            .map(|a| a["type"].as_str().unwrap())
            .collect();
        assert_eq!(
            types,
            vec![
                "click",
                "doubleClick",
                "rightClick",
                "middleClick",
                "move",
                "drag",
                // type with point + clear + "line1\nline2" + enter:
                "click",
                "hotkey",
                "pressKey",
                "typeText",
                "pressKey",
                "typeText",
                "pressKey",
                // key, hotkey, scroll, wait:
                "pressKey",
                "hotkey",
                "scroll",
                "wait",
            ]
        );
        assert_eq!(translated.batch_actions[0]["x"], 100.0);
        assert_eq!(translated.batch_actions[0]["y"], 100.0);
        assert_eq!(translated.batch_actions[5]["toX"], 900.0);
        assert_eq!(translated.batch_actions[5]["toY"], 400.0);
        assert_eq!(translated.batch_actions[13]["key"], "Down");
        assert_eq!(translated.batch_actions[13]["repeat"], 2);
        assert_eq!(translated.batch_actions[14]["key"], "Ctrl+Shift+t");
        assert_eq!(translated.batch_actions[15]["x"], 500.0);
        assert_eq!(translated.batch_actions[15]["y"], 250.0);
        assert_eq!(translated.batch_actions[16]["ms"], 250);
    }

    #[test]
    fn fast_path_multi_action_loop_and_stall_triggered_slow_path_escalation() {
        let seen_requests = Arc::new(Mutex::new(Vec::<Value>::new()));
        let seen_clone = seen_requests.clone();

        // 1 readyz + 4 act turns:
        // Turn 0 (hash A): fast multi-action plan (click + type + key)
        // Turn 1 (hash A unchanged, same_frame_count=1, stall=false): fast click
        // Turn 2 (hash A unchanged, same_frame_count=2 >= threshold 2 -> stall=true!): slow native escalation!
        // Turn 3 (hash B changed, same_frame_count=0, stall=false): terminal finished!
        let server = spawn_mock_skycua_server(5, move |_idx, method, path, body| {
            if method == "GET" && path == "/readyz" {
                return MockReply::Json {
                    status: 200,
                    payload: json!({
                        "ready": true,
                        "status": "ok",
                        "backend": "vllm_split",
                        "supported_modes": ["skycua_dual", "skycua_fast"],
                        "protocol_version": 1
                    }),
                };
            }
            assert_eq!(path, "/v1/cua/act");
            let req: Value = serde_json::from_slice(body).unwrap();
            seen_clone.lock().unwrap().push(req.clone());
            let step = req["step"].as_u64().unwrap();
            let req_id = req["request_id"].as_str().unwrap().to_string();
            let stalled = req["routing"]["stall_detected"].as_bool().unwrap();

            let payload = match step {
                0 => json!({
                    "version": 1,
                    "request_id": req_id,
                    "status": "ok",
                    "route": { "attempted": ["fast"], "accepted": "fast", "reason": "fast_default", "fallback": false },
                    "plan": {
                        "coordinate_protocol": "normalized_0_1",
                        "actions": [
                            { "kind": "click", "point": [0.5, 0.2] },
                            { "kind": "type", "text": "skycua", "enter": true }
                        ]
                    }
                }),
                1 => json!({
                    "version": 1,
                    "request_id": req_id,
                    "status": "ok",
                    "route": { "attempted": ["fast"], "accepted": "fast", "reason": "fast_default", "fallback": false },
                    "plan": {
                        "coordinate_protocol": "normalized_0_1",
                        "actions": [{ "kind": "click", "point": [0.5, 0.2] }]
                    }
                }),
                2 => {
                    assert!(stalled, "turn 2 must escalate with routing.stall_detected=true");
                    assert_eq!(req["context"]["screen_unchanged"], true);
                    json!({
                        "version": 1,
                        "request_id": req_id,
                        "status": "ok",
                        "route": { "attempted": ["fast", "native"], "accepted": "native", "reason": "stall_escalation", "fallback": false },
                        "plan": {
                            "coordinate_protocol": "normalized_0_1",
                            "raw_text": "<think>Screen stalled; press Escape then click.</think>",
                            "actions": [
                                { "kind": "key", "key": "Escape" },
                                { "kind": "click", "point": [0.8, 0.8] }
                            ]
                        }
                    })
                }
                _ => {
                    assert!(!stalled, "turn 3 after frame change must reset stall_detected");
                    assert_eq!(req["routing"]["same_frame_count"], 0);
                    assert_eq!(req["routing"]["escalations_used"], 1);
                    json!({
                        "version": 1,
                        "request_id": req_id,
                        "status": "ok",
                        "route": { "attempted": ["fast"], "accepted": "fast", "reason": "fast_default", "fallback": false },
                        "plan": {
                            "coordinate_protocol": "normalized_0_1",
                            "terminal": "finished",
                            "terminal_message": "Task completed cleanly"
                        }
                    })
                }
            };
            MockReply::Json { status: 200, payload }
        });

        let host = ScriptedHost::new(vec![
            sample_frame("aaaa000000000001", 1),
            sample_frame("aaaa000000000001", 1),
            sample_frame("aaaa000000000001", 1),
            sample_frame("bbbb000000000002", 2),
        ]);

        let cfg = SkyCuaConfig::from_params(&json!({
            "app": "Google Chrome",
            "task": "Search skycua and finish",
            "endpoint": server.endpoint,
            "stallThreshold": 2,
            "maxSteps": 10,
            "fastPath": true
        }))
        .unwrap();

        let report = run_skycua_loop(&host, cfg, "test-ep").unwrap();
        assert_eq!(report.stop_reason, SkyCuaStopReason::Finished);
        assert_eq!(report.terminal_message, "Task completed cleanly");
        assert_eq!(report.steps, 4);
        assert_eq!(report.fast_turns, 3);
        assert_eq!(report.native_turns, 1);
        assert_eq!(report.stall_escalations, 1);
        assert_eq!(report.unchanged_frames, 2);
        // Turn 0: click + typeText + Return (3), Turn 1: click (1), Turn 2: Escape + click (2) = 6 actions in 3 batch IPCs!
        assert_eq!(report.total_actions, 6);
        assert!(report.overall_cpm > 0.0);

        let batches = host.executed_batches.lock().unwrap();
        assert_eq!(batches.len(), 3);
        assert_eq!(batches[0]["fastPath"], true);
        assert_eq!(batches[0]["skipSnapshot"], true);
        assert_eq!(batches[0]["actions"].as_array().unwrap().len(), 3);

        let reqs = seen_requests.lock().unwrap();
        assert_eq!(reqs.len(), 4);
        // Wire compliance checks: version=1, no `path` in observation, no `return_token_ids` when false.
        for r in reqs.iter() {
            assert_eq!(r["version"], 1);
            assert!(r["observation"].get("path").is_none());
            assert!(r.get("return_token_ids").is_none());
            assert!(r["routing"].get("max_slow_steps_per_ep").is_none());
        }
        // Native history item preserves `native_response` from `plan.raw_text`.
        assert_eq!(
            reqs[3]["history"][2]["native_response"],
            "<think>Screen stalled; press Escape then click.</think>"
        );
        assert_eq!(reqs[3]["history_frames"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn http_client_recovers_from_dropped_connection_503_and_404_act_fallback_and_handles_timeout() {
        // Test 1: Connection drop on attempt 0 -> HTTP 503 on attempt 1 -> 404 on /v1/cua/act -> 200 on /act!
        let server = spawn_mock_skycua_server(4, |idx, _method, path, body| match idx {
            0 => MockReply::DropConnection,
            1 => MockReply::Json {
                status: 503,
                payload: json!({ "error": "overloaded" }),
            },
            2 => {
                assert_eq!(path, "/v1/cua/act");
                MockReply::Json {
                    status: 404,
                    payload: json!({ "error": "not found" }),
                }
            }
            _ => {
                assert_eq!(path, "/act");
                let req: Value = serde_json::from_slice(body).unwrap();
                MockReply::Json {
                    status: 200,
                    payload: json!({
                        "version": 1,
                        "request_id": req["request_id"],
                        "status": "ok",
                        "route": { "attempted": ["fast"], "accepted": "fast", "reason": "fast_default", "fallback": false },
                        "plan": { "coordinate_protocol": "normalized_0_1", "terminal": "finished" }
                    }),
                }
            }
        });

        let client = SkyCuaHttpClient::new(&server.endpoint, Duration::from_secs(2), 3).unwrap();
        let obs = ObservationFrame::from_base64(100, 100, ImageEncoding::Jpeg, fake_jpeg_b64(9), None).unwrap();
        let cfg = SkyCuaConfig::from_params(&json!({ "app": "Finder", "task": "test" })).unwrap();
        let session = SkyCuaSession::new(&cfg);
        let req = session.build_request(obs.clone(), false, false);

        let (res, retries) = client.act_with_retries(&req).unwrap();
        assert_eq!(retries, 2);
        assert_eq!(res.plan.terminal, Some(TerminalKind::Finished));

        // Test 2: Server exceeds per-request HTTP timeout -> maps cleanly to `action_timeout`.
        let slow_server = spawn_mock_skycua_server(1, |_idx, _m, _p, _b| MockReply::SleepThenJson {
            delay: Duration::from_millis(350),
            status: 200,
            payload: json!({ "status": "ok" }),
        });
        let timeout_client =
            SkyCuaHttpClient::new(&slow_server.endpoint, Duration::from_millis(80), 0).unwrap();
        let err = timeout_client.act(&req).unwrap_err();
        assert_eq!(err.code, "action_timeout", "unexpected error: {err}");
    }

    #[test]
    fn a_time_out_is_known_by_its_kind_whatever_the_system_calls_it() {
        let failed = |kind, said: &str| ureq::Error::from(std::io::Error::new(kind, said)).into_transport().unwrap();
        let slow = failed(std::io::ErrorKind::TimedOut, "the connected party did not properly respond after a period of time");
        assert_eq!(map_transport_error("POST /v1/cua/act", &slow).code, "action_timeout");
        assert!(!is_retryable_transport(&slow), "the server may be at it still");
        let lost = failed(std::io::ErrorKind::ConnectionReset, "the connection was closed by the other side");
        assert_eq!(map_transport_error("POST /v1/cua/act", &lost).code, "skycua_connection_error");
        assert!(is_retryable_transport(&lost));
    }

    #[test]
    fn nine_frame_ring_buffer_caps_history_frames_while_retaining_full_history() {
        let cfg = SkyCuaConfig::from_params(&json!({ "app": "Chrome", "task": "loop" })).unwrap();
        let mut session = SkyCuaSession::new(&cfg);
        let geom = WindowGeometry {
            width: 1000.0,
            height: 800.0,
            frame_width: 1000,
            frame_height: 800,
            scale: 1.0,
        };

        for step in 0..12u8 {
            let obs = ObservationFrame::from_base64(
                1000,
                800,
                ImageEncoding::Jpeg,
                fake_jpeg_b64(step),
                Some(format!("sha-{step}")),
            )
            .unwrap();
            let result: ActResult = serde_json::from_value(json!({
                "version": 1,
                "request_id": format!("r{step}"),
                "status": "ok",
                "route": { "attempted": ["fast"], "accepted": "fast", "reason": "fast_default", "fallback": false },
                "plan": {
                    "coordinate_protocol": "normalized_0_1",
                    "actions": [{ "kind": "click", "point": [0.1, 0.2] }]
                }
            }))
            .unwrap();
            session.stage_prediction(obs, result, geom);
            session.record_execution("");
        }

        assert_eq!(session.history().len(), 12);
        assert_eq!(session.history_frames().len(), SKYCUA_HISTORY_FRAME_RING_LEN);
        // Oldest 3 frames (0, 1, 2) were evicted; frame 0 of ring buffer is step 3.
        assert_eq!(
            session.history_frames().front().unwrap().pixel_sha256.as_deref(),
            Some("sha-3")
        );
        assert_eq!(
            session.history_frames().back().unwrap().pixel_sha256.as_deref(),
            Some("sha-11")
        );
    }

    #[test]
    fn computer_service_run_skycua_executes_end_to_end_through_native_and_fallback_providers() {
        use crate::computer::{hid_gate, indicator, window_lease, ActionMethod, ComputerProvider};

        struct IdleProbe;
        impl hid_gate::HidIdleProbe for IdleProbe {
            fn idle_duration(&self) -> Option<Duration> {
                Some(Duration::from_millis(2000))
            }
        }

        // Provider with native `try_capture_frame` + `try_execute_batch`.
        struct FastPathProvider {
            capture_calls: Arc<AtomicUsize>,
            batch_calls: Arc<AtomicUsize>,
        }
        impl ComputerProvider for FastPathProvider {
            fn capabilities(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({
                    "protocolVersion": 1,
                    "supports": {
                        "observation": { "captureFrame": true },
                        "actions": { "click": true, "executeBatch": true, "fastPath": true }
                    }
                }))
            }
            fn list_apps(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "apps": [] }))
            }
            fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({ "windows": [{ "index": 0, "id": 42, "width": 1440, "height": 900 }] }))
            }
            fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
                panic!("native fast-path must never fall back to full AX snapshot")
            }
            fn action(&mut self, _method: ActionMethod, _params: Value) -> Result<Value, ComputerError> {
                panic!("native fast-path must use executeBatch in one IPC")
            }
            fn try_capture_frame(&mut self, _params: Value) -> Result<Option<Value>, ComputerError> {
                let n = self.capture_calls.fetch_add(1, Ordering::SeqCst);
                Ok(Some(sample_frame(&format!("face00000000000{n}"), n as u8)))
            }
            fn try_execute_batch(&mut self, params: Value) -> Result<Option<Value>, ComputerError> {
                self.batch_calls.fetch_add(1, Ordering::SeqCst);
                let count = params["actions"].as_array().map(|a| a.len()).unwrap_or(0);
                Ok(Some(json!({
                    "ok": true,
                    "completedCount": count,
                    "totalCount": count,
                    "fastPath": params["fastPath"],
                    "totalMs": 14.0,
                    "targetWindowId": 42,
                    "results": [],
                    "frame": null
                })))
            }
            fn shutdown(&mut self) {}
        }

        let server = spawn_mock_skycua_server(3, |_idx, method, _path, body| {
            if method == "GET" {
                return MockReply::Json {
                    status: 200,
                    payload: json!({ "ready": true, "status": "ok", "protocol_version": 1 }),
                };
            }
            let req: Value = serde_json::from_slice(body).unwrap();
            let step = req["step"].as_u64().unwrap();
            let req_id = req["request_id"].as_str().unwrap().to_string();
            let payload = if step == 0 {
                json!({
                    "version": 1,
                    "request_id": req_id,
                    "status": "ok",
                    "route": { "attempted": ["fast"], "accepted": "fast", "reason": "fast_default", "fallback": false },
                    "plan": {
                        "coordinate_protocol": "normalized_0_1",
                        "actions": [
                            { "kind": "click", "point": [0.5, 0.5] },
                            { "kind": "type", "text": "hello" }
                        ]
                    }
                })
            } else {
                json!({
                    "version": 1,
                    "request_id": req_id,
                    "status": "ok",
                    "route": { "attempted": ["fast"], "accepted": "fast", "reason": "fast_default", "fallback": false },
                    "plan": { "coordinate_protocol": "normalized_0_1", "terminal": "finished" }
                })
            };
            MockReply::Json { status: 200, payload }
        });

        let dir = tempfile::tempdir().unwrap();
        let capture_calls = Arc::new(AtomicUsize::new(0));
        let batch_calls = Arc::new(AtomicUsize::new(0));
        let service = ComputerService::with_test_harness(
            Box::new(FastPathProvider {
                capture_calls: capture_calls.clone(),
                batch_calls: batch_calls.clone(),
            }),
            window_lease::LeaseConfig {
                lock_dir: dir.path().join("locks"),
                ..Default::default()
            },
            Arc::new(hid_gate::HidTypingGate::new(
                Arc::new(IdleProbe),
                hid_gate::HidGateConfig::default(),
            )),
            Arc::new(indicator::TargetWindowIndicator::new(
                false,
                Arc::new(indicator::NoopIndicatorBackend),
            )),
        );

        let result = service
            .call(
                "runSkycua",
                json!({
                    "app": "Google Chrome",
                    "windowId": 42,
                    "task": "Click center and type hello",
                    "endpoint": server.endpoint,
                    "fastPath": true
                }),
                "svc-skycua-1",
            )
            .unwrap();
        assert_eq!(result["stopReason"], "finished");
        assert_eq!(result["steps"], 2);
        assert_eq!(result["totalActions"], 2);
        assert_eq!(capture_calls.load(Ordering::SeqCst), 2);
        assert_eq!(batch_calls.load(Ordering::SeqCst), 1);
    }
}
