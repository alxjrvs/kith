/**
 * On every error page and error message (Jrvs, 2026-12-09): a person to text
 * when something on the way in breaks. One place, so the number changes once.
 */
export const JARVIS_PHONE = { display: "781-475-7398", sms: "+17814757398" };

export function GetJarvis() {
  return (
    <p className="get-jarvis muted">
      Something broken? Text <a href={`sms:${JARVIS_PHONE.sms}`}>{JARVIS_PHONE.display}</a> to get Jarvis.
    </p>
  );
}
