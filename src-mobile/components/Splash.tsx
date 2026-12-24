/** Used by App while the auth session is being restored. */
export function Splash({ note }: { /** shown under the name, e.g. while the server cannot be reached */ note?: string }) {
  return (
    <div className="m-app items-center justify-center">
      <img src="/logo-128.png" alt="" className="h-14 w-14 rounded-full m-pulse" />
      <div className="mt-3 text-muted text-sm">NadoVibe</div>
      {note ? <div className="mt-2 text-[13px] text-muted" role="status">{note}</div> : null}
    </div>
  );
}
