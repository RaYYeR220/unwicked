"use client";
/** US/CA/UK eligibility, confirmed once per device. Every path that opens a position checks it. */
import { useAttestation } from "@/lib/attest";
import s from "./ui.module.css";

export function Attestation() {
  const [attestedAt, setAttested] = useAttestation();
  return attestedAt ? (
    <p className={s.faint} data-testid="attested">
      Eligibility confirmed on this device.{" "}
      <button type="button" className={s.link} onClick={() => setAttested(false)}>
        Undo
      </button>
    </p>
  ) : (
    <label className={s.check}>
      <input type="checkbox" checked={false} onChange={(e) => setAttested(e.target.checked)} data-testid="attest-checkbox" />
      <span>I am not a person or company in the United States, Canada or the United Kingdom, and I am not acting for one.</span>
    </label>
  );
}
