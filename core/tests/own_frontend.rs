#[allow(dead_code)]
#[path = "../examples/own_frontend.rs"]
mod own_frontend;

#[tokio::test]
async fn a_frontend_with_its_own_policy_runs_on_the_core() {
    own_frontend::run().await.unwrap();
}
