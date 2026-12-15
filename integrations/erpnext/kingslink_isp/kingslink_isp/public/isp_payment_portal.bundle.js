/* Standalone invoice capability client. No analytics, storage or ERP shell. */
(function () {
  "use strict";
  var token = window.location.hash.slice(1);
  var prefix = "/api/method/kingslink_isp.customer_payments.";
  var message = document.getElementById("payMessage");
  var details = document.getElementById("payDetails");
  var create = document.getElementById("payCreate");
  var resume = document.getElementById("payContinue");
  var refresh = document.getElementById("payRefresh");
  var nonce = null;
  var busy = false;
  function uuid() {
    var bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
    var hex = Array.prototype.map.call(bytes, function (n) { return ("0" + n.toString(16)).slice(-2); }).join("");
    return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
  }
  function say(text, error) { message.textContent = text; message.className = error ? "error" : ""; }
  function clear() { details.hidden = create.hidden = resume.hidden = refresh.hidden = true; resume.removeAttribute("href"); }
  function call(method, values) {
    return window.fetch(prefix + method, { method: "POST", credentials: "same-origin", cache: "no-store", referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json", "X-Frappe-CSRF-Token": (document.querySelector('meta[name="csrf-token"]') || {}).content || "" },
      body: JSON.stringify(values)
    }).then(function (response) { if (!response.ok) { throw new Error("REQUEST_FAILED"); } return response.json(); })
      .then(function (data) { if (!data || data.exc || !data.message) { throw new Error("REQUEST_FAILED"); } return data.message; });
  }
  function checkout(value) {
    create.hidden = true; resume.hidden = true; resume.removeAttribute("href");
    if (value && (value.state === "Closed" || value.state === "Expired")) {
      nonce = null; create.hidden = !value.can_start_new_attempt; say(value.message || "The previous payment request is closed."); return;
    }
    if (value && value.state === "Ready" && typeof value.checkout_url === "string") {
      var target;
      try { target = new URL(value.checkout_url); } catch (_) { return; }
      if (target.protocol !== "https:" || target.hostname !== "checkout.paymongo.com" || target.username || target.password || (target.port && target.port !== "443")) { return; }
      resume.href = value.checkout_url; resume.hidden = false;
      say("Continue on the payment processor's secure page. Keep this page to check your invoice.");
    } else if (value && value.message) { say(value.message, value.state === "Review" || value.state === "Unavailable"); }
  }
  function load() {
    if (busy) { return; }
    busy = true; refresh.disabled = create.disabled = true;
    call("link_status", { token: token, request_id: nonce }).then(function (data) {
      clear();
      if (!data.available) { say(data.message || "This payment link is unavailable. Contact your provider.", true); return; }
      if (data.attempt_state === "Closed" || data.attempt_state === "Expired") { nonce = null; }
      details.hidden = false; refresh.hidden = false;
      document.getElementById("payCompany").textContent = data.company;
      document.getElementById("payInvoice").textContent = data.invoice;
      document.getElementById("payDue").textContent = data.due_date;
      document.getElementById("payBalance").textContent = "PHP " + (Number(data.balance_centavos || 0) / 100).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      if (data.settled) { say("This invoice has no remaining balance."); return; }
      say(data.online_available ? "Choose Pay online to open secure checkout." : "Online payment is not available. Contact your provider.");
      create.hidden = !data.online_available;
      if (data.checkout) { checkout(data.checkout); }
    }).catch(function () { clear(); refresh.hidden = false; say("Status is unavailable. Refresh this page or contact your provider.", true); })
      .then(function () { busy = false; refresh.disabled = create.disabled = false; });
  }
  create.addEventListener("click", function () {
    if (busy) { return; }
    try { nonce = nonce || uuid(); } catch (_) { say("Your browser cannot start secure checkout. Contact your provider.", true); return; }
    busy = true; create.disabled = true; say("Creating your payment request…");
    call("create_link_checkout", { token: token, request_id: nonce }).then(function (data) {
      if (!data.available) { clear(); say(data.message || "This payment link is unavailable.", true); return; }
      if (data.settled) { create.hidden = true; say("This invoice has no remaining balance."); return; }
      if (data.checkout) { checkout(data.checkout); }
      else { create.hidden = true; say(data.message || "Contact your provider to check this invoice.", true); }
    }).catch(function () { create.hidden = true; say("Payment status is uncertain. Refresh status; do not start another payment.", true); refresh.hidden = false; })
      .then(function () { busy = false; create.disabled = false; });
  });
  refresh.addEventListener("click", load);
  window.addEventListener("hashchange", function () { window.location.reload(); });
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) { clear(); say("This payment link is unavailable. Contact your provider.", true); }
  else { load(); }
}());
