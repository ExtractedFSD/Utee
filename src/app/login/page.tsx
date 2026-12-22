"use client";

import Link from "next/link";

import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { Button, inputClass, Logo } from "@/components/ui";
import { formatKitCode } from "@/lib/kit-code";
import { kitOrigin, prepareSignIn, type KitOrigin } from "./actions";

/**
 * `next` is attacker-controllable (anyone can hand out a /login?next=… link),
 * so only same-origin paths are honoured, never an absolute or
 * protocol-relative URL that would bounce a signed-in patient off-site.
 */
function safeNext(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/";
  return value;
}

/**
 * The code step used to live only in React state, so switching to the email
 * app on a phone (which often reloads the tab on return) dropped the patient
 * back at the email box. Asking again minted a new code that made the one in
 * their inbox invalid, and round it went. The pending sign-in now survives a
 * reload for as long as a code is worth trying.
 */
const supportEmail = process.env.NEXT_PUBLIC_SUPPORT_EMAIL;
const PENDING_KEY = "utee.login.pending";
const PENDING_TTL_MS = 30 * 60 * 1000;
// Supabase allows one email per address per minute; the countdown matches it.
const RESEND_COOLDOWN_S = 60;
// Supabase emails an 8-digit code for this project (Auth settings, OTP length).
const CODE_LENGTH = 8;

type Pending = { email: string; sentAt: number };

