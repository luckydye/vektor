#[allow(dead_code)]
#[path = "../examples/own_host.rs"]
mod own_host;

#[tokio::test]
async fn a_program_with_its_own_jobs_runs_a_workflow() {
    assert_eq!(own_host::run().await.unwrap()["loaves"].as_f64(), Some(2.0));
}
