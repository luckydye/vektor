//! A program that is not Vektor running a workflow: its own functions, its own jobs.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use vektor_jobs::{Control, Engine, EngineOptions, Error, Host, Job, Jobs, Result, Workflow};

struct Kitchen;

#[async_trait]
impl Host for Kitchen {
    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value> {
        match name {
            "pantry" => Ok(json!({ "flour": 500, "eggs": 4 })),
            _ => Err(Error::new(format!("the kitchen has no {name}({args:?})"))),
        }
    }

    fn log(&self, line: &str) {
        println!("{line}");
    }
}

struct Recipes;

#[async_trait]
impl Jobs for Recipes {
    async fn resolve(&self, package: &str, job: &str, inputs: Map<String, Value>) -> Result<Job> {
        match (package, job) {
            ("bakery", "bake") => Ok(Job::new(
                "log(`baking with ${input.eggs} eggs`); await sleep(20); return { loaves: Math.floor(input.flour / 250) };",
                inputs,
                Arc::new(Kitchen),
            )),
            _ => Err(Error::new(format!("no recipe for {package}/{job}"))),
        }
    }
}

pub async fn run() -> Result<Map<String, Value>> {
    let engine = Engine::new(EngineOptions {
        globals: "(call) => ({ pantry: () => call('pantry') })".into(),
        ..EngineOptions::default()
    });
    let script = "const { loaves } = await runJob('bakery', 'bake', await pantry()); return { loaves };";
    let workflow = Workflow {
        script: Job::new(script, Map::new(), Arc::new(Kitchen)),
        jobs: Arc::new(Recipes),
        resume: Map::new(),
    };
    engine.run_workflow(workflow, &Control::default()).await.result
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    println!("{}", Value::Object(run().await?));
    Ok(())
}
