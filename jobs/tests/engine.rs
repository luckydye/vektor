//! Whole scripts through the public API, with a host that knows nothing of Vektor.

use std::collections::HashSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use vektor_jobs::{
    Control, Engine, EngineOptions, Error, Host, Job, Jobs, Placement, Result, Runner, Workflow,
};

#[derive(Default)]
struct TestHost {
    lines: Mutex<Vec<String>>,
    calls: AtomicUsize,
}

impl TestHost {
    fn lines(&self) -> Vec<String> {
        self.lines.lock().unwrap().clone()
    }
}

#[async_trait]
impl Host for TestHost {
    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        match name {
            "greet" => Ok(json!(format!("hello {}", args[0].as_str().unwrap()))),
            "fetch" => Ok(json!({ "status": 200, "body": { "__bytes": "b2s=" }, "url": args[0] })),
            "forever" => std::future::pending().await,
            _ => Err(Error::new(format!("no {name} here"))),
        }
    }

    fn log(&self, line: &str) {
        self.lines.lock().unwrap().push(line.to_string());
    }

    async fn publish(&self, mut outputs: Map<String, Value>) -> Result<Map<String, Value>> {
        outputs.insert("published".into(), json!(true));
        Ok(outputs)
    }
}

fn object(value: Value) -> Map<String, Value> {
    value.as_object().unwrap().clone()
}

fn engine() -> Engine {
    Engine::new(EngineOptions {
        tools: HashSet::from(["cat".to_string(), "sleep".to_string()]),
        globals: "(call) => ({ greet: (name) => call('greet', name), forever: () => call('forever') })".into(),
        ..EngineOptions::default()
    })
}

async fn run(script: &str) -> (Result<Map<String, Value>>, Arc<TestHost>) {
    let host = Arc::new(TestHost::default());
    let job = Job::new(script, object(json!({ "name": "Ada" })), host.clone());
    (engine().run(job, &Control::default()).await, host)
}

