// The code the end-to-end test updates the function to; see code-v1.
exports.handler = async (event) => ({
    version: "v2",
    greeting: `hello ${event.name || "world"}`,
});
