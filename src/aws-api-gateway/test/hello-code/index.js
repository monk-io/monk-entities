exports.handler = async (event) => ({
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Hello from API Gateway test function!", path: event.rawPath }),
});