#[tokio::test]
async fn a_job_calls_its_host_and_returns_published_outputs() {
    let (outputs, host) = run(
        "log('start', { a: 1 });
         const page = await (await fetch('https://a.example')).text();
         return { said: await greet(input.name), page };",
    )
    .await;
    assert_eq!(
        outputs.unwrap(),
        object(json!({ "said": "hello Ada", "page": "ok", "published": true }))
    );
    assert_eq!(host.lines(), [r#"start {"a":1}"#]);

    let (outputs, _) = run("await output({ kept: 1 }); return { ignored: 1 };").await;
    assert_eq!(outputs.unwrap(), object(json!({ "kept": 1, "published": true })));
}

#[tokio::test]
async fn failures_carry_their_message() {
    let (failed, _) = run("throw new Error('broken');").await;
    assert!(failed.unwrap_err().0.starts_with("Error: broken"));
    let (failed, _) = run("await runJob('a', 'b');").await;
    assert!(failed.unwrap_err().0.contains("no runJob here"));
}

#[tokio::test]
async fn built_in_functions_work_without_the_host() {
    let (outputs, host) = run(
        "const zipped = await zip.write([{ name: 'a/b.txt', data: 'text' }]);
         const { entries } = await zip.read(zipped);
         await scratch.write('dir/in.txt', 'from disk');
         const { stdout } = await exec('cat', ['in.txt'], { cwd: 'dir' });
         const piped = await exec('cat', [], { stdin: 'from stdin' });
         const decode = (bytes) => new TextDecoder().decode(bytes);
         await sleep(1);
         return {
           hash: await hash('sha256', 'abc'),
           md5: await hash('md5', 'abc'),
           hmac: await hmac('sha256', 'key', 'abc', 'hex'),
           entry: entries[0].name + '=' + decode(entries[0].data),
           stdout: decode(stdout),
           piped: decode(piped.stdout),
           files: await scratch.list(),
         };",
    )
    .await;
    assert_eq!(
        outputs.unwrap(),
        object(json!({
            "hash": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            "md5": "900150983cd24fb0d6963f7d28e17f72",
            "hmac": "9c196e32dc0175f86f4b1cb89289d6619de6bee699e4c378e68309ed97a1a6ab",
            "entry": "a/b.txt=text",
            "stdout": "from disk",
            "piped": "from stdin",
            "files": [{ "name": "dir", "directory": true }],
            "published": true,
        }))
    );
    assert_eq!(host.calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn scripts_stay_inside_their_scratch_directory() {
    for (script, reason) in [
        ("await scratch.read('../secret')", "escapes the scratch directory"),
        ("await scratch.read('/etc/hosts')", "must be a relative path"),
        ("await exec('cat', ['/etc/hosts'])", "points outside"),
        ("await exec('cat', ['../x'])", "points outside"),
        ("await exec('cat', ['--file=a:/etc/hosts'])", "points outside"),
        ("await exec('cat', ['@/etc/hosts'])", "points outside"),
        ("await exec('cat', ['http://a.example/x'])", "names a URL"),
        ("await exec('sh', ['-c', 'id'])", "not an allowed tool"),
        ("await exec('cat', ['missing'])", "cat failed"),
    ] {
        let (outcome, _) = run(script).await;
        let message = outcome.expect_err(script).0;
        assert!(message.contains(reason), "{script}: {message}");
    }
}

#[tokio::test]
async fn a_cancelled_run_unwinds_and_a_silent_one_times_out() {
    let host = Arc::new(TestHost::default());
    let control = Control::default();
    let script = "try { log('waiting'); await forever(); } finally { log('cleaned up'); }";
    let job = Job::new(script, Map::new(), host.clone());
    let cancel = async {
        while host.lines().is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        control.cancel();
    };
    let engine = engine();
    let (outcome, ()) = tokio::join!(engine.run(job, &control), cancel);
    assert_eq!(outcome.unwrap_err().0, "cancelled");
    assert_eq!(host.lines(), ["waiting", "cleaned up"]);

    let mut job = Job::new(
        "for (let i = 0; i < 5; i++) { await sleep(60); log(i); } await forever();",
        Map::new(),
        host.clone(),
    );
    job.timeout = Duration::from_millis(200);
    assert_eq!(engine.run(job, &Control::default()).await.unwrap_err().0, "timed out after 200ms");
    assert_eq!(host.lines().last().unwrap(), "4", "log lines keep a run alive");
}

#[tokio::test]
async fn jobs_wait_for_a_free_slot() {
    let engine = Engine::new(EngineOptions { max_concurrent_jobs: 1, ..EngineOptions::default() });
    let host = Arc::new(TestHost::default());
    let first = Job::new("log('first'); await sleep(50); log('first done');", Map::new(), host.clone());
    let second = Job::new("log('second');", Map::new(), host.clone());
    let cancelled = Job::new("log('never');", Map::new(), host.clone());
    let (control, cancel) = (Control::default(), Control::default());
    let (first, second, cancelled, ()) = tokio::join!(
        engine.run(first, &control),
        engine.run(second, &control),
        engine.run(cancelled, &cancel),
        async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            assert_eq!((engine.stats().active, engine.stats().waiting), (1, 2));
            cancel.cancel();
        },
    );
    assert!(first.is_ok() && second.is_ok());
    assert_eq!(cancelled.unwrap_err().0, "Job cancelled");
    assert_eq!(host.lines(), ["first", "first done", "second"]);
    let stats = engine.stats();
    assert_eq!((stats.active, stats.waiting), (0, 0));
    assert_eq!((stats.queued_total, stats.succeeded_total, stats.failed_total), (3, 2, 1));
}

/// Two jobs: `double` counts its runs, `flaky` fails until told otherwise.
struct TestJobs {
    host: Arc<TestHost>,
    doubled: AtomicUsize,
    flaky_works: bool,
}

#[async_trait]
impl Jobs for TestJobs {
    async fn resolve(&self, package: &str, job: &str, inputs: Map<String, Value>) -> Result<Job> {
        assert_eq!(package, "math");
        let script = match job {
            "double" => {
                self.doubled.fetch_add(1, Ordering::SeqCst);
                "log('doubling'); return { twice: { type: 'text', value: String(input.n * 2) } };"
            }
            "flaky" if self.flaky_works => "return { ok: true };",
            "flaky" => "throw new Error('not today');",
            _ => return Err(Error::new(format!("no job {job}"))),
        };
        Ok(Job::new(script, inputs, self.host.clone()))
    }
}

#[tokio::test]
async fn a_failed_workflow_resumes_after_its_finished_steps() {
    let script = "const { twice } = await runJob('math', 'double', { n: 21, tag: 'x' });
                  const { ok } = await runJob('math', 'flaky');
                  return { twice, ok };";
    let engine = Engine::new(EngineOptions { max_concurrent_jobs: 1, ..EngineOptions::default() });
    let host = Arc::new(TestHost::default());
    let attempt = |flaky_works, resume| {
        let jobs = Arc::new(TestJobs { host: host.clone(), doubled: AtomicUsize::new(0), flaky_works });
        let script = Job::new(script, Map::new(), host.clone());
        (jobs.clone(), Workflow { script, jobs, resume })
    };

    let (jobs, workflow) = attempt(false, Map::new());
    let failed = engine.run_workflow(workflow, &Control::default()).await;
    assert!(failed.result.unwrap_err().0.contains("not today"));
    assert_eq!((failed.steps.len(), failed.dropped_steps), (1, 0));
    assert_eq!(jobs.doubled.load(Ordering::SeqCst), 1);
    assert_eq!(host.lines(), ["[math/double] doubling"]);

    let (jobs, workflow) = attempt(true, failed.steps);
    let done = engine.run_workflow(workflow, &Control::default()).await;
    assert_eq!(done.result.unwrap(), object(json!({ "twice": "42", "ok": true, "published": true })));
    assert_eq!(jobs.doubled.load(Ordering::SeqCst), 0, "the finished step is replayed");
    assert_eq!(done.steps.len(), 2);
}

/// A runner that answers with the calls in `script`, the way a machine elsewhere would.
struct TestRunner {
    engine: Engine,
    script: Vec<(&'static str, Value)>,
    answers: Arc<Mutex<Vec<Value>>>,
    released: Arc<Mutex<Vec<bool>>>,
}

#[async_trait]
impl Runner for TestRunner {
    async fn send(&self, request: Value) -> Result<()> {
        assert_eq!(request["kind"], "job");
        let run = request["runId"].as_str().unwrap();
        let token = request["host"]["token"].as_str().unwrap();
        assert_eq!(request["host"]["url"], json!(format!("https://host.example/runs/{run}/call")));
        assert!(self.engine.answer(run, "guess", "touch", vec![]).await.is_none());
        for (name, argument) in &self.script {
            let answer = self.engine.answer(run, token, name, vec![argument.clone()]).await.unwrap();
            self.answers.lock().unwrap().push(answer);
        }
        Ok(())
    }

    fn released(&self, with_result: bool) {
        self.released.lock().unwrap().push(with_result);
    }
}

#[tokio::test]
async fn a_remote_run_reports_through_its_calls() {
    let engine = engine();
    let host = Arc::new(TestHost::default());
    let (answers, released) = (Arc::default(), Arc::default());
    let remote = |script| {
        let mut job = Job::new("ignored by this runner", Map::new(), host.clone());
        job.timeout = Duration::from_millis(100);
        job.placement = Placement::Remote {
            callback_url: "https://host.example/runs".into(),
            runner: Arc::new(TestRunner {
                engine: engine.clone(),
                script,
                answers: Arc::clone(&answers),
                released: Arc::clone(&released),
            }),
        };
        job
    };
    let job = remote(vec![
        ("log", json!("from afar")),
        ("greet", json!("Bob")),
        ("exec", json!("cat")),
        ("result", json!("not an object")),
        ("result", json!({ "output": { "n": 1 } })),
        ("result", json!({ "error": "too late" })),
    ]);
    let outputs = engine.run(job, &Control::default()).await.unwrap();
    assert_eq!(outputs, object(json!({ "n": 1, "published": true })));
    assert_eq!(host.lines(), ["from afar"]);
    let given: Vec<Value> = std::mem::take(&mut *answers.lock().unwrap());
    assert_eq!(given[1], json!({ "value": "hello Bob" }));
    assert_eq!(given[2], json!({ "error": "\"exec\" is not available in this job" }));
    assert_eq!(given[3], json!({ "error": "result takes an object" }));

    let control = Control::default();
    let failed = engine.run(remote(vec![("result", json!({ "error": "boom" }))]), &control);
    assert_eq!(failed.await.unwrap_err().0, "boom");
    let silent = engine.run(remote(vec![]), &control);
    assert_eq!(silent.await.unwrap_err().0, "timed out after 100ms");
    assert_eq!(*released.lock().unwrap(), [true, true, false]);
}

/// Counts its steps and returns as much text as it is asked for.
struct Sized(AtomicUsize);

#[async_trait]
impl Jobs for Sized {
    async fn resolve(&self, _: &str, _: &str, inputs: Map<String, Value>) -> Result<Job> {
        self.0.fetch_add(1, Ordering::SeqCst);
        let script = "return { text: 'x'.repeat(input.size) };";
        Ok(Job::new(script, inputs, Arc::new(TestHost::default())))
    }
}

#[tokio::test]
async fn steps_too_large_to_keep_run_again_and_key_order_does_not_matter() {
    let engine = engine();
    let run = |script: &'static str, resume| {
        let jobs = Arc::new(Sized(AtomicUsize::new(0)));
        let script = Job::new(script, Map::new(), Arc::new(TestHost::default()));
        let workflow = Workflow { script, jobs: jobs.clone(), resume };
        let engine = engine.clone();
        async move {
            let outcome = engine.run_workflow(workflow, &Control::default()).await;
            outcome.result.as_ref().unwrap();
            (outcome, jobs.0.load(Ordering::SeqCst))
        }
    };
    let (first, ran) = run(
        "await runJob('a', 'b', { size: 1, meta: { x: 1, y: [2] } });
         await runJob('a', 'b', { size: 300 * 1024 });",
        Map::new(),
    )
    .await;
    assert_eq!((ran, first.steps.len(), first.dropped_steps), (2, 1, 1));

    let (_, ran) = run(
        "await runJob('a', 'b', { meta: { y: [2], x: 1 }, size: 1 });
         await runJob('a', 'b', { size: 300 * 1024 });
         await runJob('a', 'other', { size: 1, meta: { x: 1, y: [2] } });",
        first.steps,
    )
    .await;
    assert_eq!(ran, 2, "only the small step of the same job is replayed");
}
