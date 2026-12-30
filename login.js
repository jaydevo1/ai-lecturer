/* =========================================================
   LOGIN PAGE (login.js)
   Log in, create an account, or leave as a guest (the link at the bottom of the page).
   common.js provides: authLogIn, authSignUp, authLogOut, getSession, claimGuestData, accountsReady
   ========================================================= */
const tabLogin = document.getElementById("tabLogin");
const tabSignup = document.getElementById("tabSignup");
const authForm = document.getElementById("authForm");
const nameField = document.getElementById("nameField");
const nameInput = document.getElementById("nameInput");
const emailInput = document.getElementById("emailInput");
const passwordInput = document.getElementById("passwordInput");
const authBtn = document.getElementById("authBtn");
const authStatus = document.getElementById("authStatus");
const alreadyCard = document.getElementById("alreadyCard");
const formCard = document.getElementById("formCard");

let mode = "login";      // "login" or "signup"

// Where to go after logging in: the page the person came from (only our own simple page names are allowed)
function nextPage(forced) {
  const next = forced || new URLSearchParams(location.search).get("next") || "";
  return /^[A-Za-z0-9_-]+\.html(\?[A-Za-z0-9_=&%.,:-]*)?$/.test(next) && !/^login\.html/i.test(next) ? next : "generate.html";
}

function showStatus(text, isError) {
  authStatus.textContent = text;
  authStatus.classList.toggle("is-error", Boolean(isError));
}

function setMode(newMode) {
  mode = newMode;
  tabLogin.classList.toggle("is-on", mode === "login");
  tabSignup.classList.toggle("is-on", mode === "signup");
  nameField.hidden = mode !== "signup";
  nameInput.required = mode === "signup";
  authBtn.textContent = mode === "signup" ? "Create account" : "Log in";
  passwordInput.autocomplete = mode === "signup" ? "new-password" : "current-password";
  document.getElementById("forgotBtn").hidden = mode !== "login";
  showStatus("", false);
}

document.getElementById("forgotBtn").addEventListener("click", async function () {
  const email = emailInput.value.trim();
  if (!accountsReady()) { showStatus("Accounts are not set up yet.", true); return; }
  if (!email) { showStatus("Type your email above first, then tap Forgot password.", true); return; }
  showStatus("Sending...", false);
  try {
    await authRecover(email);
    showStatus("If that email has an account, a reset link is on its way. Check your inbox (and spam).", false);
  } catch (error) { showStatus(error.message, true); }
});

tabLogin.addEventListener("click", function () { setMode("login"); });
tabSignup.addEventListener("click", function () { setMode("signup"); });

document.getElementById("showPassword").addEventListener("change", function (event) {
  passwordInput.type = event.target.checked ? "text" : "password";
});

authForm.addEventListener("submit", async function (event) {
  event.preventDefault();
  if (!accountsReady()) { showStatus("Accounts are not set up yet.", true); return; }

  const email = emailInput.value.trim();
  const password = passwordInput.value;
  authBtn.disabled = true;
  showStatus(mode === "signup" ? "Creating your account..." : "Logging in...", false);

  try {
    if (mode === "signup") {
      const name = nameInput.value.trim();
      if (!name) throw new Error("Please type your name.");
      const result = await authSignUp(name, email, password);
      if (result.needsConfirm) {
        showStatus("", false);
        authBtn.disabled = false;
        showCheckCard(email);
        return;
      }
    } else {
      await authLogIn(email, password);
    }
    showStatus("Done! Moving your saved material to your account...", false);
    await claimGuestData();                  // PDFs and progress this browser already had
    window.location.href = nextPage();
  } catch (error) {
    showStatus(error.message, true);
    authBtn.disabled = false;
  }
});

// ---- "Check your email" card with Resend (one email a minute is the limit, so the button counts down) ----
const checkCard = document.getElementById("checkCard");
const resendBtn = document.getElementById("resendBtn");
const checkStatus = document.getElementById("checkStatus");
let checkEmail = "", resendTimer = 0;

