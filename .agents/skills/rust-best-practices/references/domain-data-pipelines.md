# Domain: Data Pipelines, ETL, and Streaming

When the task is "process this big stream of data efficiently."

## Stack picks

| Need | Default |
|---|---|
| CSV / TSV | `csv` crate |
| JSON streams | `serde_json::Deserializer::from_reader(...).into_iter::<T>()` for newline-delimited |
| Newline-delimited JSON | `serde_jsonlines` |
| Parquet | `parquet` and `arrow` |
| Apache Arrow | `arrow` |
| DataFrames | `polars` |
| Streaming compute | `polars` (lazy) or hand-rolled iterator chains |
| Async streams | `tokio_stream::StreamExt`, `futures::stream::*` |
| Compression | `flate2` (gzip), `zstd`, `lz4_flex` |
| Distributed | usually you delegate (Kafka, S3, etc.); use `rdkafka`, `aws-sdk-s3` |
| Database bulk load | `sqlx::QueryBuilder` for batch inserts; `COPY` for Postgres |

## The streaming-iterator discipline

Memory-bounded processing is the whole point. The pattern:

```rust
fn process(input: impl Read) -> Result<Stats> {
    let reader = std::io::BufReader::new(input);
    let mut stats = Stats::default();
    for line in reader.lines() {
        let line = line?;
        let record: Record = serde_json::from_str(&line)?;
        stats.update(&record);
    }
    Ok(stats)
}
```

`BufReader` for buffered reading. `lines()` iterates without loading the whole file. Use the smallest record type that fits the work — don't deserialize fields you'll never use.

For very high throughput, switch from `lines()` (allocates a `String` per line) to a hand-rolled byte-level reader that fills a reusable buffer.

## Pre-allocate everything

The single biggest perf win in pipelines. Allocate once, reuse forever:

```rust
let mut record_buf = String::with_capacity(8192);
let mut record: Record = Record::default();

while reader.read_line(&mut record_buf)? > 0 {
    serde_json::from_str_into(&record_buf, &mut record)?;   // hypothetical reusable parse
    process(&record);
    record_buf.clear();
}
```

For collections inside the pipeline: `Vec::with_capacity(n)`, `HashMap::with_capacity(n)`. Estimate `n` from the input.

## Parallelism with rayon

For CPU-bound work over a known-size collection:

```rust
use rayon::prelude::*;

let total: u64 = records.par_iter().map(|r| compute(r)).sum();
```

For unknown-size streams, manual chunking:

```rust
use std::sync::mpsc::sync_channel;
use std::thread;

let (tx, rx) = sync_channel::<Vec<Record>>(8);
let producer = thread::spawn(move || -> Result<()> {
    let mut chunk = Vec::with_capacity(1024);
    for line in reader.lines() {
        chunk.push(parse(line?)?);
        if chunk.len() == 1024 {
            tx.send(std::mem::take(&mut chunk)).unwrap();
            chunk = Vec::with_capacity(1024);
        }
    }
    if !chunk.is_empty() { tx.send(chunk).unwrap(); }
    Ok(())
});

let mut totals = Stats::default();
for chunk in rx {
    let chunk_stats: Stats = chunk.par_iter().map(stats_of).sum();
    totals += chunk_stats;
}
producer.join().unwrap()?;
```

Bounded channel (`sync_channel(8)`) gives backpressure — the producer blocks if the consumer falls behind, preventing memory blow-up.

## Async streams

For I/O-bound concurrency (many sources, network reads, etc.):

```rust
use futures::stream::{StreamExt, TryStreamExt};

let urls = vec![/* ... */];
let bodies: Vec<_> = futures::stream::iter(urls)
    .map(|url| async move { fetch(url).await })
    .buffer_unordered(16)
    .try_collect()
    .await?;
```

`buffer_unordered(16)` runs up to 16 fetches in parallel. Ordering is by completion, not input order. Use `buffered` if order matters (slower).

