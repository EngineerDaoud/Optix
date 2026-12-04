import { FormEvent, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ArrowLeft, Check, Eye, EyeOff, Lock } from "lucide-react";
import { BRAND } from "../lib/brand";
import { recoveryLinkError, supabase } from "../lib/supabase";
import { ErrorNote, Spinner } from "../components/ui";
import { useAuth } from "../context/Auth";

/** Opened from the "reset password" email. Lets the person choose a new password. */
export default function ResetPassword() {
  const { session, recovery, clearRecovery } = useAuth();
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number>();

  // Same as the login page: always light. Restore dark mode when leaving.
  useEffect(() => {
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    root.classList.remove("dark");
    return () => {
      if (wasDark) root.classList.add("dark");
      window.clearTimeout(timer.current);
    };
  }, []);

  // a valid reset link gives a temporary session; without it the link is expired, used, or the page was opened by hand
  const valid = !!session && recovery && !recoveryLinkError;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password.length < 6) return setError("Password must be at least 6 characters.");
    if (password !== confirm) return setError("The two passwords do not match.");
    setBusy(true);
    try {
      const { error } = await supabase.auth.updateUser({ password });
      if (error) {
        setError(error.message);
        return;
      }
      setDone(true);
      // short pause so the person sees the success message, then into the app (they are already signed in)
      timer.current = window.setTimeout(() => {
        clearRecovery();
        navigate("/dashboard", { replace: true });
      }, 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="flex min-h-screen flex-col px-4 py-4"
      style={{
        background:
          "radial-gradient(60% 40% at 50% 0%, #ffffff 0%, rgba(255,255,255,0) 70%), linear-gradient(180deg,#cdbfff 0%, #e3dbff 55%, #f3efff 100%)",
      }}
    >
      <div className="mx-auto flex w-full max-w-md items-center justify-between">
        <Link to="/" className="text-xl font-bold tracking-tight text-[#14112b]">
          {BRAND.name}
        </Link>
        <Link
          to="/login"
          className="inline-flex items-center gap-2 rounded-full bg-white/80 py-2 pl-3 pr-4 text-sm font-semibold text-[#14112b] shadow-sm ring-1 ring-[#6c47ff]/15 transition hover:bg-white hover:text-[#6c47ff]"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Back to sign in
        </Link>
      </div>

      <div className="mx-auto mt-8 w-full max-w-md rounded-3xl bg-white p-8 shadow-[0_30px_80px_-20px_rgba(76,45,200,0.4)]">
        {done ? (
          <div className="text-center" role="status">
            <span className="mx-auto grid h-12 w-12 place-items-center rounded-full bg-green-100 text-green-600">
              <Check className="h-6 w-6" aria-hidden="true" />
            </span>
            <h1 className="mt-4 text-2xl font-semibold tracking-tight text-[#14112b]">Password updated</h1>
            <p className="mt-2 text-sm text-slate-500">Taking you to your dashboard…</p>
          </div>
        ) : !valid ? (
          <div className="text-center">
            <h1 className="text-2xl font-semibold tracking-tight text-[#14112b]">Link not valid</h1>
            <p className="mt-2 text-sm text-slate-500">
              {recoveryLinkError ?? "This reset link has expired or was already used. Please request a new one."}
            </p>
            <Link
              to="/login?mode=forgot"
              className="mt-6 inline-flex w-full items-center justify-center rounded-full bg-[#6c47ff] py-3 text-sm font-semibold text-white shadow-[0_8px_20px_-6px_rgba(108,71,255,0.6)] transition hover:bg-[#5b38ee]"
            >
              Request a new link
            </Link>
          </div>
        ) : (
          <form onSubmit={submit}>
            <h1 className="text-3xl font-semibold tracking-tight text-[#14112b]">Set a new password</h1>
            <p className="mt-2 text-sm text-slate-500">Choose a new password for your account.</p>

            <div className="mt-5">
              <ErrorNote message={error} />
            </div>

            <div className="space-y-4">
              {[
                { id: "new-password", label: "New password", value: password, set: setPassword },
                { id: "confirm-password", label: "Confirm new password", value: confirm, set: setConfirm },
              ].map((f, i) => (
                <div key={f.id}>
                  <label htmlFor={f.id} className="text-sm font-medium text-[#14112b]">{f.label}</label>
                  <div className="mt-1.5 flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3.5 focus-within:border-[#6c47ff] focus-within:ring-4 focus-within:ring-[#6c47ff]/15">
                    <Lock className="h-4 w-4 text-slate-400" aria-hidden="true" />
                    <input
                      id={f.id}
                      type={show ? "text" : "password"}
                      required
                      minLength={6}
                      autoComplete="new-password"
                      autoFocus={i === 0}
                      placeholder={i === 0 ? "At least 6 characters" : "Type it again"}
                      className="w-full bg-transparent py-2.5 text-sm text-[#14112b] outline-none placeholder:text-slate-400"
                      value={f.value}
                      onChange={(e) => f.set(e.target.value)}
                    />
                    {i === 0 && (
                      <button
                        type="button"
                        onClick={() => setShow((s) => !s)}
                        aria-label={show ? "Hide password" : "Show password"}
                        className="text-slate-400 hover:text-[#6c47ff]"
                      >
                        {show ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <button
              disabled={busy}
              className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-full bg-[#6c47ff] py-3 text-sm font-semibold text-white shadow-[0_8px_20px_-6px_rgba(108,71,255,0.6)] transition hover:bg-[#5b38ee] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {busy && <Spinner />}
              Update password
            </button>
          </form>
        )}
      </div>
    </div>
  );
}