function startResendCountdown(seconds) {
  clearInterval(resendTimer);
  let left = seconds;
  resendBtn.disabled = true;
  resendBtn.textContent = "Resend email in " + left + "s";
  resendTimer = setInterval(function () {
    left--;
    if (left <= 0) { clearInterval(resendTimer); resendBtn.disabled = false; resendBtn.textContent = "Resend email"; }
    else resendBtn.textContent = "Resend email in " + left + "s";
  }, 1000);
}

function showCheckCard(email) {
  checkEmail = email;
  document.getElementById("checkEmail").textContent = email;
  checkStatus.textContent = ""; checkStatus.classList.remove("is-error");
  formCard.hidden = true; checkCard.hidden = false;
  startResendCountdown(60);
  window.scrollTo(0, 0);
}

resendBtn.addEventListener("click", async function () {
  resendBtn.disabled = true; resendBtn.textContent = "Sending...";
  checkStatus.classList.remove("is-error");
  try {
    await authResend(checkEmail);
    checkStatus.textContent = "Sent again. It can take a minute to arrive.";
  } catch (error) {
    checkStatus.textContent = error.message; checkStatus.classList.add("is-error");
  }
  startResendCountdown(60);
});

document.getElementById("checkBack").addEventListener("click", function () {
  clearInterval(resendTimer);
  checkCard.hidden = true; formCard.hidden = false; setMode("signup");
});

// Already logged in? Say so instead of showing the form.
const session = getSession();
if (session && session.user) {
  document.getElementById("alreadyText").textContent = "You are logged in as " + (session.user.name || session.user.email) + ".";
  alreadyCard.hidden = false;
  formCard.hidden = true;
  document.getElementById("logoutBtn").addEventListener("click", async function () {
    await authLogOut();
    window.location.reload();
  });
}

if (new URLSearchParams(location.search).get("mode") === "signup") setMode("signup");

// ---- Continue with Google ----
document.getElementById("googleBtn").addEventListener("click", function () {
  if (!accountsReady()) { showStatus("Accounts are not set up yet.", true); return; }
  authGoogle(new URLSearchParams(location.search).get("next") || "generate.html");
});

// Google sends the person back here with the login pass in the address (after the # sign). Finish the login.
async function finishGoogleLogin() {
  const h = new URLSearchParams(location.hash.replace(/^#/, ""));
  if (h.get("error_description") || h.get("error")) {
    showStatus("Google sign-in did not work: " + (h.get("error_description") || h.get("error")).replace(/\+/g, " "), true);
    history.replaceState(null, "", location.pathname + location.search);
    return;
  }
  const token = h.get("access_token");
  if (!token) return;
  formCard.hidden = false; alreadyCard.hidden = true;
  showStatus(h.get("type") === "signup" ? "Email confirmed! Signing you in..." : "Signing you in with Google...", false);
  try {
    const response = await fetch(APP_CONFIG.supabaseUrl + "/auth/v1/user", { headers: { apikey: APP_CONFIG.supabaseKey, Authorization: "Bearer " + token } });
    const user = await response.json();
    if (!response.ok || !user.id) throw new Error("Could not read your Google account. Try again.");
    const meta = user.user_metadata || {};
    saveSession({
      access_token: token, refresh_token: h.get("refresh_token"),
      expires_at: Date.now() + (Number(h.get("expires_in")) || 3600) * 1000,
      user: { id: user.id, email: user.email, name: meta.name || meta.full_name || "" }
    });
    history.replaceState(null, "", location.pathname + location.search);
    showStatus("Done! Moving your saved material to your account...", false);
    await claimGuestData();
    let next = "";
    try { next = sessionStorage.getItem("noveda_next") || ""; sessionStorage.removeItem("noveda_next"); } catch (e) { /* fine */ }
    window.location.href = nextPage(next);
  } catch (error) { showStatus(error.message, true); }
}
finishGoogleLogin();

if (!accountsReady()) showStatus("Accounts are not set up yet. You can still continue as a guest.", true);