For hybrid streams (async source, CPU work):

```rust
let processed = source_stream
    .map(|chunk| async move {
        tokio::task::spawn_blocking(move || cpu_intensive(chunk)).await?
    })
    .buffer_unordered(num_cpus::get());
```

## Polars for DataFrame work

```rust
use polars::prelude::*;

let df = LazyCsvReader::new("data.csv".into())
    .has_header(true)
    .finish()?
    .filter(col("active").eq(lit(true)))
    .group_by([col("region")])
    .agg([col("revenue").sum()])
    .sort("revenue", SortOptions::default().with_order_descending(true))
    .limit(10)
    .collect()?;

println!("{}", df);
```

The `Lazy*` API builds a query plan and executes it once at `collect()`. This enables predicate pushdown, projection pushdown, and parallelism. For ad-hoc analysis on data that fits in memory, polars beats hand-rolled iterators on most metrics.

## Parquet and Arrow

For columnar storage:

```rust
use arrow::array::{Int64Array, StringArray};
use arrow::record_batch::RecordBatch;
use parquet::arrow::ArrowWriter;

let id_array = Int64Array::from(vec![1, 2, 3]);
let name_array = StringArray::from(vec!["a", "b", "c"]);

let batch = RecordBatch::try_from_iter(vec![
    ("id", Arc::new(id_array) as _),
    ("name", Arc::new(name_array) as _),
])?;

let file = std::fs::File::create("out.parquet")?;
let mut writer = ArrowWriter::try_new(file, batch.schema(), None)?;
writer.write(&batch)?;
writer.close()?;
```

Parquet shines for analytics workloads: typed columns, compression, predicate pushdown. Don't use it as a row-store transactional format.

## Backpressure in async pipelines

Bounded channels (`tokio::sync::mpsc::channel(N)`) provide backpressure naturally. The producer's `send().await` yields when the channel is full.

For more complex topologies (fan-out, fan-in, stages with different capacities), `tokio_util::sync::PollSender`, `futures::stream::SplitSink`, and `tower::buffer` all play.

## Resilience patterns

- **Checkpoint progress.** For long-running pipelines, write a `progress.json` periodically with the last successfully processed offset/timestamp/key. On restart, resume from there.
- **Retry with backoff** for transient I/O. `backoff` crate or hand-rolled exponential.
- **Dead-letter queue** for records that fail processing. Don't lose them; don't crash the pipeline on one bad record.
- **Idempotency.** If the pipeline can re-process a record, processing must be idempotent. Use natural keys + UPSERT for database loads; track processed IDs for non-DB sinks.

```rust
// Per-record error handling that doesn't crash the pipeline.
for record in records {
    match process(&record).await {
        Ok(()) => stats.processed += 1,
        Err(e) => {
            tracing::warn!(error = ?e, ?record, "failed to process");
            stats.failed += 1;
            dead_letter.write_record(&record, &e).await?;
        }
    }
}
```

## Schema evolution

Data formats change. Plan for it:

- **Make new fields optional** in schemas. `serde` defaults: `#[serde(default)]`.
- **Use `#[serde(deny_unknown_fields)]` only for strict parsing** (config). For data flow, allow unknown fields.
- **Versioning**: include a schema version in the data, switch on it during deserialization, migrate old rows lazily or in a one-shot job.
- **Avro / Protobuf** if schema evolution is core to the design. They have built-in versioning rules.

## Don't reinvent

For most pipelines:
- **AWS S3 → process → S3**: use `aws-sdk-s3` and write a streaming pipeline. Don't build an orchestrator from scratch unless you have to.
- **Kafka in / Kafka out**: `rdkafka`. Use the high-level consumer/producer.
- **Big-data scale**: Rust as a UDF or processor inside Spark / Flink / Airflow. Don't try to replace those.

Rust's value in data is the per-process throughput and memory predictability, not the orchestration. Pair it with a real orchestrator unless your scale doesn't warrant one.
