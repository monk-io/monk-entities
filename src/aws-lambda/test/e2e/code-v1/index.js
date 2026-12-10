// The function the end-to-end test deploys first; code-v2 differs only in
// the version it reports, so the test can tell which code ran.
exports.handler = async (event) => ({
    version: "v1",
    greeting: `hello ${event.name || "world"}`,
});
