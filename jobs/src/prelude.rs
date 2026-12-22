const SCOPE: &str = include_str!("prelude/scope.js");
const RUNNER: &str = include_str!("prelude/runner.js");

/// For the sandbox: puts the job's functions on the global object.
pub fn sandbox(globals: &str) -> String {
    format!(
        "(() => {{\n\
           const call = (name, ...args) => name === \"log\" ? __log(args[0]) : __hostCall(name, ...args);\n\
           Object.assign(globalThis, ({SCOPE})(call, ({globals})));\n\
         }})();"
    )
}

/// For an external runner: evaluates to `(host, extra) => (script, input) => Promise`.
pub fn runner(globals: &str) -> String {
    RUNNER.replace("__SCOPE__", SCOPE).replace("__GLOBALS__", &format!("({globals})"))
}