function readPending(): Pending | null {
  try {
    const raw = window.localStorage.getItem(PENDING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Pending>;
    if (typeof parsed.email !== "string" || typeof parsed.sentAt !== "number") return null;
    if (Date.now() - parsed.sentAt > PENDING_TTL_MS) return null;
    return { email: parsed.email, sentAt: parsed.sentAt };
  } catch {
    return null;
  }
}

function writePending(pending: Pending | null) {
  try {
    if (pending) window.localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    else window.localStorage.removeItem(PENDING_KEY);
  } catch {
    // Private mode or storage blocked: the in-memory step still works.
  }
}

/*
 * One card, three steps. Email first; the server decides whether that
 * address has an account. If it does, the code is sent straight away. If
 * not, the card asks for a name and date of birth, creates the account and
 * then sends the code. The code step looks like six boxes but is one
 * invisible input laid over them, so typing, deleting, pasting and the
 * phone's autofill all behave like any text field, and the code checks
 * itself as soon as the last digit lands.
 */
function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const next = safeNext(searchParams.get("next"));
  const fromKit = next.startsWith("/k/");
  const kitCode = fromKit ? next.slice(3).split(/[/?#]/)[0] : null;
  const linkFailed = searchParams.get("error") === "link";

  const [email, setEmail] = useState("");
  const [fullName, setFullName] = useState("");
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [code, setCode] = useState("");
  const [codeFocused, setCodeFocused] = useState(false);
  const [kit, setKit] = useState<KitOrigin | null>(null);
  // The email an online kit refused once; submitting it a second time goes on to create the account.
  const [onlineMismatch, setOnlineMismatch] = useState<string | null>(null);
  const [step, setStep] = useState<"email" | "details" | "code">(searchParams.get("mode") === "signup" ? "details" : "email");
  // Whether this visit went through the details step, so the code step can say which step it is.
  const [madeHere, setMadeHere] = useState(false);
  const [sentAt, setSentAt] = useState<number | null>(null);
  const [waitUntil, setWaitUntil] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(
    linkFailed ? "That sign-in link has expired or was already used. Enter your email and we'll send a fresh code." : null
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [emailBad, setEmailBad] = useState(false);
  const [busy, setBusy] = useState(false);
  const codeInput = useRef<HTMLInputElement | null>(null);
  const checking = useRef(false);

  const supabase = createClient();

  useEffect(() => {
    if (!kitCode) return;
    let cancelled = false;
    kitOrigin(kitCode).then((k) => { if (!cancelled) setKit(k); }).catch(() => {});
    return () => { cancelled = true; };
  }, [kitCode]);

  useEffect(() => {
    const pending = readPending();
    if (!pending) return;
    setEmail(pending.email);
    setSentAt(pending.sentAt);
    setStep("code");
  }, []);

  const ownWait = sentAt ? RESEND_COOLDOWN_S - Math.floor((now - sentAt) / 1000) : 0;
  const serverWait = waitUntil ? Math.ceil((waitUntil - now) / 1000) : 0;
  const cooldownLeft = Math.max(0, ownWait, serverWait);
  useEffect(() => {
    if (step !== "code" || cooldownLeft === 0) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [step, cooldownLeft]);

  /**
   * Emails the code. If the email template also carries a link, that link
   * comes back to /auth/confirm and on to `next`, so tapping it works too.
   */
  async function requestCode(normalized: string): Promise<boolean> {
    // shouldCreateUser: false, the account now exists in every valid case;
    // this stops strangers signing up directly.
    const { error } = await supabase.auth.signInWithOtp({
      email: normalized,
      options: {
        shouldCreateUser: false,
        emailRedirectTo: `${window.location.origin}${next}`,
      },
    });
    if (error) {
      const secs = /after (\d+) seconds?/i.exec(error.message)?.[1];
      if (secs) {
        // Supabase sends one email a minute per address: show its clock, not a guess.
        const at = Date.now();
        setNow(at);
        setWaitUntil(at + Number(secs) * 1000);
        setError(`We sent a code a moment ago. You can ask for another in ${secs} seconds. Check your inbox and spam folder meanwhile.`);
      } else if (/rate|too many/i.test(error.message)) {
        setError("We've sent you several codes in a short time. Give it a few minutes, then check your inbox and spam folder.");
      } else setError(error.message);
      return false;
    }
    setWaitUntil(null);
    const at = Date.now();
    setSentAt(at);
    setNow(at);
    writePending({ email: normalized, sentAt: at });
    return true;
  }

  const messages: Record<string, string> = {
    "invalid-email": "Enter an email address in the right format, like name@example.com.",
    "name-required": "Please tell us your name.",
    "dob-required": "Please enter your date of birth.",
    exists: "There's already an account for that email, so we've sent a code to it.",
    "no-account": "We couldn't find an account for that email.",
  };

  const emailLooksRight = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);

  async function continueWithEmail(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const normalized = email.trim().toLowerCase();
    if (!emailLooksRight(normalized)) { setEmailBad(true); setError(messages["invalid-email"]); return; }
    setEmailBad(false);
    setBusy(true);
    const prepared = await prepareSignIn(normalized, "signin");
    if (!prepared.ok) {
      setBusy(false);
      if (prepared.reason === "no-account") {
        setEmail(normalized);
        if (kit === "online" && onlineMismatch !== normalized) {
          // The kit was ordered online, so an account exists under the order's
          // email. Say so before making a second account that can't open it.
          setOnlineMismatch(normalized);
          return;
        }
        // No account yet: the same card asks for the two details an account needs.
        setMadeHere(true);
        setStep("details");
        return;
      }
      setError(messages[prepared.reason]);
      return;
    }
    setOnlineMismatch(null);
    const sent = await requestCode(normalized);
    setBusy(false);
    if (sent) {
      setEmail(normalized);
      setCode("");
      setStep("code");
    }
  }

  async function createAccount(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const normalized = email.trim().toLowerCase();
    if (!emailLooksRight(normalized)) { setEmailBad(true); setError(messages["invalid-email"]); return; }
    if (!fullName.trim()) { setError(messages["name-required"]); return; }
    if (!dateOfBirth) { setError(messages["dob-required"]); return; }
    setEmailBad(false);
    setBusy(true);
    const prepared = await prepareSignIn(normalized, "signup", fullName, dateOfBirth);
    if (!prepared.ok && prepared.reason !== "exists") {
      setBusy(false);
      setError(messages[prepared.reason]);
      return;
    }
    const sent = await requestCode(normalized);
    setBusy(false);
    if (sent) {
      setEmail(normalized);
      setCode("");
      setStep("code");
    }
  }

  async function resendCode() {
    if (busy || cooldownLeft > 0) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const sent = await requestCode(email);
    setBusy(false);
    if (sent) {
      setCode("");
      codeInput.current?.focus();
      setNotice("New code sent. Only the newest email works, so use that one.");
    }
  }

  async function verifyCode(token: string) {
    if (checking.current) return;
    checking.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    const { error } = await supabase.auth.verifyOtp({
      email: email.trim().toLowerCase(),
      token,
      type: "email",
    });
    setBusy(false);
    checking.current = false;
    if (error) {
      setError(
        error.code === "otp_expired"
          ? "That code has expired or a newer one was sent. If you have more than one email from us, use the newest one, or ask for a new code."
          : "That code didn't work. If you have more than one email from us, use the newest one; older codes stop working."
      );
      setCode("");
      codeInput.current?.focus();
      return;
    }
    writePending(null);
    router.push(next);
    router.refresh();
  }

  function submitCode(e: React.FormEvent) {
    e.preventDefault();
    if (code.length === CODE_LENGTH) void verifyCode(code);
    else setError(`Enter all ${CODE_LENGTH} digits of the code.`);
  }

  /** Typed, pasted or autofilled: keep the digits, and a full code checks itself. */
  function enterCode(raw: string) {
    const clean = raw.replace(/\D/g, "").slice(0, CODE_LENGTH);
    setCode(clean);
    if (clean.length === CODE_LENGTH) void verifyCode(clean);
  }

  function changeEmail() {
    writePending(null);
    setSentAt(null);
    setCode("");
    setWaitUntil(null);
    setOnlineMismatch(null);
    setError(null);
    setNotice(null);
    setStep("email");
  }

  const label = "block text-base font-semibold text-midnight mb-2";
  const field = `${inputClass} min-h-[44px] rounded-full px-5 text-base`;

  return (
    <div className="w-full max-w-sm">
      <div className="text-center mb-8 text-white">
        <Logo className="h-16 w-auto mx-auto" />
        <p className="text-base text-white/90 mt-3">Your UTI Passport, tests and orders.</p>
      </div>
      <div className="bg-white rounded-card shadow-card p-6">
        {step === "email" && (
          <form onSubmit={continueWithEmail} className="space-y-4" noValidate>
            {fromKit && (
              <div data-testid="kit-hint">
                <p className="text-[12px] font-semibold uppercase tracking-[.16em] text-maroon">
                  {kitCode ? `Kit ${formatKitCode(kitCode)}` : "Your Utee kit"}
                  {kit && kit !== "unknown" && <span className="font-normal normal-case tracking-normal text-[#6b5b80]"> · Step 1 of {kit === "retail" ? 3 : 2}</span>}
                </p>
                <h1 className="font-display text-2xl font-light text-midnight mt-1">
                  {kit === "retail" ? "Set up your Utee account" : "Sign in to start your test"}
                </h1>
                <p className="text-sm text-[#5a4a6e] mt-1.5 leading-relaxed">
                  {kit === "online"
                    ? "This kit was ordered online, so an account already exists under the email on that order. Sign in with it and we'll take you to the symptom form."
                    : kit === "retail"
                      ? "This is where your account gets made. Enter your email and we'll create your Utee account and link this kit to it. Already have one? Use that email and we'll sign you in."
                      : "Enter your email to sign in or set up your account, and we'll link this kit to it."}
                </p>
              </div>
            )}
            <div>
              <label htmlFor="login-email" className={label}>Email address</label>
              <input
                id="login-email"
                type="email"
                required
                autoFocus
                autoComplete="email"
                value={email}
                onChange={(e) => { setEmail(e.target.value); if (emailBad) { setEmailBad(false); setError(null); } }}
                placeholder="you@example.com"
                aria-invalid={emailBad || undefined}
                aria-describedby={emailBad ? "login-error" : undefined}
                className={`${field} ${emailBad ? "!border-rose-600 ring-2 ring-rose-100" : ""}`}
              />
              <p className="text-sm text-[#5a4a6e] mt-2.5 leading-relaxed">
                {fromKit
                  ? `We'll email you an ${CODE_LENGTH}-digit code to confirm it's yours. No password.`
                  : "We'll email you a one-time code. No password, no account to create."}
              </p>
            </div>
            {onlineMismatch && (
              <div className="rounded-2xl bg-sun p-4 text-sm text-midnight leading-relaxed" data-testid="online-mismatch">
                <p>There&apos;s no account for that email. This kit was ordered online, so the account is under the email on the order. Check your order confirmation and sign in with that one.</p>
                <p className="mt-2">Did someone order it for you? Create an account with your own email and scan the kit again. You can then ask them to pass it to you, and they approve with one tap from an email.</p>
                <button type="button" onClick={() => setStep("details")} className="mt-2 min-h-[44px] text-sm font-semibold text-maroon">Create a new account with this email anyway</button>
              </div>
            )}
            {error && <p id="login-error" role="alert" className="text-sm text-rose-600">{error}</p>}
            <Button type="submit" disabled={busy} className="w-full">
              {busy ? "One moment…" : kit === "retail" ? "Set up my account" : kit === "online" ? "Sign in" : "Continue with email"}
            </Button>
            {fromKit ? (
              <div className="text-sm text-[#6b5b80] leading-relaxed space-y-1" data-testid="kit-footer">
                <p>Utee staff and partners: sign in with your work email as usual.</p>
                {supportEmail && (
                  <p>Need help? <a href={`mailto:${supportEmail}`} className="font-semibold text-maroon">Contact Utee</a></p>
                )}
              </div>
            ) : (
              <p className="flex flex-wrap justify-center gap-x-4 gap-y-1 text-sm">
                <Link href="/start" className="min-h-[44px] inline-flex items-center font-semibold text-maroon">I have a kit code</Link>
                <Link href="/passport" className="min-h-[44px] inline-flex items-center font-semibold text-maroon">I&apos;m a clinician with a share code</Link>
              </p>
            )}
          </form>
        )}

        {step === "details" && (
          <form onSubmit={createAccount} className="space-y-4" data-testid="details-step" noValidate>
            <div>
              <p className="text-[12px] font-semibold uppercase tracking-[.16em] text-maroon">
                New to Utee
                {fromKit && <span className="font-normal normal-case tracking-normal text-[#6b5b80]"> · Step 2 of 3</span>}
              </p>
              {fromKit && <h1 className="font-display text-2xl font-light text-midnight mt-1">A couple of details</h1>}
              <p className="text-sm text-[#5a4a6e] mt-1.5 leading-relaxed">
                {fromKit
                  ? `No account for that email yet. Tell us your name and date of birth and we'll create your account and link kit ${kitCode ? formatKitCode(kitCode) : ""} to it.`
                  : "No account for that email yet. Tell us your name and date of birth and we'll set one up."}
              </p>
            </div>
            <div>
              <label htmlFor="login-email-2" className={label}>Email address</label>
              <input id="login-email-2" type="email" required autoComplete="email" value={email} onChange={(e) => { setEmail(e.target.value); if (emailBad) { setEmailBad(false); setError(null); } }} aria-invalid={emailBad || undefined} aria-describedby={emailBad ? "login-error" : undefined} className={`${field} ${emailBad ? "!border-rose-600 ring-2 ring-rose-100" : ""}`} />
            </div>
            <div>
              <label htmlFor="login-name" className={label}>Your name</label>
              <input id="login-name" type="text" required autoFocus autoComplete="name" value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="First and last name" className={field} />
            </div>
            <div>
              <label htmlFor="login-dob" className={label}>Date of birth</label>
              <input id="login-dob" type="date" required autoComplete="bday" max={new Date().toISOString().slice(0, 10)} value={dateOfBirth} onChange={(e) => setDateOfBirth(e.target.value)} className={field} />
            </div>
            {error && <p id="login-error" role="alert" className="text-sm text-rose-600">{error}</p>}
            <Button type="submit" disabled={busy} className="w-full">
              {busy ? "One moment…" : fromKit ? "Create account and link kit" : "Create account"}
            </Button>
            <button type="button" onClick={changeEmail} className="block w-full min-h-[44px] text-sm font-semibold text-maroon">Use a different email</button>
          </form>
        )}

        {step === "code" && (
          <form onSubmit={submitCode} className="space-y-4" data-testid="code-step">
            {fromKit && (
              <p className="text-[12px] font-semibold uppercase tracking-[.16em] text-maroon">
                {madeHere ? "Last step" : "Welcome back"}
                <span className="font-normal normal-case tracking-normal text-[#6b5b80]"> · Step {madeHere ? "3 of 3" : "2 of 2"}</span>
              </p>
            )}
            <div>
              <p id="login-code-label" className={label}>Enter the {CODE_LENGTH}-digit code</p>
              <div className="relative">
                <div className="flex justify-between gap-1.5" aria-hidden>
                  {Array.from({ length: CODE_LENGTH }, (_, i) => {
                    const active = codeFocused && i === Math.min(code.length, CODE_LENGTH - 1);
                    return (
                      <div key={i} className={`flex h-[52px] w-full min-w-0 items-center justify-center rounded-xl border bg-white font-display text-xl text-midnight ${active ? "border-maroon ring-2 ring-pink-50" : "border-maroon-25"} ${busy ? "opacity-60" : ""}`}>
                        {code[i] ?? ""}
                      </div>
                    );
                  })}
                </div>
                <input
                  ref={codeInput}
                  id="login-code"
                  aria-labelledby="login-code-label"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  autoComplete="one-time-code"
                  autoFocus
                  value={code}
                  onChange={(e) => enterCode(e.target.value)}
                  onFocus={() => setCodeFocused(true)}
                  onBlur={() => setCodeFocused(false)}
                  disabled={busy}
                  className="absolute inset-0 h-full w-full cursor-text opacity-0 text-base"
                  style={{ caretColor: "transparent" }}
                />
              </div>
              <p className="text-sm text-[#5a4a6e] mt-3 leading-relaxed">
                Sent to <strong className="font-semibold text-midnight">{email}</strong>{sentAt ? ` at ${new Date(sentAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}` : ""} ·{" "}
                <button
                  type="button"
                  onClick={resendCode}
                  disabled={busy || cooldownLeft > 0}
                  className="font-semibold text-maroon disabled:cursor-default disabled:text-[#6b5b80]"
                >
                  {cooldownLeft > 0 ? `Resend in ${cooldownLeft}s` : "Resend"}
                </button>
              </p>
            </div>
            {notice && <p className="text-sm text-emerald-700">{notice}</p>}
            {error && <p id="login-error" role="alert" className="text-sm text-rose-600">{error}</p>}
            <Button type="submit" disabled={busy} className="w-full">
              {busy ? "Checking…" : "Sign in"}
            </Button>
            <p className="text-sm text-[#6b5b80] leading-relaxed">Check your spam folder if it hasn&apos;t arrived. Only the newest code works.</p>
            <button type="button" onClick={changeEmail} className="block w-full min-h-[44px] text-sm font-semibold text-maroon">Use a different email</button>
          </form>
        )}
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <div className="min-h-screen bg-gradient-brand flex items-center justify-center px-4 py-12">
      <Suspense>
        <LoginForm />
      </Suspense>
    </div>
  );
}
