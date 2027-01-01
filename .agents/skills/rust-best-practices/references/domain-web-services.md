# Domain: Web Services

When the task is "build a web service / API / backend." The defaults that work in production.

## Stack picks

| Need | Default |
|---|---|
| HTTP server framework | `axum` (Tokio-native, Tower middleware, ergonomic) |
| Alternative server | `actix-web` (more features, slightly heavier) |
| HTTP client | `reqwest` (high-level, connection pool, async) |
| Low-level HTTP | `hyper` (axum and reqwest are built on this) |
| Middleware composition | `tower` and `tower-http` |
| SQL database | `sqlx` (async, compile-time-checked queries) |
| ORM | `sea-orm` if you want one; otherwise stick to `sqlx` |
| Async runtime | `tokio` (always) |
| Logging / tracing | `tracing` + `tracing-subscriber` + `tracing-opentelemetry` |
| Metrics | `metrics` crate + `metrics-exporter-prometheus` |
| Config | `figment` (layered: defaults + file + env) |
| Validation | `validator` crate or hand-rolled with newtypes |
| JSON | `serde` + `serde_json` |
| Auth — JWT | `jsonwebtoken` |
| Auth — OAuth | `oauth2` crate |
| Password hashing | `argon2` |
| Sessions | `tower-sessions` |
| Rate limiting | `tower::limit` or `governor` |

## Axum service skeleton

```rust
use axum::{routing::get, Router, extract::State, http::StatusCode, Json};
use std::sync::Arc;
use tower_http::trace::TraceLayer;

#[derive(Clone)]
struct AppState { db: sqlx::PgPool }

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .json()
        .init();

    let db = sqlx::PgPool::connect(&std::env::var("DATABASE_URL")?).await?;
    sqlx::migrate!().run(&db).await?;

    let state = AppState { db };
    let app = Router::new()
        .route("/health", get(health))
        .route("/users/:id", get(get_user))
        .with_state(state)
        .layer(TraceLayer::new_for_http());

    let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await?;
    tracing::info!("listening on {}", listener.local_addr()?);

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async { tokio::signal::ctrl_c().await.expect("install ctrl_c"); };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("install SIGTERM").recv().await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = terminate => {} }
    tracing::info!("shutdown signal received; draining");
}

async fn health() -> &'static str { "ok" }

#[tracing::instrument(skip(state))]
async fn get_user(State(state): State<AppState>, axum::extract::Path(id): axum::extract::Path<i64>)
    -> Result<Json<User>, AppError>
{
    let user = sqlx::query_as!(User, "SELECT id, name FROM users WHERE id = $1", id)
        .fetch_optional(&state.db)
        .await?
        .ok_or(AppError::NotFound)?;
    Ok(Json(user))
}
```

The shape: `tracing::instrument` on every handler, structured fields not string interpolation, graceful shutdown, JSON logging, env-driven log level, sqlx with compile-time-checked queries.

## Error type for handlers

Bridge your domain errors into HTTP responses:

```rust
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("not found")]
    NotFound,
    #[error("unauthorized")]
    Unauthorized,
    #[error("validation failed: {0}")]
    Validation(String),
    #[error(transparent)]
    Database(#[from] sqlx::Error),
    #[error(transparent)]
    Other(#[from] anyhow::Error),
}

impl axum::response::IntoResponse for AppError {
    fn into_response(self) -> axum::response::Response {
        use axum::http::StatusCode;
        let (status, body) = match &self {
            AppError::NotFound => (StatusCode::NOT_FOUND, "not found".to_string()),
            AppError::Unauthorized => (StatusCode::UNAUTHORIZED, "unauthorized".to_string()),
            AppError::Validation(msg) => (StatusCode::BAD_REQUEST, msg.clone()),
            AppError::Database(_) | AppError::Other(_) => {
                tracing::error!(error = ?self, "internal error");
                (StatusCode::INTERNAL_SERVER_ERROR, "internal error".to_string())
            }
        };
        (status, body).into_response()
    }
}
```

Notes: never return database error details to the client — log them internally, return a generic 500. Validation and not-found are user errors and get specific status codes.

## sqlx specifics

