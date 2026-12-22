// Preview only: posts what a provider page posts after card entry.
const submit = (credentials) => window.parent.postMessage(JSON.stringify({ eventType: "payment_form_submit", eventData: { credentials, title: "Test card" } }), "*");
document.getElementById("ok").onclick = () => submit({ token: "tok_preview_123" });
document.getElementById("bad").onclick = () => submit({ number: "4242424242424242" });
setTimeout(() => submit({ token: "tok_preview_123" }), 1500);