- **Compile-time-checked queries** with `sqlx::query!` / `sqlx::query_as!` need a live database during build, or `cargo sqlx prepare` to capture schema metadata into `.sqlx/`.
- **Migrations** with `sqlx::migrate!()` — keep migration files in `migrations/`. Numbered, idempotent, never edited after merge.
- **Connection pool** via `PgPoolOptions::new().max_connections(N)`. Right-size N to (max DB connections / number of replicas) minus headroom.
- **Transactions** via `let mut tx = pool.begin().await?; ... tx.commit().await?;`. The drop-without-commit warning pattern from `04-async-and-concurrency.md` applies.

## Observability — the three pillars

### Tracing (logs and request flow)

```rust
tracing_subscriber::fmt()
    .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "info,my_app=debug,tower_http=debug".into()))
    .json()                   // structured JSON for production
    .with_target(false)
    .with_current_span(true)
    .init();
```

Use `tracing::info!(user_id = %id, "fetched user")` — structured fields, not string interpolation. JSON consumers can parse them.

### Metrics

```rust
use metrics::{counter, histogram};

counter!("requests_total", "method" => "GET", "path" => "/users").increment(1);
histogram!("request_duration_seconds", "path" => "/users").record(elapsed.as_secs_f64());
```

Expose via Prometheus endpoint:

```rust
let recorder = metrics_exporter_prometheus::PrometheusBuilder::new().install_recorder()?;
let app = Router::new().route("/metrics", get(move || async move { recorder.render() }));
```

### Distributed tracing

Connect `tracing` to OpenTelemetry to propagate span context across services:

```rust
let tracer = opentelemetry_otlp::new_pipeline().tracing()
    .with_exporter(opentelemetry_otlp::new_exporter().tonic())
    .install_batch(opentelemetry_sdk::runtime::Tokio)?;
let telemetry = tracing_opentelemetry::layer().with_tracer(tracer);
tracing_subscriber::registry().with(telemetry).with(fmt_layer).init();
```

Now spans flow to Jaeger / Tempo / your APM.

## Security baseline

- **HTTPS only.** TLS termination at the load balancer, or use `axum-server` with `axum-server::tls_rustls`.
- **CORS** via `tower-http::cors` — explicit allow list, not `Any`.
- **Rate limiting** at the entrypoint via `tower::ServiceBuilder` or `governor`.
- **Body size limits** via `tower_http::limit::RequestBodyLimitLayer`.
- **Timeouts** via `tower_http::timeout::TimeoutLayer`.
- **Headers** — `tower_http::set_header` for `X-Content-Type-Options: nosniff`, `Strict-Transport-Security`, etc.
- **Auth** at the boundary: middleware extracts and validates the JWT / session, attaches a typed `User` to request extensions. Handlers don't see raw tokens.
- **Validate every input.** `serde` plus `validator` derive, or newtypes with parse-on-construction.

## The graceful shutdown pattern

```rust
axum::serve(listener, app).with_graceful_shutdown(shutdown_signal()).await?;
```

This stops accepting new connections when a signal arrives, then drains in-flight requests with a deadline (typically 30 seconds). Combined with a Kubernetes `preStop` hook, you get zero-downtime rolling deploys.

For background tasks that need to drain, share a `tokio::sync::watch::Receiver<bool>` for the shutdown signal and have each task check it in its `select!`.

## Production-grade middleware stack

```rust
use tower::ServiceBuilder;
use tower_http::{trace::TraceLayer, timeout::TimeoutLayer, limit::RequestBodyLimitLayer, cors::CorsLayer};

let app = Router::new()
    .route("/api/...", ...)
    .layer(
        ServiceBuilder::new()
            .layer(TraceLayer::new_for_http())                          // request tracing
            .layer(TimeoutLayer::new(Duration::from_secs(30)))          // hard deadline
            .layer(RequestBodyLimitLayer::new(1024 * 1024))             // 1 MiB max
            .layer(CorsLayer::permissive())                             // tighten in prod
    );
```

## What goes in `tests/`

- **Spawn the server on a random port**, hit it with `reqwest`. Black-box the public API.
- **Use a real database** in CI — testcontainers or a CI-provided Postgres. Don't mock SQL.
- **One test per endpoint per status code path** — happy 200, 4xx for each user-error case, 5xx is internal-only.
- **Snapshot test responses** with `insta` if the JSON shape is stable contract.
